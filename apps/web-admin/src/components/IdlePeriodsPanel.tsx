import { Fragment, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { reportDayTasks, reportIdleContext } from "../api/endpoints";
import type { RecordingAsset } from "../api/media";
import type { BackgroundContext, DayTaskSession, DisplayContext, OsStateReport } from "../api/types";
import type { Span } from "../lib/dayModel";
import { intlLocale, fmtDuration, fmtNumber } from "../lib/format";
import { idlePeriods, recordingWithin, type IdlePeriod } from "../lib/idlePeriods";
import { useAsync } from "../lib/useAsync";
import { Icon } from "../ui/Icon";
import { Empty } from "../ui/kit";
import { SessionPlayer } from "./SessionPlayer/SessionPlayer";

type IdleProps = {
  employeeId: string;
  businessId: string | null;
  day: Span;
  states: OsStateReport | null;
  recordings: RecordingAsset[];
};

type EvidenceContext = { displays: DisplayContext[]; background: BackgroundContext[]; tasks: DayTaskSession[] };
const EMPTY_CONTEXT: EvidenceContext = { displays: [], background: [], tasks: [] };
const idleClock = (ts: number) => new Date(ts * 1000).toLocaleTimeString(intlLocale(), {
  hour: "numeric", minute: "2-digit", second: "2-digit",
});
const periodKey = (period: IdlePeriod) => `${period.deviceId}:${period.start}`;

export function IdlePeriodsPanel({ employeeId, businessId, day, states, recordings }: IdleProps) {
  const { t } = useTranslation("app");
  const [open, setOpen] = useState<string | null>(null);
  const { periods, seconds } = useMemo(() => idlePeriods(states?.intervals ?? [], day), [states, day.start, day.end]);
  const [reviewing, setReviewing] = useState(false);
  const context = useAsync<EvidenceContext>(async () => {
    if (!reviewing) return EMPTY_CONTEXT;
    const [screen, tasks] = await Promise.allSettled([
      reportIdleContext(employeeId, day.start, day.end),
      businessId ? reportDayTasks(employeeId, businessId, day.start, day.end) : Promise.resolve({ sessions: [] }),
    ]);
    return {
      displays: screen.status === "fulfilled" ? screen.value.displays : [],
      background: screen.status === "fulfilled" ? screen.value.background : [],
      tasks: tasks.status === "fulfilled" ? tasks.value.sessions : [],
    };
  }, [reviewing, employeeId, businessId, day.start, day.end]);

  if (!states?.intervals.length) {
    return <Empty icon="coffee" title={t("idleReview.noData")} />;
  }

  return (
    <div className="day-feature">
      <div className="day-feature-head">
        <div>
          <h3>{t("idleReview.total")}</h3>
          <strong className="day-feature-total"><bdi>{fmtDuration(seconds)}</bdi></strong>
        </div>
        <p className="muted">{t("idleReview.basis")}</p>
      </div>
      {periods.length ? (
        <ol className="idle-periods">
          {periods.map((period) => {
            const key = periodKey(period);
            const expanded = open === key;
            return (
              <li key={key} className="idle-period">
                <button
                  type="button" className="idle-period-toggle" aria-expanded={expanded}
                  onClick={() => { setReviewing(true); setOpen(expanded ? null : key); }}
                >
                  <Icon name="clock" />
                  <bdi className="num">{idleClock(period.start)} – {idleClock(period.end)}</bdi>
                  <span className="badge badge-warn"><bdi>{fmtDuration(period.end - period.start)}</bdi></span>
                  <Icon name="chevronDown" />
                </button>
                {expanded ? (
                  <IdleEvidence period={period} recordings={recordings} context={context.data ?? EMPTY_CONTEXT} />
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : <Empty icon="coffee" title={t("idleReview.none")} />}
    </div>
  );
}

function IdleEvidence({ period, recordings, context }: { period: IdlePeriod; recordings: RecordingAsset[]; context: EvidenceContext }) {
  const { t } = useTranslation("app");
  const target = recordingWithin(recordings, period, period.deviceId);
  const clips = useMemo(() => target ? [target.recording] : [], [target?.recording]);
  const overlaps = (start: number, end: number, deviceId?: string) =>
    Boolean(period.deviceId && deviceId === period.deviceId && start < period.end && end > period.start);
  const displays = new Map<number, string>();
  for (const row of context.displays) {
    if (!displays.has(row.display_index) && overlaps(row.ts, row.ts + row.duration_s, row.device_id)) {
      displays.set(row.display_index, [row.app_name, row.window_title].filter(Boolean).join(" · "));
    }
  }
  const processes = [...new Set(context.background
    .filter((r) => overlaps(r.ts, r.ts + r.duration_s, r.device_id)).map((r) => r.process))];
  const tasks = [...new Set(context.tasks
    .filter((r) => overlaps(r.start, r.end, r.device_id)).map((r) => r.title))];

  return (
    <div className="idle-evidence">
      <dl>
        <dt>{t("idleReview.reason")}</dt><dd>{t("idleReview.noInput")}</dd>
        <dt>{t("idleReview.cause")}</dt><dd>{t("idleReview.unknown")}</dd>
        {[...displays].map(([index, what]) => (
          <Fragment key={index}>
            <dt>{t("idleReview.screen", { number: fmtNumber(index + 1) })}</dt><dd><bdi>{what}</bdi></dd>
          </Fragment>
        ))}
        {processes.length ? <><dt>{t("idleReview.background")}</dt><dd><bdi>{processes.join(" · ")}</bdi></dd></> : null}
        {tasks.length ? <><dt>{t("dayRecap.tasks")}</dt><dd><bdi>{tasks.join(" · ")}</bdi></dd></> : null}
      </dl>
      {target ? (
        <div className="idle-preview">
          <p className="muted">{t("idleReview.preview", { time: idleClock(target.at) })}</p>
          <SessionPlayer key={target.recording.id} recordings={clips} seek={{ ts: target.at, n: target.at }} samples={[]} autoPlay={false} />
        </div>
      ) : <p className="muted">{t("idleReview.noRecording")}</p>}
    </div>
  );
}
