import type { TFunction } from "i18next";
import type { RecordingAsset } from "../api/media";
import type { ActivityResponse, BrowserVisit, DayTaskSession, OsStateReport, ScreenshotMeta } from "../api/types";
import { safeHref, type Span } from "./dayModel";
import { fmtClock, fmtDuration, fmtHours } from "./format";
import { idlePeriods, recordingWithin } from "./idlePeriods";

export type RecapIcon = "activity" | "clock" | "globe" | "tasks" | "monitor" | "link";
export type RecapMetric = { value: number | null; format: (value: number) => string; label: string; icon: RecapIcon };
export type RecapSource =
  | { kind: "shot"; id: string; at: number; caption: string }
  | { kind: "recording"; recording: RecordingAsset; at: number; caption: string };

export type RecapScene =
  | { kind: "intro"; title: string; subtitle: string }
  | { kind: "metrics"; title: string; items: RecapMetric[] }
  | { kind: "evidence"; title: string; heading: string; icon: RecapIcon; tags: string[];
      detail?: string; sources: RecapSource[] }
  | { kind: "closing"; title: string; groups: { title: string; icon: RecapIcon; lines: string[] }[] };

export const RECAP_SECONDS: Record<RecapScene["kind"], number> = {
  intro: 4.6, metrics: 6.5, evidence: 6.2, closing: 6.5,
};

type Candidate = Span & { device_id?: string };

function sourceBuilder(shots: ScreenshotMeta[], recordings: RecordingAsset[], t: TFunction<"app">) {
  const used = new Set<string>();
  return (spans: Candidate[], matches = (_: ScreenshotMeta) => true): RecapSource[] => {
    const options: RecapSource[] = [];
    for (const span of spans) {
      if (!span.device_id) continue;
      const midpoint = (span.start + span.end) / 2;
      const candidates = shots.filter((shot) => shot.device_id === span.device_id && shot.ts >= span.start &&
        shot.ts < span.end && matches(shot) && !used.has(shot.client_uuid));
      candidates.sort((a, b) => Math.abs(a.ts - midpoint) - Math.abs(b.ts - midpoint));
      const shot = candidates[0];
      if (shot) {
        used.add(shot.client_uuid);
        options.push({ kind: "shot", id: shot.client_uuid, at: shot.ts,
          caption: t("dayRecap.captureAt", { time: fmtClock(shot.ts) }) });
      }
      const target = recordingWithin(recordings, span, span.device_id);
      if (target) {
        options.push({ kind: "recording", ...target,
          caption: t("dayRecap.recordedAt", { time: fmtClock(target.at) }) });
      }
      if (options.length) break;
    }
    return options;
  };
}

export function buildRecapScenes({
  name, date, day, activity, visits, states, sessions, shots, recordings, t,
}: {
  name: string; date: string; day: Span; activity: ActivityResponse; visits: BrowserVisit[];
  states: OsStateReport | null; sessions: DayTaskSession[] | null; shots: ScreenshotMeta[];
  recordings: RecordingAsset[]; t: TFunction<"app">;
}): RecapScene[] {
  const clip = (start: number, end: number, device_id?: string) => ({
    start: Math.max(start, day.start), end: Math.min(end, day.end), device_id,
  });
  const idle = idlePeriods(states?.intervals ?? [], day);
  const longest = [...idle.periods].sort((a, b) => (b.end - b.start) - (a.end - a.start))[0];
  const hasStates = Boolean(states?.intervals.length);
  const apps = [...activity.breakdown].sort((a, b) => b.duration_s - a.duration_s);
  const active = hasStates ? states?.totals.active_s ?? 0 : apps.reduce((sum, app) => sum + app.duration_s, 0);
  const sites = new Map<string, { url: string; label: string; seconds: number; spans: Candidate[] }>();
  for (const visit of visits) {
    const url = safeHref(visit.url);
    if (!url || visit.duration_s <= 0) continue;
    const span = clip(visit.ts, visit.ts + visit.duration_s, visit.device_id);
    if (span.end <= span.start) continue;
    // Keep the canonical URL for evidence matching. Query parameters stay off screen.
    const parsed = new URL(url);
    const site = sites.get(url) ?? { url, label: parsed.hostname + parsed.pathname, seconds: 0, spans: [] };
    site.seconds += span.end - span.start;
    site.spans.push(span);
    sites.set(url, site);
  }
  const pages = [...sites.values()].sort((a, b) => b.seconds - a.seconds);
  const domains = new Set(pages.map((page) => new URL(page.url).hostname));
  const tasks = new Map<string, { title: string; seconds: number; completed: boolean; spans: Candidate[] }>();
  for (const session of sessions ?? []) {
    const span = clip(session.start, session.end, session.device_id);
    if (span.end <= span.start) continue;
    const task = tasks.get(session.task_id) ?? { title: session.title, seconds: 0, completed: false, spans: [] };
    task.seconds += span.end - span.start;
    task.completed ||= session.end_reason === "completed";
    task.spans.push(span);
    tasks.set(session.task_id, task);
  }
  const formatPercent = (n: number) => `${Math.round(n)}%`;
  const observed = active + idle.seconds;
  const first = states?.first_activity ?? activity.samples[0]?.ts;
  const last = states?.last_activity ?? activity.samples.reduce((end, row) => Math.max(end, row.ts + row.duration_s), 0);
  const scenes: RecapScene[] = [
    { kind: "intro", title: t("dayRecap.workOf", { name }), subtitle: date },
    { kind: "metrics", title: first && last
      ? t("dayRecap.workWindow", { from: fmtClock(first), to: fmtClock(last) }) : t("dayRecap.dayNumbers"), items: [
      { value: hasStates || apps.length ? active : null, format: fmtHours, label: t("dayRecap.activeHours"), icon: "activity" },
      { value: hasStates && observed ? 100 * idle.seconds / observed : null, format: formatPercent, label: t("dayRecap.rawIdle"), icon: "clock" },
      { value: domains.size, format: String, label: t("dayRecap.sites"), icon: "globe" },
      { value: sessions === null ? null : tasks.size, format: String, label: t("dayRecap.tasks"), icon: "tasks" },
    ] },
  ];

  const source = sourceBuilder(shots, recordings, t);
  const windowLabel = ({ start, end }: Span) => t("dayRecap.workWindow", { from: fmtClock(start), to: fmtClock(end) });
  const byLength = (a: Span, b: Span) => b.end - b.start - (a.end - a.start);
  for (const task of [...tasks.values()].sort((a, b) => b.seconds - a.seconds).slice(0, 3)) {
    const spans = [...task.spans].sort(byLength);
    scenes.push({ kind: "evidence", title: task.title, heading: t("dayRecap.tasks"), icon: "tasks",
      tags: [fmtDuration(task.seconds), windowLabel(spans[0])], sources: source(spans),
      detail: task.completed ? t("dayRecap.taskCompleted") : undefined });
  }
  for (const page of pages.slice(0, Math.max(1, 4 - tasks.size))) {
    const spans = [...page.spans].sort(byLength);
    scenes.push({ kind: "evidence", title: page.label, heading: t("dayRecap.links"), icon: "link",
      tags: [fmtDuration(page.seconds), windowLabel(spans[0])],
      sources: source(spans, (shot) => Boolean(shot.page_url && safeHref(shot.page_url) === page.url)) });
  }
  if (longest) {
    scenes.push({ kind: "evidence", title: t("dayRecap.longestIdle"), heading: t("idleReview.tab"), icon: "clock",
      tags: [fmtDuration(longest.end - longest.start), windowLabel(longest)],
      detail: t("idleReview.noInput"), sources: source([{ ...longest, device_id: longest.deviceId }]) });
  }

  // Include a neutral day capture when the chapters could only find video
  // references, which may be unavailable to the browser's encoder.
  const media = scenes.flatMap((scene) => scene.kind === "evidence" ? scene.sources : []);
  const shot = shots.find((item) => item.ts >= day.start && item.ts < day.end);
  if (!media.length || (shot && !media.some((item) => item.kind === "shot"))) {
    const target = recordingWithin(recordings, day);
    const sources: RecapSource[] = [];
    if (shot) sources.push({ kind: "shot", id: shot.client_uuid, at: shot.ts,
      caption: t("dayRecap.captureAt", { time: fmtClock(shot.ts) }) });
    if (target) sources.push({ kind: "recording", ...target,
      caption: t("dayRecap.recordedAt", { time: fmtClock(target.at) }) });
    if (sources.length) scenes.push({ kind: "evidence", title: t("dayRecap.screen"), heading: date, icon: "monitor", tags: [], sources });
  }

  scenes.push({ kind: "closing", title: t("dayRecap.closing"), groups: [
    { title: t("dayRecap.apps"), icon: "activity", lines: apps.slice(0, 3).map((app) => `${app.app_name} · ${fmtDuration(app.duration_s)}`) },
    { title: t("dayRecap.sites"), icon: "globe", lines: [...domains].slice(0, 3) },
    { title: t("dayRecap.tasks"), icon: "tasks", lines: sessions === null ? [t("dayRecap.tasksUnavailable")] :
      [...tasks.values()].slice(0, 3).map((task) => `${task.title} · ${fmtDuration(task.seconds)}`) },
  ] });
  return scenes;
}
