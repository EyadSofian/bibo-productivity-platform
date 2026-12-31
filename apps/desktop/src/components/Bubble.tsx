import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { call as invoke } from "../api";
import { useTheme } from "../theme";
import "../bubble.css";

type Status = "tracking" | "idle" | "paused";
type Totals = { active_s: number; idle_s: number; hours: number[] };
type Task = {
  id: string;
  source: "qodo" | "bibo";
  title: string;
  due_date: string | null;
  overdue: boolean;
  due_today: boolean;
  running: boolean;
  tracked_seconds: number;
};
type Message = { id: string; body: string; created_at: string; read: boolean; action?: string | null };
type LeadKind = "fresh" | "old";
type LeadRequest = {
  id: string;
  kind: LeadKind;
  state: "open" | "done" | "declined" | "cancelled";
  created_at: string;
  answered_at: string | null;
};
/** Only for the people the lead distribution system hands leads to. */
type Leads = { courses: string[]; requests: LeadRequest[] };
type Feed = {
  messages: Message[];
  tasks: Task[];
  task_counts: { open: number; overdue: number };
  qodo: "off" | "ok" | "no_account" | "unavailable";
  work: { day: "today" | "yesterday" | ""; items: { title: string; minutes: number }[] };
  leads?: Leads | null;
};
type Section = "hours" | "idle" | "task" | "tasks" | "summary" | "messages";
type Notice =
  | { kind: "message"; id: string; body: string; action?: string | null }
  | { kind: "tasks"; titles: string[]; total: number }
  | { kind: "idle"; minutes: number };
/** Not `enabled`: the bubble is off, and the window is open only for its alerts. */
type View = { enabled: boolean; notices: Notice[]; sections: Section[]; feed: Feed | null };
type Tab = "day" | "leads" | "calls" | "messages";
/** One thing waiting for the person: the bubble counts them, and shows the first beside itself. */
type Alert = { key: string; tab: Tab; tone: "ask" | "good" | "warn"; icon: IconName; title: string; body: string; more?: string; button: string; done: () => void };

const TOTALS_MS = 5_000;
const FEED_MS = 60_000;
const PANEL_HEIGHT = 640;
/** The day chart covers at least this many hours, so a short day is not two fat bars. */
const DAY_BARS = 9;
/** A press that moves this far is a drag, not a click. */
const DRAG_PX = 4;

/** Same units as My day, without seconds: it is read at a glance. */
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

/** Keep the native window the size and the kind of what is drawn. */
function useFitWindow(mode: string) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    let last = "";
    const observer = new ResizeObserver(() => {
      const [width, height] = [root.offsetWidth, root.offsetHeight];
      const size = `${width}x${height}`;
      if (height && size !== last) {
        last = size;
        void invoke("fit_bubble", { width, height, mode }).catch(() => {});
      }
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [mode]);
  return ref;
}

/** Theme and language: this window has no settings screen of its own. */
function useBubbleSettings() {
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

const SEEN_KEY = "bubble.seen-answers";
/** Answers to lead requests the person has already been shown. */
function useSeenAnswers(): [string[], (id: string) => void] {
  const [seen, setSeen] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(SEEN_KEY) ?? "[]");
    } catch {
      return [];
    }
  });
  const add = useCallback((id: string) => {
    setSeen((old) => {
      const next = [...old.filter((x) => x !== id), id].slice(-50);
      try {
        localStorage.setItem(SEEN_KEY, JSON.stringify(next));
      } catch {
        // Shown again after a restart, no worse.
      }
      return next;
    });
  }, []);
  return [seen, add];
}

/** A press opens the bubble, a drag moves it. */
function useDragOrClick(click: () => void) {
  const from = useRef<{ x: number; y: number } | null>(null);
  const dragged = useRef(false);
  return {
    onPointerDown: (e: PointerEvent) => {
      dragged.current = false;
      from.current = e.button === 0 ? { x: e.screenX, y: e.screenY } : null;
    },
    onPointerMove: (e: PointerEvent) => {
      const at = from.current;
      if (!at || !(e.buttons & 1) || Math.hypot(e.screenX - at.x, e.screenY - at.y) < DRAG_PX) return;
      from.current = null;
      dragged.current = true;
      void getCurrentWindow().startDragging();
    },
    onClick: () => {
      if (!dragged.current) click();
      dragged.current = false;
    },
  };
}

const ICONS = {
  day: <><path d="M12 7v5l3 2" /><circle cx="12" cy="12" r="9" /></>,
  leads: <><path d="M16 20v-1a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v1" /><circle cx="9.5" cy="8" r="3.5" /><path d="M19 8v6M22 11h-6" /></>,
  calls: <path d="M21 16.5v2.6a2 2 0 0 1-2.2 2 18.4 18.4 0 0 1-8-2.9 18 18 0 0 1-5.6-5.5A18.4 18.4 0 0 1 2.3 4.6 2 2 0 0 1 4.3 2.5h2.6a2 2 0 0 1 2 1.7c.1.9.4 1.7.7 2.5a2 2 0 0 1-.5 2.1L8 9.9a15 15 0 0 0 5.6 5.6l1.1-1.1a2 2 0 0 1 2.1-.5c.8.3 1.6.6 2.5.7a2 2 0 0 1 1.7 1.9Z" />,
  messages: <path d="M21 12a8 8 0 0 1-8 8H4l1.6-3A8 8 0 1 1 21 12Z" />,
  close: <path d="m6 9 6 6 6-6" />,
  open: <path d="M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" />,
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  x: <path d="M17 7 7 17M7 7l10 10" />,
  pause: <path d="M9 6v12M15 6v12" />,
  moon: <path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5Z" />,
  task: <><rect x="4" y="4" width="16" height="16" rx="5" /><path d="m8.5 12.2 2.4 2.4 4.6-5" /></>,
  bolt: <path d="M13 3 5 13.5h6L10 21l8-10.5h-6L13 3Z" />,
  dial: <><path d="M12 3a9 9 0 1 0 9 9" /><path d="M17 3v4h4M21 3l-4.5 4.5" /><circle cx="12" cy="12" r="2.5" /></>,
} satisfies Record<string, ReactNode>;
type IconName = keyof typeof ICONS;

function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {ICONS[name]}
    </svg>
  );
}

/** Flat shapes in the corner of a coloured card. */
function Shape({ kind }: { kind: "arcs" | "waves" | "dots" | "leaf" }) {
  return (
    <svg className="bb-shape" viewBox="0 0 120 120" aria-hidden>
      {kind === "arcs" && [30, 52, 74, 96].map((r) => <circle key={r} cx="120" cy="120" r={r} fill="none" stroke="currentColor" strokeWidth="9" />)}
      {kind === "waves" && [30, 54, 78, 102].map((y) => <path key={y} d={`M0 ${y}q15-15 30 0t30 0 30 0 30 0`} fill="none" stroke="currentColor" strokeWidth="9" />)}
      {kind === "dots" && Array.from({ length: 25 }, (_, i) => (i % 5) + Math.floor(i / 5) >= 3 && <circle key={i} cx={14 + (i % 5) * 23} cy={14 + Math.floor(i / 5) * 23} r="7" fill="currentColor" />)}
      {kind === "leaf" && <path d="M120 20a50 50 0 0 1-50 50 50 50 0 0 1 50 50ZM70 70a50 50 0 0 1-50 50h50Z" fill="currentColor" />}
    </svg>
  );
}

/** A duration as a headline: the numbers large, their units small and quiet. */
function BigTime({ secs }: { secs: number | null }) {
  if (secs === null) return <span className="bb-time">–</span>;
  return (
    <bdi className="bb-time" dir="ltr">
      {hm(secs).split(" ").map((part) => (
        <span key={part.slice(-1)}>{part.slice(0, -1)}<small>{part.slice(-1)}</small></span>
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
    <div className="bb-bars" aria-hidden>
      <div>
        {Array.from({ length: end - start + 1 }, (_, i) => start + i).map((hour) => (
          <i key={hour} className={hour > now ? "is-ahead" : hour === now ? "is-now" : undefined}>
            <b style={{ height: `${Math.min(100, ((hours[hour] ?? 0) / 3600) * 100)}%` }} />
          </i>
        ))}
      </div>
      <span>{label(start)}</span>
      <span>{label(end)}</span>
    </div>
  );
}

function Empty({ icon, title, body }: { icon: IconName; title: string; body: string }) {
  return (
    <div className="bb-empty">
      <span><Icon name={icon} size={28} /></span>
      <h3>{title}</h3>
      <p>{body}</p>
    </div>
  );
}

/** The closed state: today's active time, or how many things wait. */
function Face({ status, totals, showTime, count, onOpen }: { status: Status; totals: Totals | null; showTime: boolean; count: number; onOpen: () => void }) {
  const { t } = useTranslation();
  const press = useDragOrClick(onOpen);
  const all = totals ? totals.active_s + totals.idle_s : 0;
  const share = all && totals ? totals.active_s / all : 0;
  const time = totals && showTime ? hm(totals.active_s) : "";
  const label = [t("bubble.open"), count ? t("bubble.waiting", { count }) : `${t(`status.${status}`)} ${time}`].join(". ");
  return (
    <button type="button" className="bb-face" data-status={count ? "alert" : status} aria-label={label} title={label} {...press}>
      {!count && showTime && status === "tracking" && (
        <svg viewBox="0 0 56 56" aria-hidden>
          <circle cx="28" cy="28" r="24.5" />
          <circle cx="28" cy="28" r="24.5" pathLength="100" strokeDasharray={`${share * 100} 100`} />
        </svg>
      )}
      {count ? (
        <strong key={count}>{count > 9 ? "9+" : count}</strong>
      ) : status === "paused" ? (
        <Icon name="pause" size={24} />
      ) : status === "idle" ? (
        <Icon name="moon" size={24} />
      ) : time ? (
        <span dir="ltr">{time.split(" ").map((part) => <b key={part.slice(-1)}>{part}</b>)}</span>
      ) : (
        <Icon name="messages" size={24} />
      )}
    </button>
  );
}

/** What just arrived, beside where the bubble was, until it is answered or put away. */
function Peek({ alert, count, onOpen, onLater }: { alert: Alert; count: number; onOpen?: () => void; onLater?: () => void }) {
  const { t } = useTranslation();
  const press = useDragOrClick(() => onOpen?.());
  return (
    <section className="bb-peek" role="alert">
      <div {...press}>
        <span className="bb-tile" data-tone={alert.tone}><Icon name={alert.icon} /></span>
        <div>
          <h2>{alert.title}{count > 1 && <bdi className="bb-count" dir="ltr">{count}</bdi>}</h2>
          <p dir="auto">{alert.body}</p>
          {alert.more && <p className="bb-quiet">{alert.more}</p>}
        </div>
      </div>
      <footer>
        <button type="button" className="bb-main" onClick={alert.done}>{alert.button}</button>
        {onLater && <button type="button" className="bb-ghost" onClick={onLater}>{t("bubble.later")}</button>}
      </footer>
    </section>
  );
}

function DayTab({ view, totals, failed, status, signedIn }: { view: View; totals: Totals | null; failed: boolean; status: Status; signedIn: boolean }) {
  const { t, i18n } = useTranslation();
  const feed = view.feed;
  const shows = (section: Section) => view.sections.includes(section);
  const running = feed?.tasks.find((task) => task.running) ?? null;
  const waiting = feed?.tasks.filter((task) => task !== running) ?? [];
  const day = (iso: string) =>
    // A bare date is that calendar day here, not midnight in London.
    new Date(iso.length === 10 ? `${iso}T12:00:00` : iso).toLocaleDateString(i18n.language, { day: "numeric", month: "short" });
  const openTask = (task: Task) => void invoke("open_task", { task: `${task.source}:${task.id}` }).catch(() => {});
  return (
    <>
      {(shows("hours") || shows("idle")) && (
        <section className="bb-hero" data-status={status}>
          <Shape kind="arcs" />
          <p>{t(shows("hours") ? "bubble.activeToday" : "bubble.idle")}</p>
          <BigTime secs={(shows("hours") ? totals?.active_s : totals?.idle_s) ?? null} />
          {failed ? (
            <span className="bb-pill">{t("bubble.timeUnavailable")}</span>
          ) : shows("hours") && shows("idle") && totals && (
            <span className="bb-pill"><Icon name="moon" size={14} />{t("bubble.idle")} <bdi dir="ltr">{hm(totals.idle_s)}</bdi></span>
          )}
          {shows("hours") && totals && <DayBars hours={totals.hours} locale={i18n.language} />}
        </section>
      )}
      {!feed ? (
        <button type="button" className="bb-card bb-link" onClick={() => void invoke("open_main")}>
          {t(signedIn ? "bubble.tasksUnavailable" : "bubble.signIn")}
        </button>
      ) : (
        <>
          {shows("task") && (
            <section className="bb-card">
              <h3>{t("bubble.now")}</h3>
              {running ? (
                <button type="button" className="bb-row" onClick={() => openTask(running)}>
                  <span className="bb-tile" data-tone="ask"><Icon name="bolt" /></span>
                  <strong dir="auto">{running.title}</strong>
                  <bdi dir="ltr">{hm(running.tracked_seconds)}</bdi>
                </button>
              ) : (
                <p className="bb-quiet">{t("bubble.noTask")}</p>
              )}
            </section>
          )}
          {shows("tasks") && (
            <section className="bb-card">
              <h3>
                {t("bubble.tasks")}
                {waiting.length > 0 && <bdi className="bb-count" dir="ltr">{waiting.length}</bdi>}
                {feed.task_counts.overdue > 0 && <span className="bb-late">{t("bubble.overdueCount", { count: feed.task_counts.overdue })}</span>}
              </h3>
              {waiting.length === 0 && <p className="bb-quiet">{t("bubble.tasksClear")}</p>}
              {waiting.map((task) => (
                <button key={`${task.source}:${task.id}`} type="button" className="bb-row" onClick={() => openTask(task)}>
                  <span className="bb-tile" data-tone={task.overdue ? "warn" : task.due_today ? "ask" : undefined}><Icon name="task" /></span>
                  <strong dir="auto">{task.title}</strong>
                  <span className={task.overdue ? "bb-late" : "bb-quiet"}>
                    {[task.overdue && t("bubble.late"), task.due_today ? t("bubble.today") : task.due_date && day(task.due_date)].filter(Boolean).join(" · ")}
                  </span>
                </button>
              ))}
              {(feed.qodo === "unavailable" || feed.qodo === "no_account") && (
                <p className="bb-quiet">{t(feed.qodo === "unavailable" ? "bubble.qodoUnavailable" : "bubble.qodoNoAccount")}</p>
              )}
            </section>
          )}
          {shows("summary") && (
            <section className="bb-card">
              <h3>{t(feed.work.day === "yesterday" ? "bubble.workYesterday" : "bubble.workToday")}</h3>
              {feed.work.items.length === 0 ? (
                <p className="bb-quiet">{t("bubble.workNone")}</p>
              ) : (
                <>
                  <div className="bb-split" aria-hidden>
                    {feed.work.items.map((item, i) => <i key={i} style={{ flexGrow: Math.max(item.minutes, 1) }} />)}
                  </div>
                  <ul className="bb-work">
                    {feed.work.items.map((item, i) => (
                      <li key={i}><span dir="auto">{item.title}</span><bdi dir="ltr">{hm(item.minutes * 60)}</bdi></li>
                    ))}
                  </ul>
                </>
              )}
            </section>
          )}
        </>
      )}
      <button type="button" className="bb-hide" onClick={() => void invoke("hide_widget")}>{t("bubble.hide")}</button>
    </>
  );
}

function LeadsTab({ leads, onChange }: { leads: Leads; onChange: () => Promise<void> }) {
  const { t, i18n } = useTranslation();
  const [kind, setKind] = useState<LeadKind>("fresh");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<"no_fresh" | "failed" | "too_many" | null>(null);
  const mine = leads.requests.filter((r) => r.kind === kind);
  const open = mine.find((r) => r.state === "open");
  const last = mine.find((r) => r.state === "done" || r.state === "declined");
  const time = (iso: string) => new Date(iso).toLocaleTimeString(i18n.language, { hour: "numeric", minute: "2-digit" });

  const choose = (next: LeadKind) => {
    setKind(next);
    setProblem(null);
  };
  const run = async (command: string, args: Record<string, string>) => {
    setBusy(true);
    setProblem(null);
    try {
      await invoke(command, args);
    } catch (e) {
      const code = String(e);
      setProblem(code === "no_fresh" || code === "too_many" ? code : "failed");
    }
    await onChange();
    setBusy(false);
  };
  const ask = (what: LeadKind) => {
    setKind(what);
    return run("request_leads", { kind: what });
  };
  const arrows = (e: KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const next = kind === "fresh" ? "old" : "fresh";
    choose(next);
    document.getElementById(`bb-tab-${next}`)?.focus();
  };

  return (
    <>
      <div className="bb-seg" role="tablist" aria-label={t("bubble.tab.leads")} onKeyDown={arrows}>
        {(["fresh", "old"] as const).map((k) => (
          <button key={k} id={`bb-tab-${k}`} type="button" role="tab" aria-selected={k === kind} aria-controls="bb-leads" tabIndex={k === kind ? 0 : -1} onClick={() => choose(k)}>
            <Icon name={k === "fresh" ? "bolt" : "dial"} size={16} />
            {t(`bubble.leads.${k}`)}
            {leads.requests.some((r) => r.kind === k && r.state === "open") && <i aria-hidden />}
          </button>
        ))}
      </div>
      <div id="bb-leads" role="tabpanel" aria-labelledby={`bb-tab-${kind}`} className="bb-stack" key={kind} aria-live="polite">
        {open ? (
          <section className="bb-ask" data-kind="wait">
            <span className="bb-dots" aria-hidden><i /><i /><i /></span>
            <h3>{t("bubble.leads.waiting")}</h3>
            <p>{t("bubble.leads.waitingBody", { time: time(open.created_at) })}</p>
            <button type="button" className="bb-ghost" disabled={busy} onClick={() => void run("cancel_lead_request", { id: open.id })}>{t("bubble.leads.cancel")}</button>
          </section>
        ) : problem === "no_fresh" && kind === "fresh" ? (
          <section className="bb-ask" data-kind="old">
            <Shape kind="dots" />
            <span className="bb-tile"><Icon name="leads" /></span>
            <h3>{t("bubble.leads.none")}</h3>
            <p>{t("bubble.leads.noneBody")}</p>
            <button type="button" className="bb-main" disabled={busy} onClick={() => void ask("old")}>{t("bubble.leads.askOld")}</button>
          </section>
        ) : (
          <section className="bb-ask" data-kind={kind}>
            <Shape kind={kind === "fresh" ? "waves" : "dots"} />
            <span className="bb-tile"><Icon name={kind === "fresh" ? "bolt" : "dial"} /></span>
            <h3>{t(`bubble.leads.${kind}Title`)}</h3>
            <p>{t(`bubble.leads.${kind}Body`)}</p>
            {leads.courses.length > 0 && <ul className="bb-tags">{leads.courses.map((c) => <li key={c} dir="auto">{c}</li>)}</ul>}
            <button type="button" className="bb-main" disabled={busy} onClick={() => void ask(kind)}>{t(kind === "fresh" ? "bubble.leads.askFresh" : "bubble.leads.askOld")}</button>
          </section>
        )}
        {(problem === "failed" || problem === "too_many") && <p className="bb-problem" role="alert">{t(`bubble.leads.${problem}`)}</p>}
        {!open && last && (
          <section className="bb-card">
            <h3>{t("bubble.leads.last")}</h3>
            <div className="bb-row">
              <span className="bb-tile" data-tone={last.state === "done" ? "good" : "warn"}><Icon name={last.state === "done" ? "check" : "x"} /></span>
              <strong>{t(`bubble.leads.${last.state}`)}</strong>
              <bdi className="bb-quiet">{time(last.answered_at ?? last.created_at)}</bdi>
            </div>
          </section>
        )}
      </div>
    </>
  );
}

function CallsTab({ call, unread, onReady }: { call?: Message; unread: boolean; onReady: (id: string) => void }) {
  const { t } = useTranslation();
  if (!call) return <Empty icon="calls" title={t("bubble.calls.none")} body={t("bubble.calls.noneBody")} />;
  return (
    <section className="bb-ask" data-kind={unread ? "call" : "ready"}>
      <Shape kind="leaf" />
      <span className="bb-tile"><Icon name={unread ? "calls" : "check"} /></span>
      <h3>{t(unread ? "bubble.calls.ask" : "bubble.calls.ready")}</h3>
      <p dir="auto">{unread ? call.body : t("bubble.calls.readyBody")}</p>
      {unread && <button type="button" className="bb-main" onClick={() => onReady(call.id)}>{t("notice.ready")}</button>}
    </section>
  );
}

function MessagesTab({ messages, isUnread, onRead }: { messages: Message[]; isUnread: (id: string) => boolean; onRead: (id: string) => void }) {
  const { t, i18n } = useTranslation();
  if (!messages.length) return <Empty icon="messages" title={t("bubble.messages.none")} body={t("bubble.messages.noneBody")} />;
  return (
    <ul className="bb-chat">
      {messages.map((m) => (
        <li key={m.id} data-unread={isUnread(m.id) || undefined}>
          <small>{t("bubble.messages.from")} · {new Date(m.created_at).toLocaleString(i18n.language, { weekday: "long", hour: "numeric", minute: "2-digit" })}</small>
          <p dir="auto">{m.body}</p>
          {isUnread(m.id) && <button type="button" className="bb-main" onClick={() => onRead(m.id)}>{t("notice.read")}</button>}
        </li>
      ))}
    </ul>
  );
}

export function Bubble() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<Status>("tracking");
  const [totals, setTotals] = useState<Totals | null>(null);
  const [failed, setFailed] = useState(false);
  const [view, setView] = useState<View | null>(null);
  const [email, setEmail] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<Tab>("day");
  const [later, setLater] = useState<string[]>([]);
  const [seen, markSeen] = useSeenAnswers();
  useBubbleSettings();

  const loadTotals = useCallback(async () => {
    try {
      const [state, today] = await Promise.all([
        invoke<Status>("tracking_state"),
        invoke<Totals>("widget_totals", { fromTs: startOfTodayTs(), toTs: Math.floor(Date.now() / 1000) + 1 }),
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
      const [next, session] = await Promise.all([invoke<View>("widget_feed"), invoke<{ email?: string } | null>("current_session")]);
      setView(next);
      setEmail(session ? session.email ?? "" : null);
    } catch {
      // Keep what is on screen.
    }
  }, []);
  usePolling(loadView, FEED_MS, "feed-changed");

  const feed = view?.feed ?? null;
  const leads = feed?.leads ?? null;
  const dismiss = useCallback((notice: string) => void invoke("dismiss_notice", { notice }), []);

  const alerts = useMemo<Alert[]>(() => {
    const native = (view?.notices ?? []).map((n): Alert => {
      if (n.kind === "message") {
        const ready = n.action === "ready";
        return {
          key: n.id, tab: ready && leads ? "calls" : "messages", tone: "ask", icon: ready ? "calls" : "messages", body: n.body,
          title: t(ready ? "bubble.calls.ask" : "notice.message"), button: t(ready ? "notice.ready" : "notice.read"), done: () => dismiss(n.id),
        };
      }
      if (n.kind === "idle") {
        return { key: "idle", tab: "day", tone: "warn", icon: "moon", title: t("notice.idle", { count: n.minutes }), body: t("notice.idleBody"), button: t("notice.ok"), done: () => dismiss("idle") };
      }
      return {
        key: `tasks:${n.total}:${n.titles.join()}`, tab: "day", tone: "ask", icon: "task", title: t("notice.newTasks", { count: n.total }), body: n.titles.join("\n"),
        more: n.total > n.titles.length ? t("notice.more", { count: n.total - n.titles.length }) : undefined, button: t("notice.ok"), done: () => dismiss("tasks"),
      };
    });
    const answered = (leads?.requests ?? []).filter((r) => (r.state === "done" || r.state === "declined") && !seen.includes(r.id)).map((r): Alert => ({
      key: r.id, tab: "leads", tone: r.state === "done" ? "good" : "warn", icon: r.state === "done" ? "check" : "x",
      title: t(`bubble.leads.${r.kind}`), body: t(`bubble.leads.${r.state}`), button: t("notice.ok"), done: () => markSeen(r.id),
    }));
    // While it is off, only what the native side opened the window for.
    return view?.enabled ? [...native, ...answered] : native;
  }, [view, leads, seen, t, dismiss, markSeen]);

  const enabled = view?.enabled ?? true;
  const fresh = alerts.find((a) => !later.includes(a.key));
  const mode = open && enabled ? "panel" : fresh || (!enabled && alerts.length) ? "peek" : "bubble";
  const root = useFitWindow(mode);

  const show = (next?: Tab) => {
    if (next) setTab(next);
    setLater(alerts.map((a) => a.key));
    setOpen(true);
  };
  const close = useCallback(() => setOpen(false), []);
  // What arrives while the screen is open is on its tabs; closing it leaves the count, not a second note.
  useEffect(() => {
    if (mode === "panel") setLater(alerts.map((a) => a.key));
  }, [mode, alerts]);
  // Looking at the answers is reading them.
  useEffect(() => {
    if (mode === "panel" && tab === "leads") alerts.filter((a) => a.tab === "leads").forEach((a) => a.done());
  }, [mode, tab, alerts]);
  useEffect(() => {
    if (mode !== "panel") return;
    root.current?.focus();
    const esc = (e: globalThis.KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [mode, close, root]);

  const press = useDragOrClick(() => {});
  if (!view) return <main ref={root} className="bb" data-mode="bubble"><Face status={status} totals={null} showTime={false} count={0} onOpen={() => {}} /></main>;

  if (mode === "bubble") {
    return (
      <main ref={root} className="bb" data-mode="bubble" key="bubble">
        <Face status={status} totals={totals} showTime={view.sections.includes("hours")} count={alerts.length} onOpen={() => show(alerts[0]?.tab)} />
      </main>
    );
  }
  if (mode === "peek") {
    const alert = fresh ?? alerts[0];
    return (
      <main ref={root} className="bb" data-mode="peek" key="peek">
        <Peek key={alert.key} alert={alert} count={alerts.length} onOpen={enabled ? () => show(alert.tab) : undefined} onLater={enabled ? () => setLater(alerts.map((a) => a.key)) : undefined} />
      </main>
    );
  }

  const messages = feed?.messages.filter((m) => m.action !== "ready" || !leads) ?? [];
  const call = feed?.messages.find((m) => m.action === "ready");
  const isUnread = (id: string) => view.notices.some((n) => n.kind === "message" && n.id === id);
  const tabs: Tab[] = ["day", ...(leads ? (["leads", "calls"] as const) : []), ...(view.sections.includes("messages") || messages.some((m) => isUnread(m.id)) ? (["messages"] as const) : [])];
  const at = tabs.includes(tab) ? tab : "day";
  const name = email?.split("@")[0] ?? "";
  return (
    <main ref={root} className="bb" data-mode="panel" key="panel" tabIndex={-1} aria-label={t("bubble.title")} style={{ height: Math.min(PANEL_HEIGHT, window.screen.availHeight - 24) }}>
      <header {...press}>
        <span className="bb-avatar" aria-hidden>{(name || "B").slice(0, 2).toUpperCase()}</span>
        <div>
          <h2>{t(`bubble.tab.${at}`)}</h2>
          <span className="bb-status" data-status={status}>{t(`status.${status}`)}</span>
        </div>
        <button type="button" title={t("bubble.openApp")} aria-label={t("bubble.openApp")} onClick={() => void invoke("open_main")}><Icon name="open" /></button>
        <button type="button" title={t("bubble.close")} aria-label={t("bubble.close")} onClick={close}><Icon name="close" /></button>
      </header>
      <div className="bb-page bb-stack" key={at}>
        {at === "day" && <DayTab view={view} totals={totals} failed={failed} status={status} signedIn={email !== null} />}
        {at === "leads" && leads && <LeadsTab leads={leads} onChange={loadView} />}
        {at === "calls" && <CallsTab call={call} unread={!!call && isUnread(call.id)} onReady={dismiss} />}
        {at === "messages" && <MessagesTab messages={messages} isUnread={isUnread} onRead={dismiss} />}
      </div>
      {tabs.length > 1 && (
        <nav aria-label={t("bubble.title")}>
          {tabs.map((x) => {
            const count = alerts.filter((a) => a.tab === x).length;
            return (
              <button key={x} type="button" aria-current={x === at ? "page" : undefined} onClick={() => setTab(x)}>
                <span><Icon name={x} size={22} />{count > 0 && <b><bdi dir="ltr">{count}</bdi></b>}</span>
                {t(`bubble.tab.${x}`)}
              </button>
            );
          })}
        </nav>
      )}
    </main>
  );
}
