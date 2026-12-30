import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import { call as invoke } from "../api";
import { useTheme } from "../theme";
import { dragWindow } from "./dragWindow";
import "../widget.css";

type Status = "tracking" | "idle" | "paused";
type Totals = { active_s: number; idle_s: number; hours: number[] };
type FeedTask = {
  id: string;
  source: "qodo" | "bibo";
  title: string;
  due_date: string | null;
  overdue: boolean;
  due_today: boolean;
  running: boolean;
  tracked_seconds: number;
};
type Feed = {
  messages: { id: string; body: string; created_at: string; read: boolean }[];
  tasks: FeedTask[];
  task_counts: { open: number; overdue: number };
  qodo: "off" | "ok" | "no_account" | "unavailable";
  work: { day: "today" | "yesterday" | ""; items: { title: string; minutes: number }[] };
};
type Section = "hours" | "idle" | "task" | "tasks" | "summary" | "messages";
type Notice =
  | { kind: "message"; id: string; body: string; action?: string | null }
  | { kind: "tasks"; titles: string[]; total: number }
  | { kind: "idle"; minutes: number };
/** Not `enabled`: the widget is off and open only for its alerts. */
type View = { enabled: boolean; notices: Notice[]; sections: Section[]; feed: Feed | null };

const TOTALS_MS = 5_000;
const FEED_MS = 60_000;
const MAX_TASKS = 3;
/** The day chart covers at least this many hours, so a short day is not two fat bars. */
const DAY_BARS = 9;

/** Same units as My day, without seconds: the card is read at a glance. */
function hm(secs: number) {
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}

function startOfTodayTs() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

/** Run `load` now, every `ms`, and whenever the native `event` fires. */
function usePolling(load: () => Promise<void>, ms: number, event: string) {
  useEffect(() => {
    void load();
    const id = setInterval(load, ms);
    const unlisten = listen(event, () => void load());
    return () => {
      clearInterval(id);
      void unlisten.then((off) => off());
    };
  }, [load, ms, event]);
}

/** Keep the native window the size of the card. */
function useFitWindow() {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const card = ref.current;
    if (!card) return;
    let last = "";
    const observer = new ResizeObserver(() => {
      const box = card.getBoundingClientRect();
      const [width, height] = [Math.ceil(box.width), Math.ceil(box.height)];
      const size = `${width}x${height}`;
      if (height && size !== last) {
        last = size;
        void invoke("fit_card", { width, height }).catch(() => {});
      }
    });
    observer.observe(card);
    return () => observer.disconnect();
  }, []);
  return ref;
}

/** Theme and language: this window has no settings screen of its own. */
function useCardSettings() {
  const { i18n } = useTranslation();
  const [theme, setTheme] = useState("System");
  useTheme(theme);
  useEffect(() => {
    invoke<{ theme: string; locale: string }>("get_settings")
      .then((s) => {
        setTheme(s.theme);
        void i18n.changeLanguage(s.locale);
      })
      .catch(() => {});
    const unlisten = listen<string>("locale-changed", (e) => void i18n.changeLanguage(e.payload));
    return () => void unlisten.then((off) => off());
  }, [i18n]);
}

/** A duration as a headline: the numbers large, their units small and quiet. */
function BigTime({ secs }: { secs: number | null }) {
  if (secs === null) return <span className="big-time">–</span>;
  return (
    <bdi className="big-time num" dir="ltr">
      {hm(secs).split(" ").map((part) => (
        <span key={part.slice(-1)}>
          {part.slice(0, -1)}
          <small>{part.slice(-1)}</small>
        </span>
      ))}
    </bdi>
  );
}

/** The working day so far, one bar an hour, filled by how much of it was active. */
function DayBars({ hours, locale }: { hours: number[]; locale: string }) {
  const now = Math.max(hours.length - 1, 0);
  const firstActive = hours.findIndex((s) => s > 0);
  const start = Math.min(firstActive < 0 ? now : firstActive, 24 - DAY_BARS);
  const end = Math.max(now, start + DAY_BARS - 1);
  const label = (hour: number) => {
    const at = new Date();
    at.setHours(hour, 0, 0, 0);
    return at.toLocaleTimeString(locale, { hour: "numeric" });
  };
  return (
    <div className="day-bars" aria-hidden>
      <div>
        {Array.from({ length: end - start + 1 }, (_, i) => start + i).map((hour) => (
          <i key={hour} className={hour > now ? "is-ahead" : undefined}>
            <b style={{ height: `${Math.min(100, ((hours[hour] ?? 0) / 3600) * 100)}%` }} />
          </i>
        ))}
      </div>
      <span>{label(start)}</span>
      <span>{label(end)}</span>
    </div>
  );
}

function Icon({ children }: { children: ReactNode }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {children}
    </svg>
  );
}

function ControlButton({ label, pressed, onClick, children }: {
  label: string;
  pressed?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button type="button" title={label} aria-label={label} aria-pressed={pressed} onClick={onClick}>
      <Icon>{children}</Icon>
    </button>
  );
}

/** The alert that waits for an answer, at the top of the widget. */
function Alert({ notice, waiting }: { notice: Notice; waiting: number }) {
  const { t } = useTranslation();
  const id = notice.kind === "message" ? notice.id : notice.kind;
  return (
    <section className="tile widget__alert" data-kind={notice.kind} role="alert">
      <div>
        <h2>
          {notice.kind === "message"
            ? t("notice.message")
            : notice.kind === "idle"
              ? t("notice.idle", { count: notice.minutes })
              : t("notice.newTasks", { count: notice.total })}
          {waiting > 1 && <bdi className="num" dir="ltr">1/{waiting}</bdi>}
        </h2>
        {notice.kind === "message" ? (
          <p className="widget__alert-body" dir="auto">{notice.body}</p>
        ) : notice.kind === "idle" ? (
          <p>{t("notice.idleBody")}</p>
        ) : (
          <ul>
            {notice.titles.map((title, i) => <li key={i} dir="auto">{title}</li>)}
            {notice.total > notice.titles.length && (
              <li>{t("notice.more", { count: notice.total - notice.titles.length })}</li>
            )}
          </ul>
        )}
      </div>
      <button type="button" onClick={() => void invoke("dismiss_notice", { notice: id })}>
        {t(notice.kind !== "message" ? "notice.ok" : notice.action === "ready" ? "notice.ready" : "notice.read")}
      </button>
    </section>
  );
}

export function DesktopWidget({ initialPinned }: { initialPinned: boolean }) {
  const { t, i18n } = useTranslation();
  const [status, setStatus] = useState<Status>("tracking");
  const [totals, setTotals] = useState<Totals | null>(null);
  const [failed, setFailed] = useState(false);
  const [view, setView] = useState<View | null>(null);
  const [signedIn, setSignedIn] = useState(true);
  const [pinned, setPinned] = useState(initialPinned);
  const card = useFitWindow();
  useCardSettings();

  const loadTotals = useCallback(async () => {
    try {
      const [state, today] = await Promise.all([
        invoke<Status>("tracking_state"),
        invoke<Totals>("widget_totals", {
          fromTs: startOfTodayTs(),
          toTs: Math.floor(Date.now() / 1000) + 1,
        }),
      ]);
      setStatus(state);
      setTotals(today);
      setFailed(false);
    } catch {
      setFailed(true);
    }
  }, []);
  usePolling(loadTotals, TOTALS_MS, "tracking-state");

  // The native side reads the server; this only picks up its last answer.
  const loadView = useCallback(async () => {
    try {
      const [next, session] = await Promise.all([invoke<View>("widget_feed"), invoke<unknown>("current_session")]);
      setView(next);
      setSignedIn(Boolean(session));
    } catch {
      // Keep what is on screen.
    }
  }, []);
  usePolling(loadView, FEED_MS, "feed-changed");

  const feed = view?.feed ?? null;
  const shows = (section: Section) => view?.sections.includes(section) ?? false;
  const running = feed?.tasks.find((task) => task.running) ?? null;
  const waiting = feed?.tasks.filter((task) => task !== running) ?? [];
  const message = feed?.messages[0];
  const day = (iso: string) =>
    // A bare date is that calendar day here, not midnight in London.
    new Date(iso.length === 10 ? `${iso}T12:00:00` : iso).toLocaleDateString(i18n.language, { day: "numeric", month: "short" });

  // What the big number is: active time, else idle time, else just the state.
  const headline = shows("hours") ? totals?.active_s : shows("idle") ? totals?.idle_s : undefined;
  const hasHeadline = shows("hours") || shows("idle");

  const tasks = feed && shows("tasks") && (
    <section key="tasks" className="widget__panel">
      <h2 className={waiting.length ? undefined : "widget__clear"}>
        {waiting.length ? t("widget.openTasks", { count: waiting.length }) : t("widget.tasksClear")}
        {feed.task_counts.overdue > 0 && (
          <span className="is-late">{t("widget.overdueCount", { count: feed.task_counts.overdue })}</span>
        )}
      </h2>
      {waiting.slice(0, MAX_TASKS).map((task) => {
        const when = [
          task.overdue && t("widget.late"),
          task.due_today ? t("widget.today") : task.due_date && day(task.due_date),
        ].filter(Boolean);
        return (
          <button
            key={`${task.source}:${task.id}`}
            type="button"
            className="widget__event"
            data-due={task.overdue ? "late" : task.due_today ? "today" : undefined}
            title={task.title}
            onClick={() => void invoke("open_task", { task: `${task.source}:${task.id}` }).catch(() => {})}
          >
            <strong dir="auto">{task.title}</strong>
            {when.length > 0 && <span>{when.join(" · ")}</span>}
          </button>
        );
      })}
      {(feed.qodo === "unavailable" || feed.qodo === "no_account") && (
        <p>{t(feed.qodo === "unavailable" ? "widget.qodoUnavailable" : "widget.qodoNoAccount")}</p>
      )}
    </section>
  );

  const work = feed && shows("summary") && (
    <section key="work" className="widget__panel">
      <h2>{t(feed.work.day === "yesterday" ? "widget.workYesterday" : "widget.workToday")}</h2>
      {feed.work.items.length === 0 ? (
        <p>{t("widget.workNone")}</p>
      ) : (
        <>
          <div className="widget__split" aria-hidden>
            {feed.work.items.map((item, i) => <i key={i} style={{ flexGrow: Math.max(item.minutes, 1) }} />)}
          </div>
          <ul>
            {feed.work.items.map((item, i) => (
              <li key={i} title={item.title}>
                <span dir="auto">{item.title}</span>
                <bdi className="num" dir="ltr">{hm(item.minutes * 60)}</bdi>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );

  // A message still waiting for its answer is already at the top.
  const note = shows("messages") && message && !view?.notices.some((n) => n.kind === "message") && (
    <section key="note" className="widget__panel">
      <h2>{t("widget.fromManagement")}</h2>
      <p className="widget__message" dir="auto" title={message.body}>{message.body}</p>
    </section>
  );

  // The first panel sits beside the blue tile, the others below both.
  const [beside, ...below] = [tasks, work, note].filter(Boolean);

  const controls = (
    <span className="widget__controls">
      <ControlButton
        label={t(pinned ? "widget.unpin" : "widget.pin")}
        pressed={pinned}
        onClick={() => {
          setPinned(!pinned);
          void invoke("set_widget_pinned", { pinned: !pinned });
        }}
      >
        <path d="M12 17v5M9 3h6l-1 7 4 4v3H6v-3l4-4z" />
      </ControlButton>
      <ControlButton label={t("widget.hide")} onClick={() => void invoke("hide_widget")}>
        <path d="M18 6 6 18M6 6l12 12" />
      </ControlButton>
    </span>
  );

  const notice = view?.notices[0];
  const alert = notice && <Alert notice={notice} waiting={view.notices.length} />;
  const on = view?.enabled ?? true;

  return (
    <main
      ref={card}
      className={`widget${alert || beside ? " is-wide" : ""}${on && beside ? " has-side" : ""}`}
      onMouseDown={(e) => {
        if (!(e.target as HTMLElement).closest("button, .widget__alert-body")) dragWindow(e);
      }}
    >
      {alert}
      {on && <section className="tile widget__hero" data-status={status} title={failed ? t("widget.unavailable") : undefined}>
        <header>
          <span className="widget__status">{t(`status.${status}`)}</span>
          {controls}
        </header>
        {view && (
          <>
            {hasHeadline ? (
              <div className="widget__headline">
                <BigTime secs={headline ?? null} />
                <p>
                  {t(shows("hours") ? "widget.activeToday" : "widget.idle")}
                  {shows("hours") && shows("idle") && totals && (
                    <span>
                      {t("widget.idle")} <bdi className="num" dir="ltr">{hm(totals.idle_s)}</bdi>
                    </span>
                  )}
                </p>
              </div>
            ) : null}
            {shows("hours") && totals && <DayBars hours={totals.hours} locale={i18n.language} />}
            {!feed ? (
              <button type="button" className="widget__pill" onClick={() => void invoke("open_main")}>
                <span dir="auto">{t(signedIn ? "widget.tasksUnavailable" : "widget.signIn")}</span>
              </button>
            ) : shows("task") ? (
              <button
                type="button"
                className="widget__pill"
                title={running?.title ?? t("widget.open")}
                onClick={() => void invoke("open_main")}
              >
                <span dir="auto">{running?.title ?? t("widget.noTask")}</span>
                {running && <bdi className="num" dir="ltr">{hm(running.tracked_seconds)}</bdi>}
              </button>
            ) : null}
          </>
        )}
      </section>}
      {on && beside}
      {on && below.length > 0 && <div className="widget__below">{below}</div>}
    </main>
  );
}
