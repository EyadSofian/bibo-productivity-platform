import { lazy, Suspense, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { motion } from "framer-motion";
import {
  reportActivity,
  reportBrowser,
  reportEmployees,
  reportKeystrokes,
  reportPresence,
  reportStates,
} from "../api/endpoints";
import { listEmployeeRecordings, type RecordingAsset } from "../api/media";
import type { ActivityResponse, BrowserVisit, KeystrokeBucket, OsStateReport } from "../api/types";
import { usePageHeader } from "../app/AppShell";
import { useBusinesses } from "../app/useBusinesses";
import { SessionPlayer, type SeekRequest } from "../components/SessionPlayer/SessionPlayer";
import { ScreenshotsPanel, ShotImage } from "../components/ScreenshotsPanel";
import { TimelapsePlayer, type VideoAt } from "../components/TimelapsePlayer";
import { AiSummaryCard } from "../components/AiSummaryCard";
import { DayRecapPanel } from "../components/DayRecapPanel";
import { IdlePeriodsPanel } from "../components/IdlePeriodsPanel";
import { ResetPasswordDialog } from "../components/ResetPasswordDialog";
import { pageShotIndex } from "../lib/aiReport";
import { deriveCommunicationSessions } from "../lib/communicationEvidence";
import { dayRange, elapsedEnd, isoDate, isSameDay, localDayWindow, parseIsoDate } from "../lib/day";
import { firstRecordedMoment, safeHref, uniqueVisits, workingWindow } from "../lib/dayModel";
import { activityLog, hasMouseData, inputByHour, inputTotals, windowTitles, type InputMetric } from "../lib/employeeDay";
import {
  fmtBytes,
  fmtClock,
  fmtCompact,
  fmtDistance,
  fmtDuration,
  fmtNumber,
  fmtRelative,
  usagePercent,
} from "../lib/format";
import { idlePeriods } from "../lib/idlePeriods";
import { rollupByDomain, rollupByPage, type PageRollup } from "../lib/rollup";
import { useAsync } from "../lib/useAsync";
import { DayRibbon, HourBars, SplitBar, type HourBar } from "../ui/charts";
import { Icon, type IconName } from "../ui/Icon";
import {
  Avatar,
  Badge,
  Card,
  DayNav,
  Dialog,
  Empty,
  ErrorNote,
  LoadingRows,
  PresenceBadge,
  Segmented,
  UsageList,
} from "../ui/kit";
import { PageMotion } from "../ui/motion";

const DeviceLiveVideo = lazy(() => import("../components/LivePlayer/DeviceLiveVideo"));

type WorkspaceMode = "overview" | "apps" | "activity" | "idle" | "media";
type MediaSubMode = "video" | "screenshots" | "recap";

function parseWorkspaceParam(raw: string | null): { mode: WorkspaceMode; mediaSub: MediaSubMode } {
  switch (raw) {
    case "apps":
    case "sites":
      return { mode: "apps", mediaSub: "video" };
    case "input":
    case "log":
    case "activity":
      return { mode: "activity", mediaSub: "video" };
    case "idle":
      return { mode: "idle", mediaSub: "video" };
    case "screenshots":
      return { mode: "media", mediaSub: "screenshots" };
    case "recap":
      return { mode: "media", mediaSub: "recap" };
    case "video":
    case "media":
      return { mode: "media", mediaSub: "video" };
    default:
      return { mode: "overview", mediaSub: "video" };
  }
}

type DayData = {
  activity: ActivityResponse;
  visits: BrowserVisit[];
  rawVisits: BrowserVisit[];
  buckets: KeystrokeBucket[];
  states: OsStateReport | null;
  recordings: RecordingAsset[];
};

const EMPTY_DAY: DayData = {
  activity: { samples: [], breakdown: [] },
  visits: [],
  rawVisits: [],
  buckets: [],
  states: null,
  recordings: [],
};

export default function EmployeeDay() {
  const { id = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const day = parseIsoDate(params.get("day"));
  return <EmployeeDayContent key={`${id}:${isoDate(day)}`} id={id} day={day} params={params} setParams={setParams} />;
}

function EmployeeDayContent({
  id,
  day,
  params,
  setParams,
}: {
  id: string;
  day: Date;
  params: URLSearchParams;
  setParams: ReturnType<typeof useSearchParams>[1];
}) {
  const { t } = useTranslation("app");
  const { selectedId } = useBusinesses();
  const range = useMemo(() => dayRange(day), [day.getTime()]); // eslint-disable-line react-hooks/exhaustive-deps
  const isToday = isSameDay(day, new Date());

  const initial = parseWorkspaceParam(params.get("tab"));
  const [mode, setMode] = useState<WorkspaceMode>(initial.mode);
  const [mediaSub, setMediaSub] = useState<MediaSubMode>(initial.mediaSub);
  const [seek, setSeek] = useState<SeekRequest | null>(null);
  const [liveOpen, setLiveOpen] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [videoAt, setVideoAt] = useState<VideoAt | null>(null);
  const workspaceRef = useRef<HTMLDivElement>(null);

  const setDay = (d: Date) => {
    const next = new URLSearchParams(params);
    if (isSameDay(d, new Date())) next.delete("day");
    else next.set("day", isoDate(d));
    setParams(next, { replace: true });
  };

  const selectMode = (nextMode: WorkspaceMode, nextMedia?: MediaSubMode) => {
    setMode(nextMode);
    if (nextMedia) setMediaSub(nextMedia);
    const next = new URLSearchParams(params);
    const tabParam = nextMode === "media" && nextMedia && nextMedia !== "video" ? nextMedia : nextMode;
    next.set("tab", tabParam);
    setParams(next, { replace: true });
  };

  const jumpToWorkspace = (nextMode: WorkspaceMode, nextMedia?: MediaSubMode) => {
    selectMode(nextMode, nextMedia);
    workspaceRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  };

  const roster = useAsync(
    () => (selectedId ? reportEmployees(selectedId, localDayWindow()) : Promise.resolve({ employees: [] })),
    [selectedId],
    30_000,
  );
  const person = roster.data?.employees.find((e) => e.id === id) ?? null;

  const presence = useAsync(() => reportPresence(id).then((r) => r.presence).catch(() => null), [id], 20_000);

  const data = useAsync<DayData>(
    async () => {
      const to = elapsedEnd(range) || range.end;
      const end = Math.max(range.start + 1, to);
      const [activity, browser, keys, states, recordings] = await Promise.all([
        reportActivity(id, range.start, end),
        reportBrowser(id, range.start, end),
        reportKeystrokes(id, range.start, end),
        reportStates(id, range.start, end).catch(() => null),
        listEmployeeRecordings(id, range.start, range.end).catch(() => ({ recordings: [] as RecordingAsset[] })),
      ]);
      return {
        activity,
        visits: uniqueVisits(browser.visits),
        rawVisits: browser.visits,
        buckets: keys.buckets,
        states,
        recordings: recordings.recordings,
      };
    },
    [id, range.start],
    isToday ? 60_000 : undefined,
  );

  const d = data.data ?? EMPTY_DAY;
  const name = person?.display_name ?? t("employee.unknown");
  const live = presence.data ?? null;
  const online = live ? live.state !== "offline" : person ? person.presence_state !== "offline" : false;
  const deviceId = live?.device_id ?? person?.device_id ?? null;

  usePageHeader(name, person ? person.email || person.username || undefined : undefined);

  const input = useMemo(() => inputTotals(d.buckets), [d.buckets]);
  const mouseReported = hasMouseData(d.buckets);
  const appSeconds = d.activity.breakdown.reduce((s, b) => s + b.duration_s, 0);
  const totals = d.states?.totals;
  const worked = totals && totals.active_s > 0 ? totals.active_s : appSeconds;
  const first = d.states?.first_activity ?? d.activity.samples[0]?.ts ?? null;
  const lastSample = d.activity.samples[d.activity.samples.length - 1];
  const last = d.states?.last_activity ?? (lastSample ? lastSample.ts + lastSample.duration_s : null);
  const nowSec = Math.floor(Date.now() / 1000);
  const view = workingWindow(
    { start: range.start, end: range.end },
    [first, last, isToday ? nowSec : null, ...d.recordings.map((r) => Date.parse(r.started_at) / 1000)].filter(
      (m): m is number => typeof m === "number" && Number.isFinite(m),
    ),
  );
  const accounted = (totals?.active_s ?? worked) + (totals?.idle_s ?? 0) + (totals?.suspended_s ?? 0);
  const gapInSpan = first && last ? Math.max(0, last - first - accounted) : 0;

  const loading = data.loading && !data.data;
  const pageShots = useMemo(() => pageShotIndex(d.visits), [d.visits]);
  const topDomains = useMemo(() => rollupByDomain(d.visits), [d.visits]);
  const idleSummary = useMemo(() => idlePeriods(d.states?.intervals ?? [], range), [d.states, range]);

  const workspaceModes: Array<{ id: WorkspaceMode; label: string; icon: IconName; count?: number }> = [
    { id: "overview", label: t("employee.workspaceOverview"), icon: "sparkle" },
    {
      id: "apps",
      label: t("employee.workspaceAppsSites"),
      icon: "layers",
      count: d.activity.breakdown.length + topDomains.length || undefined,
    },
    { id: "activity", label: t("employee.workspaceActivity"), icon: "activity" },
    {
      id: "idle",
      label: t("idleReview.tab"),
      icon: "coffee",
      count: idleSummary.periods.length || undefined,
    },
    { id: "media", label: t("employee.workspaceMedia"), icon: "live" },
  ];

  return (
    <PageMotion>
      {/* =====================================================================
          NEW EMPLOYEE COMMAND COCKPIT HERO
         ===================================================================== */}
      <section className="rounded-[28px] overflow-hidden bg-[var(--surface)] border border-[var(--border)] shadow-[var(--shadow-card)]">
        {/* Top Royal Cockpit Band */}
        <div className="relative overflow-hidden bg-gradient-to-br from-[#0F172A] via-[#1E3A8A] to-[#2563EB] text-white p-5 sm:p-6">
          <div
            className="pointer-events-none absolute -top-24 -end-20 w-80 h-80 rounded-full bg-indigo-400/25 blur-3xl"
            aria-hidden
          />
          <div
            className="pointer-events-none absolute -bottom-24 start-1/4 w-72 h-72 rounded-full bg-sky-400/15 blur-3xl"
            aria-hidden
          />

          {/* Utility Row */}
          <div className="relative z-10 flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-white/15">
            <Link
              to="/employees"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/12 hover:bg-white/20 border border-white/15 text-xs sm:text-sm font-bold text-white transition-colors no-underline hover:no-underline"
            >
              <Icon name="chevronLeft" size={15} className="flip-rtl" />
              {t("employee.back")}
            </Link>

            <div className="flex flex-wrap items-center gap-2.5">
              <DayNav value={day} onChange={setDay} />
              {person?.role === "employee" && selectedId ? (
                <button
                  type="button"
                  className="inline-flex items-center gap-2 px-3 py-2 rounded-xl bg-white/12 hover:bg-white/20 border border-white/15 text-xs sm:text-sm font-bold text-white transition-colors"
                  onClick={() => setResetOpen(true)}
                >
                  <Icon name="key" size={15} />
                  {t("resetPassword.open")}
                </button>
              ) : null}
              <button
                type="button"
                className="inline-flex items-center gap-2 px-4 py-2 rounded-xl bg-white text-[#1E40AF] hover:bg-blue-50 disabled:opacity-45 disabled:cursor-not-allowed font-extrabold text-xs sm:text-sm shadow-md transition-all"
                disabled={!deviceId || !online}
                onClick={() => setLiveOpen(true)}
                title={!online ? t("employee.liveOffline") : undefined}
              >
                <span className={`w-2 h-2 rounded-full ${online ? "bg-rose-500 dot-pulse-red" : "bg-slate-400"}`} aria-hidden />
                <Icon name="live" size={16} />
                {t("employee.watchLive")}
              </button>
            </div>
          </div>

          {/* Identity + Live Status Row (strictly aligned & BiDi-isolated) */}
          <div className="relative z-10 flex flex-col lg:flex-row lg:items-center justify-between gap-4 pt-5 pb-5">
            <div className="flex items-center gap-4 min-w-0">
              <div className="p-1 rounded-full bg-white/15 border border-white/25 shrink-0">
                <Avatar name={name} size="xl" status={live?.state ?? person?.presence_state} />
              </div>
              <div className="min-w-0 flex flex-col items-start gap-1.5">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h2 className="text-xl sm:text-2xl font-extrabold text-white leading-tight">
                    <bdi>{name}</bdi>
                  </h2>
                  <PresenceBadge state={live?.state ?? person?.presence_state} />
                </div>

                {person?.email || person?.username ? (
                  <bdi dir="ltr" className="text-xs font-medium text-blue-100/85 truncate max-w-full">
                    {person.email || person.username}
                  </bdi>
                ) : null}

                {online && (live?.app || person?.current_app) ? (
                  <div className="inline-flex flex-wrap items-center gap-2 px-3 py-1.5 rounded-xl bg-slate-950/25 border border-white/15 text-xs max-w-full mt-0.5">
                    <span className="inline-flex items-center gap-1.5 text-blue-100/85 font-semibold shrink-0">
                      <Icon name="app" size={13} className="text-sky-300" />
                      <span>{t("employee.currentlyUsing")}</span>
                    </span>
                    <span className="w-px h-3.5 bg-white/20 shrink-0" aria-hidden />
                    <bdi dir="ltr" className="inline-flex items-center gap-1.5 min-w-0 max-w-[340px] sm:max-w-[420px]">
                      <strong className="font-bold text-white shrink-0">{live?.app ?? person?.current_app}</strong>
                      {live?.window_title || person?.current_window_title ? (
                        <span className="text-blue-100/80 truncate">
                          · {live?.window_title ?? person?.current_window_title}
                        </span>
                      ) : null}
                    </bdi>
                  </div>
                ) : (
                  <p className="text-xs font-medium text-blue-100/80">
                    {t("employee.lastSeen", { when: fmtRelative(live?.seen_at ?? person?.last_seen ?? null) })}
                  </p>
                )}
              </div>
            </div>

            {/* Single-Row Isolated Workstation Telemetry Strip */}
            {live?.resources ? (
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <span dir="ltr" className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/10 border border-white/15 text-xs font-bold text-white num whitespace-nowrap">
                  <Icon name="cpu" size={13} className="text-sky-300" />
                  CPU {Math.round(live.resources.cpu_pct)}%
                </span>
                <span dir="ltr" className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/10 border border-white/15 text-xs font-bold text-white num whitespace-nowrap">
                  RAM {usagePercent(live.resources.memory_used_bytes, live.resources.memory_total_bytes)}%
                </span>
                <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/10 border border-white/15 text-xs font-bold text-white num whitespace-nowrap">
                  <span>{t("employee.disk")}</span>
                  <bdi dir="ltr">{usagePercent(live.resources.disk_used_bytes, live.resources.disk_total_bytes)}%</bdi>
                </span>
                <span dir="ltr" className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white/10 border border-white/15 text-xs font-bold text-blue-100 num whitespace-nowrap">
                  ↓ {fmtBytes(live.resources.network_rx_bps)}/s · ↑ {fmtBytes(live.resources.network_tx_bps)}/s
                </span>
              </div>
            ) : null}
          </div>

          {/* 4 Uniform Full-Width Glass KPI Cards on ONE Clean Row */}
          <div className="relative z-10 grid grid-cols-2 lg:grid-cols-4 gap-3">
            <CockpitStat
              icon="clock"
              accent="bg-sky-400/20 text-sky-200"
              label={t("employee.worked")}
              value={loading ? "…" : fmtDuration(worked)}
              sub={first && last ? t("employee.span", { from: fmtClock(first), to: fmtClock(last) }) : t("employee.noActivity")}
            />
            <CockpitStat
              icon="coffee"
              accent="bg-amber-400/20 text-amber-200"
              label={t("employee.idle")}
              value={loading ? "…" : fmtDuration(totals?.idle_s ?? 0)}
              sub={totals ? t("employee.away", { time: fmtDuration(totals.suspended_s) }) : undefined}
              onClick={idleSummary.periods.length ? () => jumpToWorkspace("idle") : undefined}
            />
            <CockpitStat
              icon="keyboard"
              accent="bg-violet-400/20 text-violet-200"
              label={t("employee.keystrokes")}
              value={loading ? "…" : fmtCompact(input.keys)}
              sub={t("employee.activeMinutes", { count: input.activeMinutes })}
            />
            <CockpitStat
              icon="click"
              accent="bg-emerald-400/20 text-emerald-200"
              label={t("employee.clicks")}
              value={loading ? "…" : mouseReported ? fmtCompact(input.clicks) : "—"}
              sub={
                mouseReported
                  ? t("employee.mouseFoot", { distance: fmtDistance(input.mousePx), scrolls: fmtNumber(input.scrolls) })
                  : t("employee.mouseNotReported")
              }
            />
          </div>
        </div>

        {/* Integrated Day Timeline Dock */}
        <div className="p-4 sm:px-6 sm:py-5 bg-[var(--surface)] border-t border-[var(--border)] flex flex-col gap-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-extrabold uppercase tracking-wider text-[var(--ink-3)] flex items-center gap-2">
              <Icon name="activity" size={14} className="text-[var(--brand)]" />
              {t("employee.timelineHeader")}
            </span>
            <span className="text-xs font-medium text-[var(--ink-3)]">{t("employee.daySub")}</span>
          </div>
          {loading ? (
            <LoadingRows rows={1} />
          ) : (
            <div className="flex flex-col gap-3.5">
              <SplitBar
                caption={t("employee.dayTitle")}
                parts={[
                  { key: "active", label: t("state.active"), value: totals?.active_s ?? worked, className: "fill-active", display: fmtDuration(totals?.active_s ?? worked) },
                  { key: "idle", label: t("state.idle"), value: totals?.idle_s ?? 0, className: "fill-idle", display: fmtDuration(totals?.idle_s ?? 0) },
                  { key: "away", label: t("state.suspended"), value: totals?.suspended_s ?? 0, className: "fill-away", display: fmtDuration(totals?.suspended_s ?? 0) },
                  { key: "offline", label: t("employee.gap"), value: gapInSpan, className: "fill-offline", display: fmtDuration(gapInSpan) },
                ]}
              />
              <DayRibbon report={d.states} from={view.start} to={view.end} now={nowSec} />
            </div>
          )}
        </div>
      </section>

      <ErrorNote error={data.error} onRetry={data.reload} />

      {/* =====================================================================
          WORKSPACE MODE NAVIGATION (5 Crisp Command Views)
         ===================================================================== */}
      <div ref={workspaceRef} className="flex flex-col gap-5">
        <div
          role="tablist"
          aria-label={t("employee.sections")}
          className="flex items-center gap-2 p-2 rounded-[22px] bg-[var(--surface)] border border-[var(--border)] shadow-[var(--shadow-card)] overflow-x-auto"
        >
          {workspaceModes.map((m) => {
            const active = mode === m.id;
            return (
              <button
                key={m.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => selectMode(m.id)}
                className={`inline-flex items-center gap-2 px-4 py-2.5 rounded-2xl text-sm font-bold whitespace-nowrap transition-all ${
                  active
                    ? "bg-gradient-to-r from-[#3B5BFF] to-[#2563EB] text-white shadow-[0_8px_20px_-6px_rgba(37,99,235,0.55)]"
                    : "text-[var(--ink-2)] hover:text-[var(--ink)] hover:bg-[var(--surface-subtle)]"
                }`}
              >
                <Icon name={m.icon} size={17} />
                <span>{m.label}</span>
                {typeof m.count === "number" ? (
                  <span
                    className={`px-2 py-0.5 rounded-full text-[11px] font-extrabold num ${
                      active
                        ? "bg-white/20 text-white"
                        : "bg-[var(--surface-subtle)] text-[var(--ink-3)] border border-[var(--border)]"
                    }`}
                  >
                    {m.count}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>

        {/* ===================================================================
            MODE 1: OVERVIEW & AI (8-col AI Studio + 4-col Live Context Rail)
           =================================================================== */}
        {mode === "overview" ? (
          <motion.div
            key="mode-overview"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.22 }}
            className="grid gap-5 lg:grid-cols-12 items-start"
          >
            {/* Main Stage: Redesigned AI Intelligence Studio */}
            <div className="lg:col-span-8 min-w-0">
              <AiSummaryCard
                key={`${id}:${range.start}`}
                employeeId={id}
                from={range.start}
                to={range.end}
                today={isToday}
                pageShots={pageShots}
                onWatchAt={(ts) => {
                  setVideoAt({ ts, n: Date.now() });
                  jumpToWorkspace("media", "video");
                }}
                onOpenLog={() => jumpToWorkspace("activity")}
              />
            </div>

            {/* Live Side Rail: Quick Apps, Quick Sites, Media Shortcut */}
            <aside className="lg:col-span-4 flex flex-col gap-5 min-w-0">
              <Card
                title={t("employee.quickApps")}
                icon="app"
                iconTone="blue"
                actions={
                  <button
                    type="button"
                    className="text-xs font-bold text-[var(--brand)] hover:underline inline-flex items-center gap-1"
                    onClick={() => selectMode("apps")}
                  >
                    {t("employee.viewAll")}
                    <Icon name="chevronRight" size={14} className="flip-rtl" />
                  </button>
                }
              >
                {loading ? (
                  <LoadingRows rows={4} />
                ) : (
                  <UsageList
                    items={d.activity.breakdown.slice(0, 5).map((b) => ({
                      key: b.app_name,
                      name: b.app_name,
                      seconds: b.duration_s,
                    }))}
                    total={appSeconds}
                    format={fmtDuration}
                    limit={5}
                    compact
                    emptyTitle={t("employee.noApps")}
                  />
                )}
              </Card>

              <Card
                title={t("employee.quickSites")}
                icon="globe"
                iconTone="orange"
                actions={
                  <button
                    type="button"
                    className="text-xs font-bold text-[var(--brand)] hover:underline inline-flex items-center gap-1"
                    onClick={() => selectMode("apps")}
                  >
                    {t("employee.viewAll")}
                    <Icon name="chevronRight" size={14} className="flip-rtl" />
                  </button>
                }
              >
                {loading ? (
                  <LoadingRows rows={4} />
                ) : (
                  <UsageList
                    items={topDomains.slice(0, 5).map((dmn) => ({
                      key: dmn.domain,
                      name: dmn.domain,
                      seconds: dmn.totalS,
                      glyph: "globe" as const,
                    }))}
                    total={topDomains.reduce((s, x) => s + x.totalS, 0)}
                    format={fmtDuration}
                    limit={5}
                    compact
                    barColor="linear-gradient(90deg, #FF7A1F, #EA580C)"
                    emptyTitle={t("employee.noSites")}
                  />
                )}
              </Card>

              <div className="rounded-[22px] bg-gradient-to-br from-[#EEF2FF] via-[#E0E7FF]/70 to-[#DBEAFE]/60 dark:from-[#17223B] dark:to-[#111A2E] border border-indigo-200/80 dark:border-indigo-400/20 p-5 flex flex-col gap-3">
                <div className="flex items-center gap-3">
                  <span className="w-11 h-11 rounded-2xl bg-gradient-to-br from-[#3B5BFF] to-[#4F46E5] text-white flex items-center justify-center shadow-md shrink-0">
                    <Icon name="play" size={19} />
                  </span>
                  <div className="min-w-0">
                    <h3 className="text-sm font-extrabold text-[var(--ink)]">{t("employee.quickMedia")}</h3>
                    <p className="text-xs text-[var(--ink-3)] mt-0.5">{t("employee.quickMediaSub")}</p>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2 pt-1">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm w-full"
                    onClick={() => jumpToWorkspace("media", "video")}
                  >
                    <Icon name="live" size={14} />
                    {t("employee.tabVideo")}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm w-full"
                    onClick={() => jumpToWorkspace("media", "recap")}
                  >
                    <Icon name="play" size={14} />
                    {t("dayRecap.title")}
                  </button>
                </div>
              </div>
            </aside>
          </motion.div>
        ) : null}

        {/* ===================================================================
            MODE 2: DUAL-PANE APPS & WEBSITES WORKSPACE
           =================================================================== */}
        {mode === "apps" ? (
          <motion.div
            key="mode-apps"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.22 }}
            className="grid gap-5 lg:grid-cols-2 items-start"
          >
            <Card
              title={t("employee.tabApps", { count: d.activity.breakdown.length })}
              sub={t("employee.appsHint")}
              icon="app"
              iconTone="blue"
            >
              {loading ? (
                <LoadingRows rows={6} />
              ) : (
                <AppsPanel
                  data={d}
                  onWatch={(ts) => {
                    setSeek({ ts, n: Date.now() });
                    jumpToWorkspace("media", "video");
                  }}
                />
              )}
            </Card>

            <Card
              title={t("employee.tabSites")}
              sub={t("employee.sitesHint", { count: d.visits.length })}
              icon="globe"
              iconTone="orange"
            >
              {loading ? <LoadingRows rows={6} /> : <SitesPanel visits={d.visits} />}
            </Card>
          </motion.div>
        ) : null}

        {/* ===================================================================
            MODE 3: TELEMETRY, INPUT & ACTIVITY LOG STUDIO
           =================================================================== */}
        {mode === "activity" ? (
          <motion.div
            key="mode-activity"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.22 }}
            className="flex flex-col gap-5"
          >
            <Card title={t("employee.tabInput")} icon="keyboard" iconTone="violet">
              {loading ? (
                <LoadingRows rows={4} />
              ) : (
                <InputPanel buckets={d.buckets} dayStart={range.start} mouseReported={mouseReported} />
              )}
            </Card>

            <Card title={t("employee.tabLog")} icon="activity" iconTone="blue">
              {loading ? <LoadingRows rows={6} /> : <LogPanel data={d} />}
            </Card>
          </motion.div>
        ) : null}

        {/* ===================================================================
            MODE 4: IDLE PERIODS & EVIDENCE REVIEW
           =================================================================== */}
        {mode === "idle" ? (
          <motion.div
            key="mode-idle"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.22 }}
          >
            <Card title={t("idleReview.tab")} icon="coffee" iconTone="orange">
              {loading ? (
                <LoadingRows rows={4} />
              ) : (
                <IdlePeriodsPanel
                  employeeId={id}
                  businessId={selectedId}
                  day={range}
                  states={d.states}
                  recordings={d.recordings}
                  visits={d.rawVisits}
                />
              )}
            </Card>
          </motion.div>
        ) : null}

        {/* ===================================================================
            MODE 5: UNIFIED VIDEO, SCREENSHOTS & PORTRAIT RECAP STUDIO
           =================================================================== */}
        <div hidden={mode !== "media"}>
          <div className="surface-card p-5 sm:p-6 flex flex-col gap-5">
            <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-[var(--border)]">
              <div className="flex items-center gap-3">
                <span className="w-10 h-10 rounded-2xl bg-indigo-50 dark:bg-indigo-500/15 text-[var(--brand)] flex items-center justify-center">
                  <Icon name={mediaSub === "screenshots" ? "camera" : mediaSub === "recap" ? "play" : "live"} size={19} />
                </span>
                <div>
                  <h3 className="text-base font-extrabold text-[var(--ink)]">{t("employee.workspaceMedia")}</h3>
                  <p className="text-xs text-[var(--ink-3)]">{t("employee.quickMediaSub")}</p>
                </div>
              </div>

              <Segmented<MediaSubMode>
                value={mediaSub}
                onChange={(v) => selectMode("media", v)}
                label={t("employee.workspaceMedia")}
                options={[
                  { value: "video", label: t("employee.tabVideo") },
                  { value: "screenshots", label: t("employee.tabScreenshots") },
                  { value: "recap", label: t("dayRecap.title") },
                ]}
              />
            </div>

            {data.data ? (
              <div hidden={mediaSub !== "recap"}>
                <DayRecapPanel
                  key={selectedId}
                  active={mode === "media" && mediaSub === "recap"}
                  employeeId={id}
                  businessId={selectedId}
                  name={name}
                  day={range}
                  activity={d.activity}
                  visits={d.visits}
                  states={d.states}
                  recordings={d.recordings}
                />
              </div>
            ) : null}

            {mode === "media" && mediaSub === "video" ? (
              <div className="flex flex-col gap-6">
                <TimelapsePlayer
                  key={`${id}:${range.start}`}
                  employeeId={id}
                  from={range.start}
                  to={range.end}
                  today={isToday}
                  videoAt={videoAt && videoAt.ts >= range.start && videoAt.ts < range.end ? videoAt : null}
                />
                {d.recordings.length > 0 || seek ? (
                  <section
                    className="pt-5 border-t border-[var(--border)] flex flex-col gap-3"
                    aria-label={t("employee.sessionRecordings")}
                  >
                    <h3 className="text-base font-extrabold text-[var(--ink)]">{t("employee.sessionRecordings")}</h3>
                    <SessionPlayer recordings={d.recordings} seek={seek} samples={d.activity.samples} />
                  </section>
                ) : null}
              </div>
            ) : null}

            {mode === "media" && mediaSub === "screenshots" ? (
              <ScreenshotsPanel key={`${id}:${range.start}`} employeeId={id} from={range.start} to={range.end} today={isToday} />
            ) : null}
          </div>
        </div>
      </div>

      {resetOpen && person && selectedId ? (
        <ResetPasswordDialog
          businessId={selectedId}
          employee={{ id, name, login: person.email || person.username || "" }}
          onClose={() => setResetOpen(false)}
        />
      ) : null}

      <Dialog open={liveOpen} onClose={() => setLiveOpen(false)} title={t("employee.liveTitle", { name })} wide>
        {liveOpen && deviceId ? (
          <Suspense fallback={<div className="py-12 flex justify-center"><span className="spinner" /></div>}>
            <DeviceLiveVideo deviceId={deviceId} online={online} autoStart />
          </Suspense>
        ) : null}
      </Dialog>
    </PageMotion>
  );
}

/* ---------- hero cockpit stat tile ---------- */

function CockpitStat({
  icon,
  accent,
  label,
  value,
  sub,
  onClick,
}: {
  icon: IconName;
  accent: string;
  label: string;
  value: string;
  sub?: string;
  onClick?: () => void;
}) {
  const inner = (
    <>
      <span className="flex items-center justify-between gap-2 w-full">
        <span className="text-xs font-bold text-blue-100/90 truncate">{label}</span>
        <span className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 ${accent}`}>
          <Icon name={icon} size={14} />
        </span>
      </span>
      <strong className="text-xl sm:text-2xl font-extrabold text-white num leading-none whitespace-nowrap">{value}</strong>
      {sub ? <span className="text-[11px] font-medium text-blue-100/80 truncate leading-snug">{sub}</span> : null}
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className="w-full rounded-2xl bg-white/10 hover:bg-white/18 backdrop-blur-md border border-white/15 hover:border-white/35 px-4 py-3.5 flex flex-col justify-between gap-2 min-w-0 text-start transition-all cursor-pointer"
      >
        {inner}
      </button>
    );
  }

  return (
    <div className="rounded-2xl bg-white/10 backdrop-blur-md border border-white/15 px-4 py-3.5 flex flex-col justify-between gap-2 min-w-0 text-start">
      {inner}
    </div>
  );
}

/* ---------- apps ---------- */

function AppsPanel({ data, onWatch }: { data: DayData; onWatch: (ts: number) => void }) {
  const { t } = useTranslation("app");
  const total = data.activity.breakdown.reduce((s, b) => s + b.duration_s, 0);
  const items = data.activity.breakdown.map((b) => {
    const titles = windowTitles(data.activity.samples, b.app_name);
    return {
      key: b.app_name,
      name: b.app_name,
      seconds: b.duration_s,
      detail: titles.map((w) => ({
        key: w.title || "—",
        primary: w.title || t("employee.untitled"),
        value: fmtDuration(w.seconds),
      })),
    };
  });
  const firstRecorded = useMemo(() => {
    const seg = data.activity.samples[0];
    return seg ? firstRecordedMoment({ app: seg.app_name, ts: seg.ts, dur: 86400 }, data.recordings) : null;
  }, [data]);

  return (
    <div className="flex flex-col gap-4">
      <UsageList items={items} total={total} format={fmtDuration} limit={12} emptyTitle={t("employee.noApps")} />
      {firstRecorded ? (
        <div>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => onWatch(firstRecorded)}>
            <Icon name="play" size={15} />
            {t("employee.watchDay")}
          </button>
        </div>
      ) : null}
    </div>
  );
}

/* ---------- websites ---------- */

function SitesPanel({ visits }: { visits: BrowserVisit[] }) {
  const { t } = useTranslation("app");
  const [shot, setShot] = useState<PageRollup | null>(null);
  const domains = rollupByDomain(visits);
  const total = domains.reduce((s, x) => s + x.totalS, 0);
  const items = domains.map((dmn) => ({
    key: dmn.domain,
    name: dmn.domain,
    seconds: dmn.totalS,
    glyph: "globe" as const,
    meta: dmn.browsers.join(", "),
    detail: rollupByPage(visits, dmn.domain).map((p) => ({
      key: p.url,
      primary: p.title || p.url,
      secondary: p.url,
      href: safeHref(p.url),
      value: `${fmtClock(p.firstTs)} · ${fmtDuration(p.totalS)}`,
      action: p.shotId ? { onClick: () => setShot(p), label: t("employee.viewPageShot"), icon: "camera" as const } : undefined,
    })),
  }));
  const shotTitle = shot ? t("employee.pageShotTitle", { page: shot.title || shot.url, time: fmtClock(shot.shotTs ?? shot.firstTs) }) : "";
  const shotHref = shot ? safeHref(shot.url) : null;

  return (
    <div className="flex flex-col gap-4">
      <UsageList
        items={items}
        total={total}
        format={fmtDuration}
        limit={12}
        barColor="linear-gradient(90deg, #FF7A1F, #EA580C)"
        emptyTitle={t("employee.noSites")}
      />
      <Dialog open={shot !== null} onClose={() => setShot(null)} title={shotTitle} wide>
        {shot?.shotId ? (
          <div className="flex flex-col gap-3">
            <p className="text-xs font-mono text-[var(--ink-3)] bg-[var(--surface-subtle)] px-3 py-2 rounded-xl border border-[var(--border)] break-all ltr">
              {shot.url}
            </p>
            <ShotImage id={shot.shotId} alt={shotTitle} full />
            {shotHref ? (
              <div>
                <a className="btn btn-sm" href={shotHref} target="_blank" rel="noreferrer noopener">
                  <Icon name="external" size={14} /> {t("employee.openPage")}
                </a>
              </div>
            ) : null}
          </div>
        ) : null}
      </Dialog>
    </div>
  );
}

/* ---------- keyboard & mouse ---------- */

function InputPanel({ buckets, dayStart, mouseReported }: { buckets: KeystrokeBucket[]; dayStart: number; mouseReported: boolean }) {
  const { t } = useTranslation("app");
  const [metric, setMetric] = useState<InputMetric>("keys");
  const totals = inputTotals(buckets);
  const values = inputByHour(buckets, dayStart, metric);
  const used = values.map((v, h) => (v > 0 ? h : -1)).filter((h) => h >= 0);
  const firstH = Math.min(8, ...used);
  const lastH = Math.max(18, ...used);
  const format = (v: number) => (metric === "mouse" ? fmtDistance(v) : fmtNumber(v));
  const bars: HourBar[] = [];
  for (let h = Math.max(0, firstH); h <= Math.min(23, lastH); h++) {
    bars.push({ key: h, label: fmtClock(dayStart + h * 3600), value: values[h], tip: format(values[h]) });
  }
  const peak = values.indexOf(Math.max(...values));
  const label = t(`input.${metric}`);

  return (
    <div className="flex flex-col gap-5">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {[
          { label: t("input.keys"), value: fmtNumber(totals.keys), tone: "text-blue-600 dark:text-blue-400" },
          { label: t("input.clicks"), value: mouseReported ? fmtNumber(totals.clicks) : "—", tone: "text-orange-600 dark:text-orange-400" },
          { label: t("input.scrolls"), value: mouseReported ? fmtNumber(totals.scrolls) : "—", tone: "text-violet-600 dark:text-violet-400" },
          { label: t("input.mouse"), value: mouseReported ? fmtDistance(totals.mousePx) : "—", tone: "text-emerald-600 dark:text-emerald-400" },
        ].map((stat) => (
          <div key={stat.label} className="rounded-2xl bg-[var(--surface-subtle)] border border-[var(--border)] p-4">
            <span className="block text-xs font-bold text-[var(--ink-3)]">{stat.label}</span>
            <strong className={`block text-xl font-extrabold num mt-1 ${stat.tone}`}>{stat.value}</strong>
          </div>
        ))}
      </div>

      {!mouseReported && buckets.length > 0 ? (
        <div className="alert alert-brand">
          <Icon name="info" size={18} />
          <span>{t("input.oldAgent")}</span>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <Segmented<InputMetric>
          value={metric}
          onChange={setMetric}
          label={t("input.metric")}
          options={[
            { value: "keys", label: t("input.keys") },
            { value: "clicks", label: t("input.clicks") },
            { value: "scrolls", label: t("input.scrolls") },
            { value: "mouse", label: t("input.mouse") },
          ]}
        />
        {values[peak] > 0 ? (
          <Badge tone="blue">
            <Icon name="zap" size={13} />
            {t("input.peak", { time: fmtClock(dayStart + peak * 3600) })}
          </Badge>
        ) : null}
      </div>

      {buckets.length === 0 ? (
        <Empty icon="keyboard" title={t("input.none")}>
          {t("input.noneHint")}
        </Empty>
      ) : (
        <HourBars
          bars={bars}
          caption={t("input.perHour", { metric: label })}
          valueLabel={label}
          format={format}
          color={metric === "keys" ? "var(--chart-1)" : "var(--chart-2)"}
          height={210}
        />
      )}

      <p className="inline-flex items-center gap-2 text-xs font-medium text-[var(--ink-3)]">
        <Icon name="shield" size={15} className="text-emerald-600 dark:text-emerald-400" />
        {t("input.privacy")}
      </p>
    </div>
  );
}

/* ---------- activity log ---------- */

function LogPanel({ data }: { data: DayData }) {
  const { t } = useTranslation("app");
  const [limit, setLimit] = useState(80);
  const log = useMemo(() => activityLog(data.activity.samples, data.visits), [data]);
  const calls = useMemo(() => deriveCommunicationSessions(data.activity.samples, data.visits, data.buckets), [data]);

  if (log.length === 0) {
    return (
      <Empty icon="activity" title={t("log.none")}>
        {t("log.noneHint")}
      </Empty>
    );
  }

  return (
    <div className="grid gap-5 xl:grid-cols-12 items-start">
      <div className="xl:col-span-8">
        <ol className="flex flex-col gap-1.5 list-none p-0 m-0">
          {log.slice(0, limit).map((e) => {
            const href = e.url ? safeHref(e.url) : null;
            return (
              <li
                key={e.key}
                className="flex items-center gap-3 px-3 py-2.5 rounded-xl hover:bg-[var(--surface-subtle)] border border-transparent hover:border-[var(--border)] transition-colors text-sm"
              >
                <time className="text-xs font-bold text-[var(--ink-3)] num w-14 shrink-0">{fmtClock(e.ts)}</time>
                <span
                  className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${
                    e.kind === "app"
                      ? "bg-blue-50 text-blue-600 dark:bg-blue-500/15 dark:text-blue-300"
                      : "bg-orange-50 text-orange-600 dark:bg-orange-500/15 dark:text-orange-300"
                  }`}
                >
                  <Icon name={e.kind === "app" ? "app" : "globe"} size={15} />
                </span>
                <span className="flex flex-col min-w-0 flex-1">
                  <span className="font-bold text-[var(--ink)] truncate ltr-auto"><bdi>{e.name}</bdi></span>
                  {e.detail || e.url ? (
                    <span className="text-xs text-[var(--ink-3)] truncate ltr-auto">
                      {href ? (
                        <a href={href} target="_blank" rel="noreferrer noopener" className="text-[var(--brand)] hover:underline">
                          <bdi>{e.detail || e.url}</bdi>
                        </a>
                      ) : (
                        <bdi>{e.detail}</bdi>
                      )}
                    </span>
                  ) : null}
                </span>
                <span className="text-xs font-bold text-[var(--ink-2)] num shrink-0 whitespace-nowrap">{fmtDuration(e.duration)}</span>
              </li>
            );
          })}
        </ol>
        {log.length > limit ? (
          <button type="button" className="btn btn-sm mt-3" onClick={() => setLimit(limit + 120)}>
            {t("log.more", { count: log.length - limit })}
          </button>
        ) : null}
      </div>

      <div className="xl:col-span-4 rounded-2xl bg-[var(--surface-subtle)] border border-[var(--border)] p-4">
        <h3 className="text-sm font-extrabold text-[var(--ink)] flex items-center gap-2">
          <Icon name="phone" size={16} className="text-emerald-600 dark:text-emerald-400" />
          {t("log.callsTitle")}
        </h3>
        <p className="text-xs text-[var(--ink-3)] mt-1 mb-4">{t("log.callsSub")}</p>
        {calls.length === 0 ? (
          <p className="text-sm text-[var(--ink-3)]">{t("log.noCalls")}</p>
        ) : (
          <ul className="flex flex-col gap-2.5 list-none p-0 m-0">
            {calls.slice(0, 12).map((c) => (
              <li
                key={`${c.ts}-${c.platform}`}
                className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-xl bg-[var(--surface)] border border-[var(--border)] text-xs"
              >
                <div className="flex items-center gap-2">
                  <Badge tone={c.evidence === "possible_call" ? "orange" : c.evidence === "interacting" ? "emerald" : "slate"}>
                    <Icon name={c.evidence === "possible_call" ? "phone" : "activity"} size={12} />
                    {t(`log.evidence.${c.evidence}`)}
                  </Badge>
                  <span className="font-bold text-[var(--ink)]"><bdi>{c.platform}</bdi></span>
                </div>
                <span className="text-[var(--ink-3)] font-semibold num">
                  {fmtClock(c.ts)} · {fmtDuration(c.duration_s)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
