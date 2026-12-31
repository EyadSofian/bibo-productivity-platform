import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Empty, hm } from "./bubbleKit";

type DayState = "present" | "leave" | "holiday" | "off" | "none" | "waiting" | "unknown";
export type AttendanceDay = {
  date: string;
  state: DayState;
  first_in: string | null;
  last_out: string | null;
  minutes: number;
  /** Punched in, and not out since. */
  open: boolean;
  note: string;
};
type Leave = { id: number; type: string; from: string | null; to: string | null; days: number; state: "waiting" | "approved" | "refused" };
type Balance = { type: string; left: number; total: number; unit: "days" | "hours" };
/** From Odoo, each part with the time it was read (apps/ai/bibo_ai/hr.py). A part Odoo refused is missing. */
export type HR = {
  attendance?: { at: string; days: AttendanceDay[] };
  leaves?: { at: string; items: Leave[] };
  balances?: { at: string; items: Balance[] };
};

/** en-CA writes a date as the server does. */
const isoToday = () => new Date().toLocaleDateString("en-CA");
/** A bare date is that calendar day here, not midnight in London. */
const localDay = (iso: string) => new Date(`${iso}T12:00:00`);
const clock = (iso: string, locale: string) => new Date(iso).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });

export const todayOf = (hr: HR | null | undefined) => hr?.attendance?.days.find((d) => d.date === isoToday()) ?? null;

/** From the first punch to the last: the line is whole once they punched out. */
export function PunchLine({ day }: { day: AttendanceDay | null }) {
  const { t, i18n } = useTranslation();
  const inside = !!day?.first_in && !day.last_out;
  return (
    <div className="bb-punch" data-state={day?.last_out ? "out" : day?.first_in ? "in" : "none"}>
      <span><small>{t("bubble.att.in")}</small><b>{day?.first_in ? clock(day.first_in, i18n.language) : "–"}</b></span>
      <i aria-hidden />
      <span><small>{t("bubble.att.out")}</small><b>{day?.last_out ? clock(day.last_out, i18n.language) : inside ? t(day?.open ? "bubble.att.noOut" : "bubble.att.unknown") : "–"}</b></span>
    </div>
  );
}

function Calendar({ days }: { days: AttendanceDay[] }) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const [picked, setPicked] = useState<string | null>(null);
  const shown = days.find((d) => d.date === picked) ?? days[0];
  const oldest = [...days].reverse();
  // The week starts on Saturday in Egypt.
  const first = lang.startsWith("ar") ? 6 : 1;
  const lead = (localDay(oldest[0].date).getDay() - first + 7) % 7;
  const count = (state: DayState) => days.filter((d) => d.state === state).length;
  const long = (iso: string) => localDay(iso).toLocaleDateString(lang, { weekday: "long", day: "numeric", month: "long" });
  return (
    <section className="bb-card">
      <h3>{t("bubble.att.weeks")}</h3>
      <div className="bb-cal">
        {Array.from({ length: 7 }, (_, i) => (
          // 3 January 2027 is a Sunday.
          <small key={i} aria-hidden>{new Date(2027, 0, 3 + ((first + i) % 7), 12).toLocaleDateString(lang, { weekday: lang.startsWith("ar") ? "short" : "narrow" })}</small>
        ))}
        {oldest.map((d, i) => (
          <button
            key={d.date} type="button" data-state={d.state} aria-pressed={d === shown} style={i ? undefined : { gridColumnStart: lead + 1 }}
            aria-label={`${long(d.date)}. ${t(`bubble.att.state.${d.state}`)}`} onClick={() => setPicked(d.date)}
          >
            {localDay(d.date).getDate()}
          </button>
        ))}
      </div>
      <ul className="bb-key">
        {(["present", "none", "leave"] as const).map((s) => <li key={s} data-state={s}>{t(`bubble.att.state.${s}`)} <bdi>{count(s)}</bdi></li>)}
      </ul>
      <div className="bb-picked" aria-live="polite">
        <div><strong>{long(shown.date)}</strong><span>{[t(`bubble.att.state.${shown.state}`), shown.note].filter(Boolean).join(" · ")}</span></div>
        {shown.first_in && (
          <>
            <PunchLine day={shown} />
            {shown.minutes > 0 && <p className="bb-quiet">{t("bubble.att.between")} <bdi dir="ltr">{hm(shown.minutes * 60)}</bdi></p>}
          </>
        )}
      </div>
    </section>
  );
}

export function AttendanceTab({ hr, linked }: { hr: HR | null; linked: boolean }) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  if (!linked) return <Empty icon="attendance" title={t("bubble.att.notLinked")} body={t("bubble.att.notLinkedBody")} />;
  const days = hr?.attendance?.days ?? [];
  if (!days.length && !hr?.leaves && !hr?.balances) return <Empty icon="attendance" title={t("bubble.att.noData")} body={t("bubble.att.noDataBody")} />;
  const short = (iso: string) => localDay(iso).toLocaleDateString(lang, { day: "numeric", month: "short" });
  const amount = (n: number) => n.toLocaleString(lang, { maximumFractionDigits: 2 });
  const read = hr?.attendance?.at ?? hr?.leaves?.at ?? hr?.balances?.at;
  const leaves = hr?.leaves?.items ?? [];
  return (
    <>
      {days.length > 0 ? <Calendar days={days} /> : <section className="bb-card"><p className="bb-quiet">{t("bubble.att.noDays")}</p></section>}
      <section className="bb-card">
        <h3>{t("bubble.att.balance")}</h3>
        {!hr?.balances?.items.length && <p className="bb-quiet">{t(hr?.balances ? "bubble.att.noBalance" : "bubble.att.noBalanceData")}</p>}
        <ul className="bb-balances">
          {hr?.balances?.items.map((b) => (
            <li key={b.type}>
              <span dir="auto">{b.type}</span>
              <span>{t(b.unit === "hours" ? "bubble.att.leftHours" : "bubble.att.leftDays", { left: amount(b.left), total: amount(b.total) })}</span>
              <i aria-hidden><b style={{ width: `${Math.max(0, Math.min(100, (b.left / b.total) * 100))}%` }} /></i>
            </li>
          ))}
        </ul>
      </section>
      {hr?.leaves && (
        <section className="bb-card">
          <h3>{t("bubble.att.leaves")}</h3>
          {leaves.length === 0 && <p className="bb-quiet">{t("bubble.att.noLeaves")}</p>}
          <ul className="bb-leaves">
            {leaves.map((l) => (
              <li key={l.id}>
                <div>
                  <strong dir="auto">{l.type}</strong>
                  <span>{l.from && (l.to && l.to !== l.from ? `${short(l.from)} – ${short(l.to)}` : short(l.from))}</span>
                </div>
                <em data-state={l.state}>{t(`bubble.att.leave.${l.state}`)}</em>
              </li>
            ))}
          </ul>
        </section>
      )}
      {read && (
        <p className="bb-quiet bb-source">
          {t("bubble.att.source", { time: new Date(read).toLocaleString(lang, { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) })}
        </p>
      )}
    </>
  );
}
