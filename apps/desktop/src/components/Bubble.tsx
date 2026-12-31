import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent, type PointerEvent } from "react";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { call as invoke } from "../api";
import { useTheme } from "../theme";
import { AttendanceTab, PunchLine, todayOf, type HR } from "./BubbleAttendance";
import { Empty, Icon, hm, type IconName } from "./bubbleKit";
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
  /** Null for someone Odoo does not know. */
  profile?: { name: string; job: string; department: string; manager: string } | null;
  hr?: HR | null;
  /** What they wrote; `read` is management's. */
  sent?: Message[];
};
type Section = "hours" | "idle" | "task" | "tasks" | "summary" | "attendance" | "messages";
type Notice =
  | { kind: "message"; id: string; body: string; action?: string | null }
  | { kind: "tasks"; titles: string[]; total: number }
  | { kind: "idle"; minutes: number };
/** Not `enabled`: the bubble is off, and the window is open only for its alerts. */
type View = { enabled: boolean; setup?: boolean; notices: Notice[]; sections: Section[]; feed: Feed | null };
type Tab = "day" | "attendance" | "leads" | "messages";
/** One thing waiting for the person: the bubble counts them, and shows the first beside itself. */
type Alert = { key: string; tab: Tab; tone: "ask" | "good" | "warn"; icon: IconName; title: string; body: string; more?: string; button: string; done: () => void };

const TOTALS_MS = 5_000;
const FEED_MS = 60_000;
const PANEL_HEIGHT = 640;
/** The day chart covers at least this many hours, so a short day is not two fat bars. */
const DAY_BARS = 9;
/** A press that moves this far is a drag, not a click. */
const DRAG_PX = 4;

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

function DayTab({ view, totals, failed, signedIn, onAttendance }: { view: View; totals: Totals | null; failed: boolean; signedIn: boolean; onAttendance?: () => void }) {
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
      {(shows("hours") || shows("idle") || onAttendance) && (
        <section className="bb-card bb-today">
          {(shows("hours") || shows("idle")) && (
            <div className="bb-figures">
              <div>
                <p>{t(shows("hours") ? "bubble.activeToday" : "bubble.idle")}</p>
                <BigTime secs={(shows("hours") ? totals?.active_s : totals?.idle_s) ?? null} />
              </div>
              {shows("hours") && shows("idle") && totals && !failed && (
                <div><p>{t("bubble.idle")}</p><bdi dir="ltr">{hm(totals.idle_s)}</bdi></div>
              )}
            </div>
          )}
          {failed && <p className="bb-quiet">{t("bubble.timeUnavailable")}</p>}
          {shows("hours") && totals && <DayBars hours={totals.hours} locale={i18n.language} />}
          {onAttendance && (
            <button type="button" className="bb-punch-link" aria-label={t("bubble.tab.attendance")} onClick={onAttendance}>
              <PunchLine day={todayOf(feed?.hr)} />
            </button>
          )}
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
                  <Icon name="bolt" />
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
                  <Icon name="task" />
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
            <h3>{t("bubble.leads.waiting")}</h3>
            <p>{t("bubble.leads.waitingBody", { time: time(open.created_at) })}</p>
            <button type="button" className="bb-ghost" disabled={busy} onClick={() => void run("cancel_lead_request", { id: open.id })}>{t("bubble.leads.cancel")}</button>
          </section>
        ) : problem === "no_fresh" && kind === "fresh" ? (
          <section className="bb-ask" data-kind="old">
            <h3>{t("bubble.leads.none")}</h3>
            <p>{t("bubble.leads.noneBody")}</p>
            <button type="button" className="bb-main" disabled={busy} onClick={() => void ask("old")}>{t("bubble.leads.askOld")}</button>
          </section>
        ) : (
          <section className="bb-ask" data-kind={kind}>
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
              <Icon name={last.state === "done" ? "check" : "x"} />
              <strong>{t(`bubble.leads.${last.state}`)}</strong>
              <bdi className="bb-quiet">{time(last.answered_at ?? last.created_at)}</bdi>
            </div>
          </section>
        )}
      </div>
    </>
  );
}

function CallCard({ call, unread, onReady }: { call?: Message; unread: boolean; onReady: (id: string) => void }) {
  const { t } = useTranslation();
  return (
    <section className="bb-call" data-unread={unread || undefined}>
      <Icon name={call && !unread ? "check" : "calls"} />
      <div>
        <h3>{t(!call ? "bubble.calls.none" : unread ? "bubble.calls.ask" : "bubble.calls.ready")}</h3>
        <p dir="auto">{!call ? t("bubble.calls.noneBody") : unread ? call.body : t("bubble.calls.readyBody")}</p>
      </div>
      {call && unread && <button type="button" className="bb-main" onClick={() => onReady(call.id)}>{t("notice.ready")}</button>}
    </section>
  );
}

function Thread({ messages, sent, isUnread, onRead }: { messages: Message[]; sent: Message[]; isUnread: (id: string) => boolean; onRead: (id: string) => void }) {
  const { t, i18n } = useTranslation();
  const end = useRef<HTMLLIElement>(null);
  const all = [...messages.map((m) => ({ ...m, mine: false })), ...sent.map((m) => ({ ...m, mine: true }))].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  const last = all[all.length - 1]?.id;
  useEffect(() => {
    // Braces: newer engines answer with a promise, which React would call as a cleanup.
    end.current?.scrollIntoView({ block: "end" });
  }, [last]);
  if (!all.length) return <Empty icon="messages" title={t("bubble.messages.none")} body={t("bubble.messages.noneBody")} />;
  return (
    <ul className="bb-chat">
      {all.map((m) => (
        <li key={m.id} ref={m.id === last ? end : undefined} data-mine={m.mine || undefined} data-unread={(!m.mine && isUnread(m.id)) || undefined}>
          <small>
            {t(m.mine ? "bubble.messages.me" : "bubble.messages.from")} · {new Date(m.created_at).toLocaleString(i18n.language, { weekday: "long", hour: "numeric", minute: "2-digit" })}
          </small>
          <p dir="auto">{m.body}</p>
          {m.mine && <small>{t(m.read ? "bubble.messages.seen" : "bubble.messages.sent")}</small>}
          {!m.mine && isUnread(m.id) && <button type="button" className="bb-main" onClick={() => onRead(m.id)}>{t("notice.read")}</button>}
        </li>
      ))}
    </ul>
  );
}

function Compose({ onSent }: { onSent: () => Promise<void> }) {
  const { t } = useTranslation();
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<"failed" | "too_many" | null>(null);
  const send = async (e?: FormEvent) => {
    e?.preventDefault();
    const text = body.trim();
    if (!text || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      await invoke("send_message", { body: text });
      setBody("");
      await onSent();
    } catch (err) {
      setProblem(String(err) === "too_many" ? "too_many" : "failed");
    }
    setBusy(false);
  };
  return (
    <form className="bb-compose" onSubmit={(e) => void send(e)}>
      {problem && <p className="bb-problem" role="alert">{t(problem === "failed" ? "bubble.messages.failed" : "bubble.messages.tooMany")}</p>}
      <div>
        <textarea
          dir="auto" rows={1} maxLength={1000} value={body} placeholder={t("bubble.messages.write")} aria-label={t("bubble.messages.write")}
          onChange={(e) => setBody(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <button type="submit" className="bb-main" disabled={busy || !body.trim()} aria-label={t("bubble.messages.send")}><Icon name="send" /></button>
      </div>
    </form>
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
          key: n.id, tab: "messages", tone: "ask", icon: ready ? "calls" : "messages", body: n.body,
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
  const tabs: Tab[] = ["day", ...(feed && view.sections.includes("attendance") ? (["attendance"] as const) : []), ...(leads ? (["leads"] as const) : []), ...(view.sections.includes("messages") || leads || messages.some((m) => isUnread(m.id)) ? (["messages"] as const) : [])];
  const at = tabs.includes(tab) ? tab : "day";
  const name = feed?.profile?.name || email?.split("@")[0] || "";
  const job = feed?.profile?.job;
  return (
    <main ref={root} className="bb" data-mode="panel" key="panel" tabIndex={-1} aria-label={t("bubble.title")} style={{ height: Math.min(PANEL_HEIGHT, window.screen.availHeight - 24) }}>
      <header {...press}>
                <div>
          <h2 dir="auto">{name || t("bubble.title")}</h2>
          <span className="bb-status" data-status={status}>{t(`status.${status}`)}{job && <> · <bdi>{job}</bdi></>}</span>
        </div>
        <button type="button" title={t("bubble.openApp")} aria-label={t("bubble.openApp")} onClick={() => void invoke("open_main")}><Icon name="open" /></button>
        <button type="button" title={t("bubble.close")} aria-label={t("bubble.close")} onClick={close}><Icon name="close" /></button>
      </header>
      <div className="bb-page bb-stack" key={at}>
        {view.setup && (
          <button type="button" className="bb-setup" onClick={() => void invoke("open_main")}>{t("bubble.setup")}<Icon name="open" size={18} /></button>
        )}
        {at === "day" && <DayTab view={view} totals={totals} failed={failed} signedIn={email !== null} onAttendance={tabs.includes("attendance") && feed?.profile ? () => setTab("attendance") : undefined} />}
        {at === "attendance" && <AttendanceTab hr={feed?.hr ?? null} linked={!!feed?.profile} />}
        {at === "leads" && leads && <LeadsTab leads={leads} onChange={loadView} />}
        {at === "messages" && (
          <>
            {leads && <CallCard call={call} unread={!!call && isUnread(call.id)} onReady={dismiss} />}
            <Thread messages={messages} sent={feed?.sent ?? []} isUnread={isUnread} onRead={dismiss} />
          </>
        )}
      </div>
      {at === "messages" && feed && view.sections.includes("messages") && <Compose onSent={loadView} />}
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
