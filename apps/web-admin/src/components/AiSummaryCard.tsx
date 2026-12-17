import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { motion } from "framer-motion";
import { reportAiSummary } from "../api/endpoints";
import type { AiBehavior, AiBehaviorMetricKey, AiDayReport, AiEvidence, AiHour, AiTask } from "../api/types";
import {
  aiTextDir,
  CLOCK_TOLERANCE_MIN,
  clockToUnix,
  compareMetric,
  minutesToClock,
  referenceNumber,
  shotForUrl,
  type Comparison,
  type Polarity,
} from "../lib/aiReport";
import { safeHref } from "../lib/dayModel";
import { fmtClock, fmtDuration } from "../lib/format";
import { useAsync } from "../lib/useAsync";
import { Icon, type IconName } from "../ui/Icon";
import { Badge, Dialog } from "../ui/kit";
import { ShotImage } from "./ScreenshotsPanel";

const ASSET_BASE = import.meta.env.BASE_URL;

type AiView = "overview" | "tasks" | "behavior" | "hourly";

const RELATION_TONE = {
  core: "blue",
  supporting: "violet",
  non_work: "orange",
  unclear: "slate",
} as const;

const MATCH_STYLE: Record<string, { chip: string; icon: IconName }> = {
  matches: {
    chip: "bg-emerald-400/20 text-emerald-100 border-emerald-300/35",
    icon: "checkCircle",
  },
  partly: {
    chip: "bg-amber-400/20 text-amber-100 border-amber-300/35",
    icon: "info",
  },
  does_not_match: {
    chip: "bg-rose-400/20 text-rose-100 border-rose-300/35",
    icon: "alert",
  },
  not_enough_data: {
    chip: "bg-white/15 text-blue-100 border-white/25",
    icon: "info",
  },
};

function HeroScoreGauge({ score }: { score: number }) {
  const clamped = Math.max(0, Math.min(100, Math.round(score)));
  const r = 34;
  const circ = 2 * Math.PI * r;
  const offset = circ - (clamped / 100) * circ;
  const stroke = clamped >= 75 ? "#34D399" : clamped >= 50 ? "#FBBF24" : "#FB7185";

  return (
    <div className="relative w-[88px] h-[88px] flex items-center justify-center shrink-0">
      <svg width={88} height={88} viewBox="0 0 88 88" className="-rotate-90 drop-shadow-[0_4px_12px_rgba(0,0,0,0.22)]">
        <circle cx={44} cy={44} r={r} fill="rgba(15,23,42,0.28)" stroke="rgba(255,255,255,0.18)" strokeWidth={7} />
        <motion.circle
          cx={44}
          cy={44}
          r={r}
          fill="none"
          stroke={stroke}
          strokeWidth={7}
          strokeLinecap="round"
          strokeDasharray={circ}
          initial={{ strokeDashoffset: circ }}
          animate={{ strokeDashoffset: offset }}
          transition={{ duration: 0.9, ease: [0.16, 1, 0.3, 1] }}
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center leading-none">
        <span className="text-2xl font-extrabold text-white num">{clamped}</span>
        <span dir="ltr" className="text-[10px] font-bold text-blue-100/85 num mt-0.5">/100</span>
      </div>
    </div>
  );
}

/**
 * Brand-new AI Intelligence Studio.
 * Replaces the legacy collapsed accordion with an immediately scannable
 * executive AI command surface + 4-mode interactive workbench:
 *   1. Executive Brief (narrative, strengths/watchpoints, AI tools, top tasks)
 *   2. Tasks & Evidence (master-detail split inspector with screenshots & video jump)
 *   3. Work Rhythm (behavior benchmarks vs role peers & 14-day personal baseline)
 *   4. Hourly Pulse (interactive hour-by-hour activity & top app/site explorer)
 */
export function AiSummaryCard({
  employeeId,
  from,
  to,
  today,
  pageShots,
  onWatchAt,
  onOpenLog,
}: {
  employeeId: string;
  from: number;
  to: number;
  today: boolean;
  pageShots?: ReadonlyMap<string, string>;
  onWatchAt?: (ts: number) => void;
  onOpenLog?: () => void;
}) {
  const { t, i18n } = useTranslation("app");
  const lang = i18n.resolvedLanguage === "en" ? "en" : "ar";
  const uid = useId();
  const [view, setView] = useState<AiView>("overview");
  const [selectedTaskIdx, setSelectedTaskIdx] = useState(0);
  const [shot, setShot] = useState<{ id: string; title: string; url: string } | null>(null);

  const res = useAsync(
    () => reportAiSummary(employeeId, from, to, lang).catch(() => null),
    [employeeId, from, to, lang],
    today ? 300_000 : undefined,
  );

  const item = res.data?.summaries?.[0] ?? null;
  const report: AiDayReport | null = item?.report ?? null;
  const analysis = report?.analysis;
  const work = report?.work;
  const behavior = report?.behavior ?? null;
  const hourly = report?.hourly ?? [];
  const tasks = work?.tasks ?? [];
  const score = report?.metrics?.score;
  const verdict = report?.metrics?.verdict;
  const dir = aiTextDir(item?.language);

  useEffect(() => {
    setView("overview");
    setSelectedTaskIdx(0);
  }, [employeeId, from, to]);

  useEffect(() => {
    if (selectedTaskIdx >= tasks.length && tasks.length > 0) {
      setSelectedTaskIdx(0);
    }
  }, [selectedTaskIdx, tasks.length]);

  const workbenchTabs = useMemo(() => {
    const list: Array<{ id: AiView; label: string; icon: IconName; count?: number }> = [
      { id: "overview", label: t("ai.tabOverview"), icon: "sparkle" },
    ];
    if (tasks.length > 0) {
      list.push({ id: "tasks", label: t("ai.tabTasks"), icon: "tasks", count: tasks.length });
    }
    if (behavior) {
      list.push({ id: "behavior", label: t("ai.tabBehavior"), icon: "activity" });
    }
    if (hourly.length > 0) {
      list.push({ id: "hourly", label: t("ai.tabHourly"), icon: "barChart" });
    }
    return list;
  }, [t, tasks.length, behavior, hourly.length]);

  const matchMeta = work?.match ? MATCH_STYLE[work.match] ?? MATCH_STYLE.not_enough_data : null;
  const totalTaskMinutes = Math.max(1, tasks.reduce((s, x) => s + (x.minutes || 0), 0));

  return (
    <section
      aria-label={t("ai.title")}
      className="rounded-[26px] bg-[var(--surface)] border border-[var(--border)] shadow-[var(--shadow-card)] overflow-hidden flex flex-col"
    >
      {/* Luminous AI Studio Header */}
      <div className="relative overflow-hidden bg-gradient-to-br from-[#1E1B4B] via-[#27348B] to-[#2563EB] text-white p-5 sm:p-6">
        {/* Ambient AI light orbs */}
        <div
          className="pointer-events-none absolute -top-20 -end-16 w-72 h-72 rounded-full bg-violet-400/25 blur-3xl"
          aria-hidden
        />
        <div
          className="pointer-events-none absolute -bottom-24 start-1/3 w-64 h-64 rounded-full bg-sky-400/20 blur-3xl"
          aria-hidden
        />

        <div className="relative z-10 flex flex-col sm:flex-row sm:items-center justify-between gap-5">
          <div className="flex items-start gap-4 min-w-0 flex-1">
            {/* Circular 3D AI Glass Orb */}
            <div className="w-14 h-14 rounded-full overflow-hidden ring-2 ring-indigo-300/60 shadow-[0_0_28px_rgba(129,140,248,0.65)] bg-indigo-950 shrink-0">
              <img
                src={`${ASSET_BASE}assets/ai-orb.jpg`}
                alt=""
                aria-hidden
                className="w-full h-full object-cover scale-[1.82]"
              />
            </div>

            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-indigo-500/40 border border-indigo-200/35 text-[11px] font-bold tracking-wide text-white">
                  <Icon name="sparkle" size={12} className="text-indigo-100" />
                  <span>{t("ai.studioBadge")}</span>
                </span>
                {item ? (
                  <span className="text-xs font-medium text-blue-100/85">
                    {item.final
                      ? t("ai.final")
                      : t("ai.updated", { time: fmtClock(Math.floor(Date.parse(item.built_at) / 1000)) })}
                  </span>
                ) : null}
              </div>

              <h2 className="text-xl sm:text-2xl font-extrabold text-white mt-1.5 leading-tight">
                {t("ai.title")}
              </h2>

              {report ? (
                <div className="flex flex-wrap items-center gap-2 mt-3">
                  {work?.match && matchMeta ? (
                    <span className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold border ${matchMeta.chip}`}>
                      <Icon name={matchMeta.icon} size={13} />
                      {t(`ai.match.${work.match}`)}
                    </span>
                  ) : null}
                  {behavior?.pattern ? (
                    <span
                      className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-indigo-400/20 text-indigo-100 border border-indigo-300/35"
                      title={t("ai.pattern.label")}
                    >
                      <Icon name="activity" size={13} />
                      <span className="sr-only">{t("ai.pattern.label")}: </span>
                      {t(`ai.pattern.${behavior.pattern}`, { defaultValue: t("ai.pattern.mixed") })}
                    </span>
                  ) : null}
                  {verdict ? (
                    <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold bg-white/12 text-white border border-white/20">
                      {t(`ai.verdict.${verdict}`, { defaultValue: verdict })}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>

          {typeof score === "number" ? (
            <div className="flex sm:flex-col items-center gap-3 sm:gap-1 self-start sm:self-center bg-slate-950/30 border border-white/15 rounded-2xl px-4 py-2.5 shrink-0">
              <HeroScoreGauge score={score} />
              <span className="text-[11px] font-bold text-blue-50 tracking-wide whitespace-nowrap">
                {t("ai.score", { score })}
              </span>
            </div>
          ) : null}
        </div>
      </div>

      {/* Studio Body */}
      <div className="p-5 sm:p-6 flex flex-col gap-5">
        {res.loading && !res.data ? (
          <div className="flex items-center gap-3 py-6 justify-center text-sm font-semibold text-[var(--ink-3)]">
            <span className="spinner" />
            <span>{t("ai.loading")}</span>
          </div>
        ) : !report || !analysis ? (
          <div className="flex items-center gap-3.5 p-5 rounded-2xl bg-[var(--surface-subtle)] border border-dashed border-[var(--border-strong)] text-sm font-medium text-[var(--ink-2)]">
            <span className="w-10 h-10 rounded-xl bg-indigo-50 dark:bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 flex items-center justify-center shrink-0">
              <Icon name="sparkle" size={20} />
            </span>
            <p className="leading-relaxed">{today ? t("ai.pendingToday") : t("ai.none")}</p>
          </div>
        ) : (
          <>
            {/* Interactive AI Workbench Navigation */}
            {workbenchTabs.length > 1 ? (
              <div
                className="flex flex-wrap items-center gap-1 p-1.5 rounded-2xl bg-[var(--surface-subtle)] border border-[var(--border)]"
                role="tablist"
                aria-label={t("ai.analysis")}
              >
                {workbenchTabs.map((itemTab) => {
                  const active = view === itemTab.id;
                  return (
                    <button
                      key={itemTab.id}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      aria-controls={`${uid}-panel-${itemTab.id}`}
                      onClick={() => setView(itemTab.id)}
                      className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold whitespace-nowrap transition-all ${
                        active
                          ? "bg-gradient-to-r from-[#4F46E5] to-[#2563EB] text-white shadow-[0_6px_16px_-4px_rgba(79,70,229,0.5)]"
                          : "text-[var(--ink-2)] hover:text-[var(--ink)] hover:bg-[var(--surface-hover)]"
                      }`}
                    >
                      <Icon name={itemTab.icon} size={14} />
                      <span>{itemTab.label}</span>
                      {typeof itemTab.count === "number" ? (
                        <span
                          className={`px-1.5 py-0.5 rounded-full text-[10.5px] font-extrabold num ${
                            active
                              ? "bg-white/20 text-white"
                              : "bg-[var(--surface)] text-[var(--ink-3)] border border-[var(--border)]"
                          }`}
                        >
                          {itemTab.count}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : null}

            {/* VIEW 1: EXECUTIVE BRIEF */}
            {view === "overview" ? (
              <motion.div
                key="ai-overview"
                id={`${uid}-panel-overview`}
                role="region"
                aria-label={t("ai.tabOverview")}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.22 }}
                className="flex flex-col gap-5"
              >
                {/* Immediate Executive Narrative */}
                <div className="rounded-2xl bg-gradient-to-br from-indigo-50/80 via-blue-50/50 to-transparent dark:from-indigo-500/12 dark:via-blue-500/8 dark:to-transparent border border-indigo-200/70 dark:border-indigo-400/20 p-4 sm:p-5 flex flex-col gap-2.5">
                  <p className="text-[15px] sm:text-base font-semibold text-[var(--ink)] leading-relaxed" dir={dir}>
                    {analysis.summary}
                  </p>
                  {work?.match_reason || analysis.role_fit ? (
                    <p
                      className="text-xs sm:text-sm font-medium text-[var(--ink-2)] leading-relaxed pt-2 border-t border-indigo-200/50 dark:border-indigo-400/15"
                      dir={dir}
                    >
                      {work?.match_reason || analysis.role_fit}
                    </p>
                  ) : null}
                </div>

                {/* Insights / Highlights & Concerns */}
                {behavior?.insights && behavior.insights.length > 0 ? (
                  <InsightCards insights={behavior.insights} dir={dir} />
                ) : analysis.highlights.length > 0 || analysis.concerns.length > 0 ? (
                  <div className="grid gap-3.5 md:grid-cols-2">
                    {analysis.highlights.length > 0 ? (
                      <div className="rounded-2xl bg-emerald-50/70 dark:bg-emerald-500/10 border border-emerald-200/80 dark:border-emerald-500/25 p-4">
                        <h3 className="text-sm font-extrabold text-emerald-800 dark:text-emerald-300 flex items-center gap-2 mb-2.5">
                          <Icon name="checkCircle" size={16} />
                          {t("ai.highlights")}
                        </h3>
                        <ul className="flex flex-col gap-1.5 list-disc ps-5 text-sm text-[var(--ink-2)]" dir={dir}>
                          {analysis.highlights.map((h, i) => (
                            <li key={i}>{h}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    {analysis.concerns.length > 0 ? (
                      <div className="rounded-2xl bg-amber-50/70 dark:bg-amber-500/10 border border-amber-200/80 dark:border-amber-500/25 p-4">
                        <h3 className="text-sm font-extrabold text-amber-800 dark:text-amber-300 flex items-center gap-2 mb-2.5">
                          <Icon name="alert" size={16} />
                          {t("ai.concerns")}
                        </h3>
                        <ul className="flex flex-col gap-1.5 list-disc ps-5 text-sm text-[var(--ink-2)]" dir={dir}>
                          {analysis.concerns.map((c, i) => (
                            <li key={i}>{c}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {/* Role Expectations & AI Tools Used */}
                {(work?.ai_assistant_use && work.ai_assistant_use.length > 0) || work?.expected_work ? (
                  <div className="grid gap-3.5 md:grid-cols-2">
                    {work.ai_assistant_use && work.ai_assistant_use.length > 0 ? (
                      <div className="rounded-2xl bg-violet-50/60 dark:bg-violet-500/10 border border-violet-200/80 dark:border-violet-500/25 p-4">
                        <h3 className="text-sm font-extrabold text-violet-900 dark:text-violet-300 flex items-center gap-2 mb-3">
                          <Icon name="sparkle" size={15} />
                          {t("ai.aiTools")}
                        </h3>
                        <ul className="flex flex-col gap-2 list-none p-0 m-0">
                          {work.ai_assistant_use.map((u, i) => (
                            <li
                              key={i}
                              className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[var(--surface)] border border-[var(--border)] text-xs sm:text-sm"
                            >
                              <strong className="font-bold text-[var(--ink)] ltr-auto">{u.tool}</strong>
                              {u.topics?.length ? (
                                <span className="w-full text-xs text-[var(--ink-3)]" dir={dir}>
                                  {u.topics.join(" · ")}
                                </span>
                              ) : null}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    {work.expected_work ? (
                      <div className="rounded-2xl bg-[var(--surface-subtle)] border border-[var(--border)] p-4">
                        <h3 className="text-sm font-extrabold text-[var(--ink)] flex items-center gap-2 mb-2">
                          <Icon name="building" size={15} className="text-[var(--brand)]" />
                          {t("ai.expected")}
                        </h3>
                        <p className="text-xs sm:text-sm text-[var(--ink-2)] leading-relaxed" dir={dir}>
                          {work.expected_work}
                        </p>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {/* Quick Top Tasks Preview with One-Click Drill-in */}
                {tasks.length > 0 ? (
                  <div className="rounded-2xl bg-[var(--surface-subtle)] border border-[var(--border)] p-4 flex flex-col gap-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-sm font-extrabold text-[var(--ink)] flex items-center gap-2">
                        <Icon name="tasks" size={15} className="text-[var(--brand)]" />
                        {t("ai.tasks")}
                      </h3>
                      <button
                        type="button"
                        className="text-xs font-bold text-[var(--brand)] hover:underline inline-flex items-center gap-1"
                        onClick={() => setView("tasks")}
                      >
                        {t("ai.exploreTasks", { count: tasks.length })}
                        <Icon name="chevronRight" size={14} className="flip-rtl" />
                      </button>
                    </div>
                    <div className="grid gap-2.5 sm:grid-cols-3">
                      {tasks.slice(0, 3).map((task, idx) => {
                        const pct = Math.max(6, Math.round(((task.minutes || 0) / totalTaskMinutes) * 100));
                        const tone = RELATION_TONE[task.relation ?? "unclear"] ?? "slate";
                        return (
                          <button
                            key={idx}
                            type="button"
                            dir={dir}
                            onClick={() => {
                              setSelectedTaskIdx(idx);
                              setView("tasks");
                            }}
                            className="text-start p-3 rounded-xl bg-[var(--surface)] border border-[var(--border)] hover:border-[var(--brand)] hover:shadow-sm transition-all flex flex-col gap-2"
                          >
                            <div className="flex items-center justify-between gap-2">
                              {task.relation ? <Badge tone={tone}>{t(`ai.relation.${task.relation}`)}</Badge> : <span />}
                              <span className="text-xs font-extrabold text-[var(--ink)] num">
                                {fmtDuration(task.minutes * 60)}
                              </span>
                            </div>
                            <span className="text-xs sm:text-sm font-bold text-[var(--ink)] line-clamp-2 leading-snug">
                              {task.title}
                            </span>
                            <div className="h-1.5 w-full rounded-full bg-[var(--surface-subtle)] overflow-hidden mt-auto">
                              <span
                                className="block h-full rounded-full bg-gradient-to-r from-[#4F46E5] to-[#2563EB]"
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </motion.div>
            ) : null}

            {/* VIEW 2: MASTER-DETAIL TASKS & EVIDENCE INSPECTOR */}
            {view === "tasks" && tasks.length > 0 ? (
              <motion.div
                key="ai-tasks"
                id={`${uid}-panel-tasks`}
                role="region"
                aria-label={t("ai.tasks")}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.22 }}
                className="flex flex-col gap-3"
              >
                <p className="text-xs sm:text-sm font-medium text-[var(--ink-3)]">{t("ai.selectTaskHint")}</p>
                <div className="grid gap-4 lg:grid-cols-12 items-start">
                  {/* Left: Selectable Task List */}
                  <ul className="lg:col-span-5 flex flex-col gap-2 list-none p-0 m-0">
                    {tasks.map((task, idx) => {
                      const active = idx === selectedTaskIdx;
                      const tone = RELATION_TONE[task.relation ?? "unclear"] ?? "slate";
                      const evCount = task.evidence?.length ?? 0;
                      const pct = Math.max(4, Math.round(((task.minutes || 0) / totalTaskMinutes) * 100));
                      return (
                        <li key={idx}>
                          <button
                            type="button"
                            aria-pressed={active}
                            dir={dir}
                            onClick={() => setSelectedTaskIdx(idx)}
                            className={`w-full text-start p-3.5 rounded-2xl border transition-all flex flex-col gap-2 ${
                              active
                                ? "bg-indigo-50/90 dark:bg-indigo-500/15 border-indigo-400 dark:border-indigo-400/50 shadow-sm"
                                : "bg-[var(--surface-subtle)] border-[var(--border)] hover:border-[var(--border-strong)]"
                            }`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <span className="font-bold text-sm text-[var(--ink)] leading-snug">{task.title}</span>
                              <span className="text-xs font-extrabold text-[var(--brand)] num shrink-0">
                                {fmtDuration(task.minutes * 60)}
                              </span>
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                              {task.relation ? <Badge tone={tone}>{t(`ai.relation.${task.relation}`)}</Badge> : null}
                              {task.first ? (
                                <span className="font-semibold text-[var(--ink-3)] num ltr">
                                  {task.first}
                                  {task.last && task.last !== task.first ? `–${task.last}` : ""}
                                </span>
                              ) : null}
                              {evCount > 0 ? (
                                <span className="ms-auto text-[var(--ink-3)] font-semibold">
                                  {t("ai.evidenceCount", { count: evCount })}
                                </span>
                              ) : null}
                            </div>

                            <div className="h-1.5 w-full rounded-full bg-[var(--surface)] overflow-hidden">
                              <span
                                className={`block h-full rounded-full ${
                                  active
                                    ? "bg-gradient-to-r from-[#4F46E5] to-[#2563EB]"
                                    : "bg-slate-300 dark:bg-slate-600"
                                }`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          </button>
                        </li>
                      );
                    })}
                  </ul>

                  {/* Right: Live Evidence Inspector */}
                  {tasks[selectedTaskIdx] ? (
                    <div
                      role="region"
                      aria-label={tasks[selectedTaskIdx].title}
                      className="lg:col-span-7 rounded-2xl bg-[var(--surface-subtle)] border border-[var(--border)] p-4 sm:p-5 flex flex-col gap-4"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-[var(--border)]">
                        <div className="min-w-0 flex-1" dir={dir}>
                          <h3 className="text-base font-extrabold text-[var(--ink)] leading-snug">
                            {tasks[selectedTaskIdx].title}
                          </h3>
                          {tasks[selectedTaskIdx].detail ? (
                            <p className="text-xs sm:text-sm text-[var(--ink-2)] mt-1 leading-relaxed">
                              {tasks[selectedTaskIdx].detail}
                            </p>
                          ) : null}
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <Badge tone="blue" className="num">
                            <Icon name="clock" size={12} />
                            {fmtDuration(tasks[selectedTaskIdx].minutes * 60)}
                          </Badge>
                        </div>
                      </div>

                      <EvidenceList
                        task={tasks[selectedTaskIdx]}
                        dayStart={from}
                        pageShots={pageShots}
                        onShot={setShot}
                        onWatchAt={onWatchAt}
                        onOpenLog={onOpenLog}
                      />
                    </div>
                  ) : null}
                </div>
              </motion.div>
            ) : null}

            {/* VIEW 3: WORK RHYTHM & BENCHMARKS */}
            {view === "behavior" && behavior ? (
              <motion.div
                key="ai-behavior"
                id={`${uid}-panel-behavior`}
                role="region"
                aria-label={t("ai.behavior.title")}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.22 }}
              >
                <BehaviorTiles behavior={behavior} />
              </motion.div>
            ) : null}

            {/* VIEW 4: HOURLY PULSE */}
            {view === "hourly" && hourly.length > 0 ? (
              <motion.div
                key="ai-hourly"
                id={`${uid}-panel-hourly`}
                role="region"
                aria-label={t("ai.hourly.title")}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.22 }}
              >
                <InteractiveHourPulse hours={hourly} />
              </motion.div>
            ) : null}
          </>
        )}
      </div>

      <Dialog open={shot !== null} onClose={() => setShot(null)} title={shot?.title ?? ""} wide>
        {shot ? (
          <div className="flex flex-col gap-3">
            <p className="text-xs font-mono text-[var(--ink-3)] bg-[var(--surface-subtle)] px-3 py-2 rounded-xl border border-[var(--border)] break-all ltr">
              {shot.url}
            </p>
            <ShotImage id={shot.id} alt={shot.title} full />
            {safeHref(shot.url) ? (
              <div>
                <a className="btn btn-sm" href={safeHref(shot.url)!} target="_blank" rel="noreferrer noopener">
                  <Icon name="external" size={14} /> {t("employee.openPage")}
                </a>
              </div>
            ) : null}
          </div>
        ) : null}
      </Dialog>
    </section>
  );
}

/* ---------- insight cards ---------- */

type InsightItem = AiBehavior["insights"][number];

const INSIGHT_STYLE: Record<InsightItem["kind"], { card: string; icon: IconName; iconColor: string; pill: string }> = {
  strength: {
    card: "bg-emerald-50/75 dark:bg-emerald-500/10 border-emerald-200/80 dark:border-emerald-500/25",
    icon: "checkCircle",
    iconColor: "text-emerald-600 dark:text-emerald-400",
    pill: "bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-300",
  },
  watch: {
    card: "bg-amber-50/75 dark:bg-amber-500/10 border-amber-200/80 dark:border-amber-500/25",
    icon: "alert",
    iconColor: "text-amber-600 dark:text-amber-400",
    pill: "bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-300",
  },
  neutral: {
    card: "bg-[var(--surface-subtle)] border-[var(--border)]",
    icon: "info",
    iconColor: "text-blue-600 dark:text-blue-400",
    pill: "bg-blue-100 text-blue-800 dark:bg-blue-500/20 dark:text-blue-300",
  },
};

function InsightCards({ insights, dir }: { insights: InsightItem[]; dir: "rtl" | "ltr" }) {
  const { t } = useTranslation("app");
  return (
    <div className="flex flex-col gap-2.5">
      <h3 className="text-sm font-extrabold text-[var(--ink)] flex items-center gap-2">
        <Icon name="zap" size={15} className="text-indigo-600 dark:text-indigo-400" />
        {t("ai.insights")}
      </h3>
      <ul className="grid gap-3 md:grid-cols-2 list-none p-0 m-0">
        {insights.map((ins, i) => {
          const st = INSIGHT_STYLE[ins.kind] ?? INSIGHT_STYLE.neutral;
          return (
            <li key={i} className={`rounded-2xl border p-4 flex flex-col gap-1.5 ${st.card}`} dir={dir}>
              <div className="flex items-center justify-between gap-2">
                <span className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold ${st.pill}`}>
                  <Icon name={st.icon} size={12} className={st.iconColor} />
                  {t(`ai.insightKind.${ins.kind}`)}
                </span>
              </div>
              <strong className="text-sm font-extrabold text-[var(--ink)] mt-0.5">{ins.title}</strong>
              {ins.detail ? <p className="text-xs sm:text-sm text-[var(--ink-2)] leading-relaxed">{ins.detail}</p> : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/* ---------- behavior benchmarks ---------- */

type Line = {
  key: AiBehaviorMetricKey;
  label: string;
  polarity: Polarity;
  format: (v: number) => string;
  clock?: boolean;
};

const TILE_ICON_COLOR: Record<string, string> = {
  focus: "bg-blue-100 text-blue-700 dark:bg-blue-500/20 dark:text-blue-300",
  switching: "bg-violet-100 text-violet-700 dark:bg-violet-500/20 dark:text-violet-300",
  mix: "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300",
  idle: "bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300",
  hours: "bg-indigo-100 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300",
};

function BehaviorTiles({ behavior }: { behavior: AiBehavior }) {
  const { t } = useTranslation("app");
  const m = behavior.metrics;
  const minutes = (v: number) => fmtDuration(v * 60);
  const pct = (v: number) => `${Math.round(v)}%`;
  const perHour = (v: number) => t("ai.behavior.perHour", { value: Math.round(v * 10) / 10 });
  const clock = (v: number) => minutesToClock(v);

  const tiles: Array<{ key: string; icon: IconName; title: string; lines: Line[]; extra?: ReactNode }> = [
    {
      key: "focus",
      icon: "target",
      title: t("ai.behavior.focus"),
      lines: [
        { key: "longest_focus_min", label: t("ai.behavior.longestFocus"), polarity: "higher_better", format: minutes },
        { key: "deep_work_min", label: t("ai.behavior.deepWork"), polarity: "higher_better", format: minutes },
      ],
    },
    {
      key: "switching",
      icon: "layers",
      title: t("ai.behavior.switching"),
      lines: [
        { key: "interruptions_per_hour", label: t("ai.behavior.interruptionsPerHour"), polarity: "lower_better", format: perHour },
        { key: "switches_per_hour", label: t("ai.behavior.switchesPerHour"), polarity: "neutral", format: perHour },
      ],
    },
    {
      key: "mix",
      icon: "users",
      title: t("ai.behavior.mix"),
      lines: [
        { key: "communication_pct", label: t("ai.behavior.communication"), polarity: "neutral", format: pct },
        { key: "production_pct", label: t("ai.behavior.production"), polarity: "higher_better", format: pct },
        { key: "non_work_pct", label: t("ai.behavior.nonWork"), polarity: "lower_better", format: pct },
      ],
      extra: <MixBar communication={m.communication_pct} production={m.production_pct} nonWork={m.non_work_pct} />,
    },
    {
      key: "idle",
      icon: "coffee",
      title: t("ai.behavior.idle"),
      lines: [
        { key: "idle_pct", label: t("ai.behavior.idleShare"), polarity: "lower_better", format: pct },
        { key: "longest_idle_min", label: t("ai.behavior.longestIdle"), polarity: "lower_better", format: minutes },
      ],
    },
    {
      key: "hours",
      icon: "clock",
      title: t("ai.behavior.hours"),
      lines: [
        { key: "start", label: t("ai.behavior.start"), polarity: "neutral", format: clock, clock: true },
        { key: "end", label: t("ai.behavior.end"), polarity: "neutral", format: clock, clock: true },
      ],
    },
  ];

  const hasReference = Boolean(behavior.role_norm || behavior.baseline);

  return (
    <div className="flex flex-col gap-3.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-extrabold text-[var(--ink)] flex items-center gap-2">
          <Icon name="barChart" size={16} className="text-[var(--brand)]" />
          {t("ai.behavior.title")}
        </h3>
        {hasReference ? <p className="text-xs font-medium text-[var(--ink-3)]">{t("ai.behavior.legend")}</p> : null}
      </div>

      <div className="grid gap-3.5 sm:grid-cols-2">
        {tiles.map((tile) => {
          const lines = tile.lines.filter((l) => referenceNumber(m[l.key], l.clock) !== null);
          if (lines.length === 0) return null;
          return (
            <div
              key={tile.key}
              className="rounded-2xl bg-[var(--surface-subtle)] border border-[var(--border)] p-4 flex flex-col gap-3"
            >
              <h4 className="text-sm font-bold text-[var(--ink)] flex items-center gap-2.5">
                <span className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${TILE_ICON_COLOR[tile.key]}`}>
                  <Icon name={tile.icon} size={16} />
                </span>
                <span>{tile.title}</span>
              </h4>
              <div className="flex flex-col gap-2.5">
                {lines.map((line, i) => (
                  <MetricLine key={line.key} line={line} behavior={behavior} lead={i === 0} />
                ))}
              </div>
              {tile.extra}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function MetricLine({ line, behavior, lead }: { line: Line; behavior: AiBehavior; lead: boolean }) {
  const { t } = useTranslation("app");
  const value = referenceNumber(behavior.metrics[line.key], line.clock)!;
  const role = behavior.role_norm;
  const usual = behavior.baseline;
  const abs = line.clock ? CLOCK_TOLERANCE_MIN : undefined;
  const vsRole = role ? compareMetric(value, referenceNumber(role[line.key], line.clock), line.polarity, 0.1, abs) : null;
  const vsUsual = usual ? compareMetric(value, referenceNumber(usual[line.key], line.clock), line.polarity, 0.1, abs) : null;
  const roleBasis =
    role && (role.skill || role.peers != null)
      ? ` (${t("ai.cmp.roleBasis", { skill: role.skill || "—", count: role.peers ?? 0 })})`
      : "";
  const usualBasis = usual?.days != null ? ` (${t("ai.cmp.usualBasis", { count: usual.days })})` : "";

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs font-semibold text-[var(--ink-3)]">{line.label}</span>
        <strong className={`${lead ? "text-base" : "text-sm"} font-extrabold text-[var(--ink)] num${line.clock ? " ltr" : ""}`}>
          {line.format(value)}
        </strong>
      </div>
      {vsRole || vsUsual ? (
        <span className="flex flex-wrap gap-1.5">
          {vsRole ? (
            <CompareChip
              cmp={vsRole}
              clock={line.clock}
              against="role"
              tip={t("ai.cmp.roleTip", { value: line.format(vsRole.reference) }) + roleBasis}
            />
          ) : null}
          {vsUsual ? (
            <CompareChip
              cmp={vsUsual}
              clock={line.clock}
              against="usual"
              tip={t("ai.cmp.usualTip", { value: line.format(vsUsual.reference) }) + usualBasis}
            />
          ) : null}
        </span>
      ) : null}
    </div>
  );
}

const ARROW = { higher: "↑", lower: "↓", similar: "≈" } as const;
const TONE_CLASS = {
  good: "badge-ok bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/25",
  bad: "badge-warn bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-500/25",
  neutral: "bg-[var(--surface)] text-[var(--ink-3)] border-[var(--border)]",
} as const;

function CompareChip({
  cmp,
  clock,
  against,
  tip,
}: {
  cmp: Comparison;
  clock?: boolean;
  against: "role" | "usual";
  tip: string;
}) {
  const { t } = useTranslation("app");
  const word = clock && cmp.direction !== "similar" ? (cmp.direction === "higher" ? "later" : "earlier") : cmp.direction;
  return (
    <span
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold border ${TONE_CLASS[cmp.tone]}`}
      title={tip}
      data-direction={cmp.direction}
      data-tone={cmp.tone}
    >
      <span aria-hidden>{ARROW[cmp.direction]}</span>
      {t(`ai.cmp.${against}.${word}`)}
      <span className="sr-only">. {tip}</span>
    </span>
  );
}

function MixBar({ communication, production, nonWork }: { communication: number; production: number; nonWork: number }) {
  const parts = [
    { key: "production", value: production || 0, color: "bg-[#2563EB]" },
    { key: "communication", value: communication || 0, color: "bg-[#8B5CF6]" },
    { key: "nonwork", value: nonWork || 0, color: "bg-[#F59E0B]" },
  ];
  const total = Math.max(100, parts.reduce((s, p) => s + p.value, 0));
  return (
    <span className="flex h-2.5 w-full rounded-full overflow-hidden bg-[var(--border)] gap-0.5 p-0.5 mt-1" aria-hidden>
      {parts.map((p) =>
        p.value > 0 ? (
          <span
            key={p.key}
            className={`h-full rounded-full ${p.color}`}
            style={{ width: `${(p.value / total) * 100}%` }}
          />
        ) : null,
      )}
    </span>
  );
}

/* ---------- interactive hourly pulse ---------- */

function InteractiveHourPulse({ hours }: { hours: AiHour[] }) {
  const { t } = useTranslation("app");
  const sorted = useMemo(
    () => [...hours].filter((h) => Number.isFinite(Number(h.hour))).sort((a, b) => Number(a.hour) - Number(b.hour)),
    [hours],
  );
  const [activeIdx, setActiveIdx] = useState(0);
  const every = sorted.length > 12 ? 2 : 1;
  const focused = sorted[Math.min(activeIdx, Math.max(0, sorted.length - 1))];

  return (
    <div className="flex flex-col gap-4">
      <div className="rounded-2xl bg-[var(--surface-subtle)] border border-[var(--border)] p-4 sm:p-5 flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-extrabold text-[var(--ink)] flex items-center gap-2">
            <Icon name="clock" size={16} className="text-[var(--brand)]" />
            {t("ai.hourly.title")}
          </h3>
          <div className="flex items-center gap-3 text-xs font-semibold text-[var(--ink-3)]">
            <span className="inline-flex items-center gap-1.5">
              <i className="w-2.5 h-2.5 rounded-full bg-[#3B5BFF] inline-block" />
              {t("ai.hourly.active")}
            </span>
            <span className="inline-flex items-center gap-1.5">
              <i className="w-2.5 h-2.5 rounded-full bg-[#F59E0B] inline-block" />
              {t("ai.hourly.idle")}
            </span>
          </div>
        </div>

        <ol className="flex items-end gap-2 h-36 list-none p-0 m-0" aria-label={t("ai.hourly.title")}>
          {sorted.map((h, i) => {
            const active = Math.max(0, Math.min(60, h.active_min || 0));
            const idle = Math.max(0, Math.min(60 - active, h.idle_min || 0));
            const isSelected = i === activeIdx;
            const top = [h.top_app, h.top_site].filter(Boolean).join(" · ");
            const tip =
              t("ai.hourly.tip", {
                hour: minutesToClock(Number(h.hour) * 60),
                active: fmtDuration(active * 60),
                idle: fmtDuration(idle * 60),
              }) + (top ? ` · ${t("ai.hourly.top", { name: top })}` : "");
            return (
              <li key={h.hour} className="flex-1 h-full flex flex-col items-center gap-1.5" title={tip}>
                <button
                  type="button"
                  onClick={() => setActiveIdx(i)}
                  onMouseEnter={() => setActiveIdx(i)}
                  className={`w-full max-w-[28px] flex-1 rounded-full bar-hatched flex flex-col justify-end overflow-hidden p-0.5 transition-all ${
                    isSelected ? "ring-2 ring-[var(--brand)] ring-offset-2 ring-offset-[var(--surface-subtle)]" : ""
                  }`}
                  aria-label={tip}
                >
                  {idle > 0 ? (
                    <span className="w-full rounded-t-full bg-amber-400" style={{ height: `${(idle / 60) * 100}%` }} />
                  ) : null}
                  {active > 0 ? (
                    <span
                      className="w-full rounded-full bg-gradient-to-t from-[#2563EB] to-[#6366F1]"
                      style={{ height: `${(active / 60) * 100}%` }}
                    />
                  ) : null}
                </button>
                <span
                  className={`text-[11px] font-bold num ${isSelected ? "text-[var(--brand)]" : "text-[var(--ink-3)]"}`}
                  aria-hidden
                >
                  {i % every === 0 ? String(h.hour).padStart(2, "0") : ""}
                </span>
              </li>
            );
          })}
        </ol>
      </div>

      {/* Selected Hour Inspector Strip */}
      {focused ? (
        <div className="rounded-2xl bg-[var(--surface-subtle)] border border-[var(--border)] px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs sm:text-sm">
          <div className="flex items-center gap-2.5">
            <span className="px-2.5 py-1 rounded-lg bg-[var(--brand)] text-white font-extrabold num ltr">
              {minutesToClock(Number(focused.hour) * 60)}
            </span>
            <Badge tone="blue" className="num">
              {t("ai.hourly.active")}: {fmtDuration((focused.active_min || 0) * 60)}
            </Badge>
            <Badge tone="orange" className="num">
              {t("ai.hourly.idle")}: {fmtDuration((focused.idle_min || 0) * 60)}
            </Badge>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {focused.top_app ? (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[var(--surface)] border border-[var(--border)] font-semibold text-[var(--ink)] ltr-auto">
                <Icon name="app" size={13} className="text-[var(--brand)]" />
                {focused.top_app}
              </span>
            ) : null}
            {focused.top_site ? (
              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-[var(--surface)] border border-[var(--border)] font-semibold text-[var(--ink)] ltr-auto">
                <Icon name="globe" size={13} className="text-orange-500" />
                {focused.top_site}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ---------- evidence list ---------- */

function EvidenceList({
  task,
  dayStart,
  pageShots,
  onShot,
  onWatchAt,
  onOpenLog,
}: {
  task: AiTask;
  dayStart: number;
  pageShots?: ReadonlyMap<string, string>;
  onShot: (shot: { id: string; title: string; url: string }) => void;
  onWatchAt?: (ts: number) => void;
  onOpenLog?: () => void;
}) {
  const { t } = useTranslation("app");
  const evidence: AiEvidence[] = task.evidence ?? [];
  if (evidence.length === 0) return <p className="text-sm text-[var(--ink-3)]">{t("ai.evidence.none")}</p>;

  return (
    <div className="flex flex-col gap-2.5">
      <h4 className="text-xs font-extrabold uppercase tracking-wider text-[var(--ink-3)]">
        {t("ai.evidence.title")}
      </h4>
      <ul className="flex flex-col gap-2.5 list-none p-0 m-0">
        {evidence.map((ev, i) => {
          const kind = ev.kind ?? (ev.url ? "site" : "app");
          const name = ev.title || ev.source;
          const shotId = shotForUrl(pageShots, ev.url);
          const firstClock = ev.first ?? task.first;
          const at = clockToUnix(dayStart, firstClock);
          const href = ev.url ? safeHref(ev.url) : null;
          return (
            <li
              key={i}
              className="flex flex-col gap-2.5 p-3.5 rounded-xl bg-[var(--surface)] border border-[var(--border)] shadow-2xs"
            >
              <div className="flex items-start gap-3">
                <span
                  className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                    kind === "site"
                      ? "bg-orange-100 text-orange-700 dark:bg-orange-500/20 dark:text-orange-300"
                      : "bg-blue-100 text-blue-700 dark:bg-blue-500/20 dark:text-blue-300"
                  }`}
                  title={t(`ai.evidence.${kind}`)}
                >
                  <Icon name={kind === "site" ? "globe" : "app"} size={17} label={t(`ai.evidence.${kind}`)} />
                </span>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <strong className="text-sm font-bold text-[var(--ink)] ltr-auto" dir="auto">
                      {ev.source}
                    </strong>
                    <div className="flex items-center gap-2 text-xs font-semibold shrink-0">
                      {typeof ev.minutes === "number" ? (
                        <span className="num font-extrabold text-[var(--ink)]">{fmtDuration(ev.minutes * 60)}</span>
                      ) : null}
                      {ev.first ? (
                        <span className="num ltr text-[var(--ink-3)]">
                          {ev.first}
                          {ev.last && ev.last !== ev.first ? `–${ev.last}` : ""}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  {ev.title && ev.title !== ev.source ? (
                    <span className="block text-xs text-[var(--ink-3)] truncate mt-0.5" dir="auto">
                      {ev.title}
                    </span>
                  ) : null}
                </div>
              </div>

              {(shotId && ev.url) || (onWatchAt && at !== null) || onOpenLog || href ? (
                <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-[var(--border)]">
                  {shotId && ev.url ? (
                    <button
                      type="button"
                      className="btn btn-sm"
                      aria-label={`${t("ai.evidence.pageShot")}: ${name}`}
                      onClick={() =>
                        onShot({
                          id: shotId,
                          url: ev.url!,
                          title: at !== null ? t("employee.pageShotTitle", { page: name, time: fmtClock(at) }) : name,
                        })
                      }
                    >
                      <Icon name="camera" size={14} className="text-[var(--brand)]" />
                      {t("ai.evidence.pageShot")}
                    </button>
                  ) : null}
                  {onWatchAt && at !== null ? (
                    <button
                      type="button"
                      className="btn btn-sm"
                      aria-label={`${t("ai.evidence.inVideo")}: ${name}`}
                      onClick={() => onWatchAt(at)}
                    >
                      <Icon name="play" size={14} className="text-emerald-600 dark:text-emerald-400" />
                      {t("ai.evidence.inVideo")}
                    </button>
                  ) : null}
                  {onOpenLog ? (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      aria-label={`${t("ai.evidence.activityLog")}: ${name}`}
                      onClick={onOpenLog}
                    >
                      <Icon name="activity" size={14} />
                      {t("ai.evidence.activityLog")}
                    </button>
                  ) : null}
                  {href ? (
                    <a
                      href={href}
                      target="_blank"
                      rel="noreferrer noopener"
                      className="btn btn-ghost btn-icon btn-sm ms-auto"
                      aria-label={t("employee.openPage")}
                      title={t("employee.openPage")}
                    >
                      <Icon name="external" size={14} />
                    </a>
                  ) : null}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
