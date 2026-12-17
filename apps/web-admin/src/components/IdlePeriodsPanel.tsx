import { Fragment, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { reportDayTasks, reportIdleContext, reportScreenshots } from "../api/endpoints";
import type { RecordingAsset } from "../api/media";
import type { BackgroundContext, BrowserVisit, DayTaskSession, DisplayContext, OsStateReport, ScreenshotMeta } from "../api/types";
import { safeHref, type Span } from "../lib/dayModel";
import { intlLocale, fmtDuration, fmtNumber } from "../lib/format";
import { idlePeriods, recordingWithin, type IdlePeriod } from "../lib/idlePeriods";
import { useAsync } from "../lib/useAsync";
import { Icon } from "../ui/Icon";
import { Dialog, Empty, ErrorNote } from "../ui/kit";
import { ShotImage } from "./ScreenshotsPanel";
import { SessionPlayer } from "./SessionPlayer/SessionPlayer";

type IdleProps = {
  employeeId: string;
  businessId: string | null;
  day: Span;
  states: OsStateReport | null;
  recordings: RecordingAsset[];
  visits: BrowserVisit[];
};

type EvidenceContext = { displays: DisplayContext[]; background: BackgroundContext[]; tasks: DayTaskSession[] };
const EMPTY_CONTEXT: EvidenceContext = { displays: [], background: [], tasks: [] };
const idleClock = (ts: number) => new Date(ts * 1000).toLocaleTimeString(intlLocale(), {
  hour: "numeric", minute: "2-digit", second: "2-digit",
});
const periodKey = (period: IdlePeriod) => `${period.deviceId}:${period.start}`;

export function IdlePeriodsPanel({ employeeId, businessId, day, states, recordings, visits }: IdleProps) {
  const { t } = useTranslation("app");
  const [open, setOpen] = useState<string | null | undefined>(undefined);
  const { periods, seconds } = useMemo(() => idlePeriods(states?.intervals ?? [], day), [states, day.start, day.end]);
  const selected = open === undefined && periods.length ? periodKey(periods[0]) : open;
  const reviewing = Boolean(selected);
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
            const expanded = selected === key;
            return (
              <li key={key} className="idle-period">
                <button
                  type="button" className="idle-period-toggle" aria-expanded={expanded}
                  onClick={() => setOpen(expanded ? null : key)}
                >
                  <Icon name="clock" />
                  <bdi className="num">{idleClock(period.start)} – {idleClock(period.end)}</bdi>
                  <span className="badge badge-warn"><bdi>{fmtDuration(period.end - period.start)}</bdi></span>
                  <Icon name="chevronDown" />
                </button>
                {expanded ? (
                  <IdleEvidence employeeId={employeeId} period={period} recordings={recordings} visits={visits} context={context.data ?? EMPTY_CONTEXT} />
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : <Empty icon="coffee" title={t("idleReview.none")} />}
    </div>
  );
}

function IdleEvidence({ employeeId, period, recordings, visits, context }: Pick<IdleProps, "employeeId" | "recordings" | "visits"> & {
  period: IdlePeriod;
  context: EvidenceContext;
}) {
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
      <IdleSupportingEvidence employeeId={employeeId} period={period} visits={visits} />
      {target ? (
        <div className="idle-preview">
          <p className="muted">{t("idleReview.preview", { time: idleClock(target.at) })}</p>
          <SessionPlayer key={target.recording.id} recordings={clips} seek={{ ts: target.at, n: target.at }} samples={[]} autoPlay={false} />
        </div>
      ) : <p className="muted">{t("idleReview.noRecording")}</p>}
    </div>
  );
}

const SCREEN_LIMIT = 6;

function IdleSupportingEvidence({ employeeId, period, visits }: Pick<IdleProps, "employeeId" | "visits"> & { period: IdlePeriod }) {
  const { t } = useTranslation("app");
  const [selected, setSelected] = useState<ScreenshotMeta | null>(null);
  const [offset, setOffset] = useState(0);
  const report = useAsync(async () => {
    if (!period.deviceId) return { items: [] as ScreenshotMeta[], more: false };
    const { screenshots } = await reportScreenshots(employeeId, period.start, period.end, SCREEN_LIMIT + 1, offset, period.deviceId);
    return {
      items: screenshots.slice(0, SCREEN_LIMIT).filter((shot) =>
        shot.device_id === period.deviceId && shot.ts >= period.start && shot.ts < period.end),
      more: screenshots.length > SCREEN_LIMIT,
    };
  }, [employeeId, period.start, period.end, period.deviceId, offset]);
  const links = useMemo(() => {
    const matched = new Map<string, BrowserVisit>();
    for (const visit of visits) {
      if (!period.deviceId || visit.device_id !== period.deviceId || visit.ts >= period.end ||
          visit.ts + visit.duration_s <= period.start || visit.duration_s <= 0) continue;
      const url = safeHref(visit.url);
      if (url && (!matched.has(url) || visit.ts < matched.get(url)!.ts)) matched.set(url, visit);
    }
    return [...matched].sort(([, a], [, b]) => a.ts - b.ts);
  }, [visits, period]);
  const shotLabel = (shot: ScreenshotMeta) => t("idleReview.captureAt", { time: idleClock(shot.ts) });
  const page = selected?.page_url ? safeHref(selected.page_url) : null;
  return (
    <div className="idle-supporting-evidence">
      <section>
        <h4>{t("idleReview.captures")}</h4>
        <ErrorNote error={report.error} onRetry={report.reload} />
        {report.loading ? <p role="status" className="muted">{t("idleReview.loadingEvidence")}</p> : null}
        {report.data?.items.length ? (
          <ul className="idle-shots">
            {report.data.items.map((shot) => (
              <li key={shot.client_uuid}>
                <button type="button" className="btn idle-shot-button" onClick={() => setSelected(shot)}>
                  <ShotImage id={shot.client_uuid} alt="" />
                  <bdi>{shotLabel(shot)}</bdi>
                </button>
              </li>
            ))}
          </ul>
        ) : report.data && !report.loading ? <p className="muted">{t("idleReview.noCaptures")}</p> : null}
        {offset > 0 || report.data?.more ? (
          <div className="idle-shot-pages">
            <button type="button" className="btn btn-sm" disabled={offset === 0 || report.loading}
              onClick={() => setOffset(offset - SCREEN_LIMIT)}>{t("idleReview.previousCaptures")}</button>
            <button type="button" className="btn btn-sm" disabled={!report.data?.more || report.loading}
              onClick={() => setOffset(offset + SCREEN_LIMIT)}>{t("idleReview.nextCaptures")}</button>
          </div>
        ) : null}
      </section>
      <section>
        <h4>{t("idleReview.links")}</h4>
        {links.length ? (
          <ul className="idle-links">
            {links.map(([url, visit]) => (
              <li key={url}>
                <a href={url} target="_blank" rel="noopener noreferrer">
                  <Icon name="link" /><bdi>{visit.page_title || url}</bdi>
                </a>
                <time className="muted"><bdi>{idleClock(Math.max(visit.ts, period.start))}</bdi></time>
              </li>
            ))}
          </ul>
        ) : <p className="muted">{t("idleReview.noLinks")}</p>}
      </section>
      <Dialog open={Boolean(selected)} onClose={() => setSelected(null)} wide title={selected ? shotLabel(selected) : ""}>
        {selected ? <ShotImage id={selected.client_uuid} alt={shotLabel(selected)} full /> : null}
        {page ? <a href={page} className="btn btn-sm" target="_blank" rel="noopener noreferrer"><Icon name="external" />{t("employee.openPage")}</a> : null}
      </Dialog>
    </div>
  );
}
