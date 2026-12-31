// A stand-in for the native side, so the real bubble can be tried in a browser.
import { useEffect, useState } from "react";
import ReactDOM from "react-dom/client";
import "@fontsource-variable/manrope";
import "@fontsource/almarai/arabic-400.css";
import "@fontsource/almarai/arabic-700.css";
import "./demo.css";

type Kind = "fresh" | "old";
type Request = { id: string; kind: Kind; state: "open" | "done" | "declined" | "cancelled"; created_at: string; answered_at: string | null };
type Message = { id: string; body: string; created_at: string; read: boolean; action: string | null };

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const today = () => new Date().toLocaleDateString("en-CA");
const TEXT = {
  ar: {
    name: "نهلة", title: "جرّب الـ bubble", sub: "بيانات تجريبية. مافيش حاجة بتتبعت لحد.", manager: "إنت الأدمن", push: "ابعت للموظف", ready: "اسأله: جاهز؟", message: "رسالة", task: "مهمة جديدة",
    stock: "Fresh leads في دوراته", yes: "متاحة", no: "مافيش", requests: "طلبات الليدز", none: "لسه ماطلبش حاجة. افتح الـ bubble وروح على الليدز.", ok: "وافق", decline: "ارفض", fresh: "Fresh leads", old: "Auto dialer على Old leads",
    status: "حالته", tracking: "شغال", idle: "خامل", paused: "متوقف", hint: "اضغط على الـ bubble، أو اسحبها لأي مكان", lang: "English", dark: "ليلي", light: "نهاري", crm: "Odoo · CRM", done: "اتوافق عليه", declined: "اترفض", cancelled: "الموظف لغاه",
    askBody: "المكالمات هتبدأ كمان 5 دقايق على الـ queue بتاعتك.", msgBody: "اجتماع سريع الساعة 4 في أوضة الاجتماعات.", oldMsg: "شكرًا على مجهودكم الأسبوع ده.", newTask: "ابعت عرض السعر لعميل PMP",
    tasks: ["متابعة عملاء إمبارح", "تحديث بيانات العملاء على Odoo", "مكالمة تأكيد حجز CFM", "مراجعة عروض BIM"], work: ["مكالمات عملاء PMP", "تحديث Odoo", "الرد على WhatsApp"],
  },
  en: {
    name: "Nahla", title: "Try the bubble", sub: "Sample data. Nothing is sent to anyone.", manager: "You are the admin", push: "Send to the employee", ready: "Ask: ready?", message: "Message", task: "New task",
    stock: "Fresh leads in their courses", yes: "Available", no: "None", requests: "Lead requests", none: "Nothing requested yet. Open the bubble and go to Leads.", ok: "Approve", decline: "Decline", fresh: "Fresh leads", old: "Auto dialer on old leads",
    status: "Their status", tracking: "Active", idle: "Idle", paused: "Paused", hint: "Press the bubble, or drag it anywhere", lang: "عربي", dark: "Dark", light: "Light", crm: "Odoo · CRM", done: "Approved", declined: "Declined", cancelled: "Cancelled by the employee",
    askBody: "Calls start in 5 minutes on your queue.", msgBody: "Quick meeting at 4 in the meeting room.", oldMsg: "Thank you for your work this week.", newTask: "Send the quote to the PMP client",
    tasks: ["Follow up yesterday's clients", "Update client data on Odoo", "Confirm the CFM booking", "Review BIM quotes"], work: ["PMP client calls", "Updating Odoo", "Answering WhatsApp"],
  },
};
type Lang = keyof typeof TEXT;

const state = {
  lang: (new URLSearchParams(location.search).get("l") === "en" ? "en" : "ar") as Lang,
  theme: "Light",
  status: "tracking",
  fresh: false,
  notices: [] as Record<string, unknown>[],
  messages: [{ id: "old", body: "oldMsg", created_at: ago(60 * 22), read: true, action: null }] as Message[],
  requests: [] as Request[],
  extra: false,
  setup: new URLSearchParams(location.search).has("setup"),
  sent: [] as Message[],
};
const watchers = new Set<() => void>();
const changed = (event = "feed-changed", payload?: unknown) => {
  for (const [id, name] of listeners) if (name === event) callbacks.get(id)?.({ event, id, payload });
  watchers.forEach((f) => f());
};

const at = (back: number, hour: number, minute: number) => {
  const d = new Date();
  d.setDate(d.getDate() - back);
  d.setHours(hour, minute, 0, 0);
  return d;
};
const iso = (d: Date) => d.toLocaleDateString("en-CA");
function hr(ar: boolean) {
  const annual = ar ? "إجازة سنوية" : "Annual leave";
  const days = Array.from({ length: 28 }, (_, back) => {
    const weekend = [5, 6].includes(at(back, 12, 0).getDay());
    const state = back === 0 ? "present" : weekend ? "off" : back === 9 ? "none" : back === 15 || back === 16 ? "leave" : "present";
    const here = state === "present";
    return {
      date: iso(at(back, 12, 0)), state, open: back === 0, note: state === "leave" ? annual : "", minutes: here && back ? 470 + ((back * 7) % 40) : 0,
      first_in: here ? at(back, 9, (back * 5) % 25).toISOString() : null, last_out: here && back ? at(back, 17, (back * 11) % 50).toISOString() : null,
    };
  });
  return {
    attendance: { at: ago(3), days },
    leaves: { at: ago(3), items: [
      { id: 2, type: annual, from: iso(at(-10, 12, 0)), to: iso(at(-12, 12, 0)), days: 3, state: "waiting" },
      { id: 1, type: annual, from: iso(at(16, 12, 0)), to: iso(at(15, 12, 0)), days: 2, state: "approved" },
    ] },
    balances: { at: ago(3), items: [{ type: annual, left: 12.5, total: 21, unit: "days" }, { type: ar ? "إجازة عارضة" : "Casual leave", left: 4, total: 6, unit: "days" }] },
  };
}

function feed() {
  const t = TEXT[state.lang];
  const task = (id: string, title: string, more = {}) => ({ id, source: "bibo", title, due_date: null, overdue: false, due_today: false, running: false, tracked_seconds: 0, ...more });
  return {
    messages: state.messages.map((m) => ({ ...m, body: (t as unknown as Record<string, string>)[m.body] ?? m.body })),
    tasks: [
      task("1", t.tasks[0], { running: true, tracked_seconds: 2460 }),
      ...(state.extra ? [task("5", t.newTask, { due_date: today(), due_today: true })] : []),
      task("2", t.tasks[1], { due_date: ago(60 * 30).slice(0, 10), overdue: true }),
      task("3", t.tasks[2], { due_date: today(), due_today: true }),
      task("4", t.tasks[3]),
    ],
    task_counts: { open: 4, overdue: 1 },
    qodo: "ok",
    work: { day: "today", items: t.work.map((title, i) => ({ title, minutes: [134, 52, 38][i] })) },
    leads: { courses: ["PMP", "CFM"], requests: state.requests },
    profile: { name: state.lang === "ar" ? "نهلة سمير" : "Nahla Samir", job: state.lang === "ar" ? "مسؤولة مبيعات" : "Sales specialist", department: "", manager: "" },
    hr: hr(state.lang === "ar"),
    sent: state.sent,
  };
}
const day = () => {
  const now = Math.max(new Date().getHours(), 11);
  return Array.from({ length: now + 1 }, (_, h) => (h < now - 5 ? 0 : [2100, 3350, 2700, 3480, 1500, 2200][(h - now + 5) % 6]));
};

// ---- the window: same rules as src-tauri/src/widget.rs ----
const box = { x: 0, y: 0, right: true, bottom: true, open: false, moved: false };
const SIZE = 56;
const stage = () => document.getElementById("screen")!.getBoundingClientRect();
function place(width: number, height: number, mode: string) {
  const el = document.getElementById("bubble")!;
  const s = stage();
  const [fx, fy] = !box.moved ? [document.dir === "rtl" ? 20 : s.width - SIZE - 20, s.height * 0.42] : [box.x, box.y];
  box.x = Math.min(Math.max(fx, 0), s.width - SIZE);
  box.y = Math.min(Math.max(fy, 0), s.height - SIZE);
  const opening = mode !== "bubble";
  if (opening && !box.open) [box.right, box.bottom] = [box.x + SIZE / 2 > s.width / 2, box.y + SIZE / 2 > s.height / 2];
  box.open = opening;
  const x = opening && box.right ? box.x + SIZE - width : box.x;
  const y = opening && box.bottom ? box.y + SIZE - height : box.y;
  Object.assign(el.style, { left: `${Math.max(0, Math.min(x, s.width - width))}px`, top: `${Math.max(0, Math.min(y, s.height - height))}px` });
  el.dataset.mode = mode;
}
function drag() {
  const el = document.getElementById("bubble")!;
  let last: PointerEvent | null = null;
  const move = (e: PointerEvent) => {
    const s = stage();
    if (last) {
      const [dx, dy] = [e.clientX - last.clientX, e.clientY - last.clientY];
      box.moved = true;
      box.x = Math.min(Math.max(box.x + dx, 0), s.width - SIZE);
      box.y = Math.min(Math.max(box.y + dy, 0), s.height - SIZE);
      el.style.left = `${Math.min(Math.max(el.offsetLeft + dx, 0), s.width - el.offsetWidth)}px`;
      el.style.top = `${Math.min(Math.max(el.offsetTop + dy, 0), s.height - el.offsetHeight)}px`;
    }
    last = e;
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
}

const callbacks = new Map<number, (x: unknown) => void>();
const listeners = new Map<number, string>();
let nextId = 1;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const commands: Record<string, (a: any) => unknown> = {
  "plugin:event|listen": (a) => (listeners.set(a.handler, a.event), a.handler),
  "plugin:event|unlisten": (a) => listeners.delete(a.eventId),
  "plugin:window|start_dragging": drag,
  tracking_state: () => state.status,
  widget_totals: () => {
    const hours = day();
    return { active_s: hours.reduce((a, b) => a + b, 0), idle_s: 2940, hours };
  },
  widget_feed: () => ({ enabled: true, sections: ["hours", "idle", "task", "tasks", "summary", "attendance", "messages"], setup: state.setup, notices: [...state.notices], feed: feed() }),
  current_session: () => ({ email: "nahla@example.com" }),
  get_settings: () => ({ theme: state.theme, locale: state.lang }),
  fit_bubble: (a) => place(a.width, a.height, a.mode),
  dismiss_notice: ({ notice }) => {
    state.notices = state.notices.filter((n) => (n.kind === "message" ? n.id : n.kind) !== notice);
    state.messages = state.messages.map((m) => (m.id === notice ? { ...m, read: true } : m));
    changed();
  },
  send_message: async ({ body }) => {
    await wait(300);
    state.sent = [{ id: crypto.randomUUID(), body, created_at: ago(0), read: false, action: null }, ...state.sent];
    changed();
  },
  request_leads: async ({ kind }) => {
    await wait(500);
    if (kind === "fresh" && !state.fresh) throw "no_fresh";
    if (!state.requests.some((r) => r.kind === kind && r.state === "open")) state.requests = [{ id: crypto.randomUUID(), kind, state: "open", created_at: ago(0), answered_at: null }, ...state.requests];
    changed();
  },
  cancel_lead_request: async ({ id }) => {
    await wait(250);
    answer(id, "cancelled");
  },
};
function answer(id: string, to: Request["state"]) {
  state.requests = state.requests.map((r) => (r.id === id ? { ...r, state: to, answered_at: ago(0) } : r));
  changed();
}
function send(action: string | null, body: string) {
  const id = crypto.randomUUID();
  const text = (TEXT[state.lang] as unknown as Record<string, string>)[body];
  if (action) state.messages = state.messages.filter((m) => m.action !== action);
  if (action) state.notices = state.notices.filter((n) => n.action !== action);
  state.messages = [{ id, body, created_at: ago(0), read: false, action }, ...state.messages];
  state.notices = [...state.notices, { kind: "message", id, body: text, action }];
  changed();
}
function newTask() {
  state.extra = true;
  state.notices = [...state.notices.filter((n) => n.kind !== "tasks"), { kind: "tasks", titles: [TEXT[state.lang].newTask], total: 1 }];
  changed();
}

Object.assign(window, {
  __TAURI_INTERNALS__: {
    metadata: { currentWindow: { label: "widget" }, currentWebview: { label: "widget", windowLabel: "widget" } },
    transformCallback: (f: (x: unknown) => void) => (callbacks.set(nextId, f), nextId++),
    unregisterCallback: (id: number) => callbacks.delete(id),
    invoke: async (name: string, args: unknown) => (await commands[name]?.(args)) ?? null,
  },
  __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: (_: string, id: number) => listeners.delete(id) },
});
try {
  localStorage.setItem("locale", state.lang);
} catch {
  // The language is then taken from get_settings alone.
}
const { default: i18n } = await import("../src/i18n");
const { Bubble } = await import("../src/components/Bubble");
await i18n.changeLanguage(state.lang);

function Demo() {
  const [, redraw] = useState(0);
  useEffect(() => {
    const f = () => redraw((n) => n + 1);
    watchers.add(f);
    const el = document.getElementById("bubble")!;
    // The stylesheet can arrive after the first placement, so the desktop's own size decides, not the window's.
    const sized = new ResizeObserver(() => {
      const drawn = el.firstElementChild as HTMLElement | null;
      if (drawn) place(drawn.offsetWidth, drawn.offsetHeight, el.dataset.mode ?? "bubble");
    });
    sized.observe(document.getElementById("screen")!);
    return () => {
      watchers.delete(f);
      sized.disconnect();
    };
  }, []);
  const t = TEXT[state.lang];
  const set = (change: Partial<typeof state>, event?: string, payload?: unknown) => {
    Object.assign(state, change);
    changed(event, payload);
  };
  const time = (iso: string) => new Date(iso).toLocaleTimeString(state.lang, { hour: "numeric", minute: "2-digit" });
  return (
    <>
      <section id="screen" aria-label={t.hint}>
        <div className="d-app" aria-hidden>
          <header><i /><i /><i /><span>{t.crm}</span></header>
          <div>{Array.from({ length: 4 }, (_, c) => <ul key={c}>{Array.from({ length: [4, 3, 2, 3][c] }, (_, r) => <li key={r}><b /><b /><em /></li>)}</ul>)}</div>
        </div>
        <p>{t.hint}</p>
        <div id="bubble"><Bubble /></div>
      </section>
      <aside>
        <header>
          <div><h1>{t.title}</h1><p>{t.sub}</p></div>
          <button type="button" onClick={() => {
            const lang: Lang = state.lang === "ar" ? "en" : "ar";
            document.documentElement.lang = lang;
            document.dir = lang === "ar" ? "rtl" : "ltr";
            state.lang = lang;
            state.notices = [];
            void i18n.changeLanguage(lang).then(() => changed());
          }}>{t.lang}</button>
          <button type="button" onClick={() => {
            const theme = state.theme === "Light" ? "Dark" : "Light";
            document.documentElement.dataset.theme = theme.toLowerCase();
            set({ theme });
          }}>{state.theme === "Light" ? t.dark : t.light}</button>
        </header>
        <h2>{t.push}</h2>
        <div className="d-row">
          <button type="button" className="is-main" onClick={() => send("ready", "askBody")}>{t.ready}</button>
          <button type="button" onClick={() => send(null, "msgBody")}>{t.message}</button>
          <button type="button" onClick={newTask}>{t.task}</button>
        </div>
        <h2>{t.stock}</h2>
        <div className="d-row" role="group" aria-label={t.stock}>
          <button type="button" aria-pressed={!state.fresh} onClick={() => set({ fresh: false })}>{t.no}</button>
          <button type="button" aria-pressed={state.fresh} onClick={() => set({ fresh: true })}>{t.yes}</button>
        </div>
        <h2>{t.requests}</h2>
        {state.requests.length === 0 && <p>{t.none}</p>}
        <ul>
          {state.requests.map((r) => (
            <li key={r.id}>
              <strong>{t.name}</strong><span>{t[r.kind]} · {time(r.created_at)}</span>
              {r.state === "open" ? (
                <div className="d-row">
                  <button type="button" className="is-main" onClick={() => answer(r.id, "done")}>{t.ok}</button>
                  <button type="button" onClick={() => answer(r.id, "declined")}>{t.decline}</button>
                </div>
              ) : <em>{t[r.state]}</em>}
            </li>
          ))}
        </ul>
        <h2>{t.status}</h2>
        <div className="d-row" role="group" aria-label={t.status}>
          {(["tracking", "idle", "paused"] as const).map((s) => <button key={s} type="button" aria-pressed={state.status === s} onClick={() => set({ status: s }, "tracking-state")}>{t[s]}</button>)}
        </div>
      </aside>
    </>
  );
}
document.documentElement.dataset.theme = "light";
document.documentElement.lang = state.lang;
document.dir = state.lang === "ar" ? "rtl" : "ltr";
ReactDOM.createRoot(document.getElementById("root")!).render(<Demo />);
