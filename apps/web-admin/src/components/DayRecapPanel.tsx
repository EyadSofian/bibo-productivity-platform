import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { reportDayTasks } from "../api/endpoints";
import type { RecordingAsset } from "../api/media";
import type { ActivityResponse, BrowserVisit, OsStateReport } from "../api/types";
import { type Span, safeHref } from "../lib/dayModel";
import { fmtClock, fmtDuration, fmtLongDay } from "../lib/format";
import { idlePeriods, recordingWithin } from "../lib/idlePeriods";
import { renderRecapVideo, type RecapScene } from "../lib/recapVideo";
import { rollupByDomain, rollupByPage } from "../lib/rollup";
import { Icon } from "../ui/Icon";

export function DayRecapPanel({ employeeId, businessId, name, day, activity, visits, states, recordings, active }: {
  employeeId: string;
  businessId: string | null;
  name: string;
  day: Span;
  activity: ActivityResponse;
  visits: BrowserVisit[];
  states: OsStateReport | null;
  recordings: RecordingAsset[];
  active: boolean;
}) {
  const { t, i18n } = useTranslation("app");
  const [pending, setPending] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  const [result, setResult] = useState<{ url: string; extension: string } | null>(null);
  const job = useRef<AbortController | null>(null);
  useEffect(() => () => job.current?.abort(), []);
  useEffect(() => () => { if (result) URL.revokeObjectURL(result.url); }, [result]);

  useEffect(() => { if (!active) videoRef.current?.pause(); }, [active]);

  const generate = async () => {
    if (job.current) return;
    const controller = new AbortController();
    job.current = controller;
    setPending(true);
    setFailed(false);
    const { signal } = controller;
    try {
      const sessions = businessId
        ? await reportDayTasks(employeeId, businessId, day.start, day.end).then((r) => r.sessions).catch(() => null)
        : null;
      if (signal.aborted) return;
      const idle = idlePeriods(states?.intervals ?? [], day);
      const longest = idle.periods.reduce<(typeof idle.periods)[number] | null>((best, current) =>
        !best || current.end - current.start > best.end - best.start ? current : best, null);
      const apps = [...activity.breakdown].sort((a, b) => b.duration_s - a.duration_s);
      const sites = rollupByDomain(visits.filter((visit) => safeHref(visit.url)));
      const links = sites.flatMap((site) => rollupByPage(visits, site.domain))
        .filter((visit) => safeHref(visit.url))
        .sort((a, b) => b.totalS - a.totalS);
      const trackedTasks = new Map<string, { title: string; duration: number; completed: boolean }>();
      for (const item of sessions ?? []) {
        const task = trackedTasks.get(item.task_id) ?? { title: item.title, duration: 0, completed: false };
        task.duration += item.end - item.start;
        task.completed ||= item.end_reason === "completed";
        trackedTasks.set(item.task_id, task);
      }
      const hasStates = Boolean(states?.intervals.length);
      const seconds = hasStates ? states?.totals.active_s ?? 0 : apps.reduce((sum, app) => sum + app.duration_s, 0);
      const none = [{ label: t("dayRecap.noEntries") }];
      const scenes: RecapScene[] = [
        { title: t("dayRecap.title"), lines: [
          { label: t("dayRecap.active"), value: hasStates || apps.length ? fmtDuration(seconds) : "—" },
          { label: t("dayRecap.rawIdle"), value: hasStates ? fmtDuration(idle.seconds) : "—" },
          { label: t("dayRecap.periods"), value: hasStates ? String(idle.periods.length) : "—" },
          ...(longest ? [{ label: t("dayRecap.longest", { time: fmtClock(longest.start) }),
            value: fmtDuration(longest.end - longest.start) }] : []),
        ] },
        { title: t("dayRecap.apps"), lines: apps.length ? apps.slice(0, 4).map((app) => ({ label: app.app_name, value: fmtDuration(app.duration_s) })) : none },
        { title: t("dayRecap.sites"), lines: sites.length ? sites.slice(0, 4).map((site) => ({ label: site.domain, value: fmtDuration(site.totalS) })) : none },
        { title: t("dayRecap.links"), lines: links.length ? links.slice(0, 4).map((link) => {
          const url = new URL(link.url);
          return { label: (url.hostname + url.pathname).slice(0, 88), value: fmtClock(link.firstTs) };
        }) : none },
        { title: t("dayRecap.tasks"), lines: sessions === null ? [{ label: t("dayRecap.tasksUnavailable") }] :
          trackedTasks.size ? [...trackedTasks.values()].sort((a, b) => b.duration - a.duration).slice(0, 4).map((task) => ({
            label: task.completed ? t("dayRecap.completed", { title: task.title }) : task.title,
            value: fmtDuration(task.duration),
          })) : none },
      ];
      const evidence = recordingWithin(recordings, day);
      scenes.push(evidence
        ? { title: t("dayRecap.recordedAt", { time: fmtClock(evidence.at) }), lines: [], evidence }
        : { title: t("dayRecap.screen"), lines: [{ label: t("idleReview.noRecording") }] });
      const { blob, extension } = await renderRecapVideo(
        scenes, `${name} · ${fmtLongDay(new Date(day.start * 1000))}`, i18n.dir() === "rtl", t("dayRecap.frameUnavailable"), signal,
      );
      if (!signal.aborted) setResult({ url: URL.createObjectURL(blob), extension });
    } catch {
      if (!signal.aborted) setFailed(true);
    } finally {
      if (!signal.aborted) {
        job.current = null;
        setPending(false);
      }
    }
  };

  return (
    <div className="day-feature">
      <div className="day-feature-head">
        <div>
          <h3>{t("dayRecap.title")}</h3>
          <p className="muted">{t("dayRecap.hint")}</p>
        </div>
        <button type="button" className="btn btn-primary" disabled={pending} onClick={() => void generate()}>
          {pending ? <span className="spinner" /> : <Icon name="play" />}
          {t(pending ? "dayRecap.generating" : "dayRecap.generate")}
        </button>
      </div>
      {pending ? <p role="status" className="muted">{t("dayRecap.wait")}</p> : null}
      {failed ? <p role="alert" className="alert alert-warn">{t("dayRecap.failed")}</p> : null}
      {result ? (
        <div className="day-recap-result">
          <video ref={videoRef} src={result.url} controls playsInline aria-label={t("dayRecap.title")} />
          <a className="btn btn-sm" href={result.url} download={`bibo-day-${day.start}.${result.extension}`}>
            <Icon name="download" />{t("dayRecap.download")}
          </a>
        </div>
      ) : null}
    </div>
  );
}
