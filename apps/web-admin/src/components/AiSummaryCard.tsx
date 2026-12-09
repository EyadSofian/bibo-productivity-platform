import { useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { reportAiSummary } from "../api/endpoints";
import type {
  AiBehavior,
  AiBehaviorMetricKey,
  AiDayReport,
  AiEvidence,
  AiHour,
  AiTask,
} from "../api/types";
import {
  aiTextDir,
  CLOCK_TOLERANCE_MIN,
  clockToUnix,
  compareMetric,
  firstSentence,
  minutesToClock,
  referenceNumber,
  shotForUrl,
  type Comparison,
  type Polarity,
} from "../lib/aiReport";
import { fmtClock, fmtDuration } from "../lib/format";
import { useAsync } from "../lib/useAsync";
import { Icon, type IconName } from "../ui/Icon";
import { Dialog } from "../ui/kit";
import { ShotImage } from "./ScreenshotsPanel";

const MATCH_BADGE: Record<string, string> = {
  matches: "badge-ok",
  partly: "badge-warn",
  does_not_match: "badge-danger",
  not_enough_data: "",
};
const RELATION_BADGE: Record<AiTask["relation"], string> = {
  core: "badge-ok",
  supporting: "badge-brand",
  non_work: "badge-warn",
  unclear: "",
};
const INSIGHT_ICON: Record<AiBehavior["insights"][number]["kind"], IconName> = {
  strength: "check",
  watch: "alert",
  neutral: "info",
};

type Dir = "rtl" | "ltr";

/**
 * The AI service's reading of the employee's day (ticket 158), shown first on
 * the employee page. The AI service prepares it on its own schedule (today
 * about every two hours), so opening the page never waits for a model.
 *
 * It opens in layers: a headline (score, role match, work pattern, the first
 * sentence); the analysis (how the day was worked, compared with the role and
 * the employee's usual day, hour by hour); the tasks; and, per task, the apps
 * and pages behind it, each one click from its page shot, the video at that
 * time, or the activity log. Which layers are open lives in this card only.
 */
export function AiSummaryCard({ employeeId, from, to, today, pageShots, onWatchAt, onOpenLog }: {
  employeeId: string; from: number; to: number; today: boolean;
  /** url → page shot id for the day's browser visits. */
  pageShots?: ReadonlyMap<string, string>;
  /** Show the day video at this unix time. */
  onWatchAt?: (ts: number) => void;
  /** Open the activity log. */
  onOpenLog?: () => void;
}) {
  const { t, i18n } = useTranslation("app");
  const lang = i18n.language.startsWith("ar") ? "ar" : "en";
  const res = useAsync(() => reportAiSummary(employeeId, from, to, lang), [employeeId, from, to, lang], today ? 300_000 : undefined);
  const [analysisOpen, setAnalysisOpen] = useState(false);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [openTask, setOpenTask] = useState<number | null>(null);
  const [shot, setShot] = useState<{ id: string; title: string; url: string } | null>(null);
  const analysisBtn = useRef<HTMLButtonElement>(null);
  const tasksBtn = useRef<HTMLButtonElement>(null);
  const taskBtns = useRef<Array<HTMLButtonElement | null>>([]);
  const uid = useId();

  const item = res.data?.summaries[0];
  const report: AiDayReport | undefined = item?.report;
  const analysis = report?.analysis;
  const work = report?.work;
  const behavior = report?.behavior ?? null;
  const score = report?.metrics?.score;
  // The report's prose is in its own language, whatever the UI's: an Arabic
  // report under an English UI must still read right to left.
  const dir: Dir = aiTextDir(item?.language);

  if (res.error) return null; // the rest of the page still works without it

  // Going back closes the layer and returns focus to the control that opened it.
  const back = (close: () => void, opener: () => HTMLButtonElement | null | undefined) => () => {
    close();
    opener()?.focus();
  };
  const tasks = work?.tasks ?? [];

  return (
    <section className="glass card ai-summary" aria-label={t("ai.title")}>
      <header className="ai-summary-head">
        <div className="ai-summary-title">
          <span className="ai-summary-icon"><Icon name="sparkle" /></span>
          <div>
            <h2>{t("ai.title")}</h2>
            {item ? (
              <p className="muted">
                {item.final ? t("ai.final") : t("ai.updated", { time: fmtClock(Math.floor(Date.parse(item.built_at) / 1000)) })}
              </p>
            ) : null}
          </div>
        </div>
        {report ? (
          <div className="ai-summary-badges">
            {typeof score === "number" ? <span className="badge badge-brand num">{t("ai.score", { score })}</span> : null}
            {work?.match ? <span className={`badge ${MATCH_BADGE[work.match] ?? ""}`}>{t(`ai.match.${work.match}`)}</span> : null}
            {behavior?.pattern ? (
              <span className="badge ai-pattern" title={t("ai.pattern.label")}>
                <Icon name="activity" />
                <span className="sr-only">{t("ai.pattern.label")}: </span>
                {t(`ai.pattern.${behavior.pattern}`, { defaultValue: t("ai.pattern.mixed") })}
              </span>
            ) : null}
          </div>
        ) : null}
      </header>

      {res.loading && !res.data ? (
        <p className="muted"><span className="spinner" /> {t("ai.loading")}</p>
      ) : !report || !analysis ? (
        <p className="muted">{today ? t("ai.pendingToday") : t("ai.none")}</p>
      ) : (
        <>
          {/* ---------- layer 1: the headline ---------- */}
          {!analysisOpen ? <p className="ai-summary-text" dir={dir}>{firstSentence(analysis.summary)}</p> : null}
          <button
            ref={analysisBtn}
            type="button"
            className="btn btn-sm ai-layer-toggle"
            aria-expanded={analysisOpen}
            aria-controls={`${uid}-analysis`}
            onClick={() => setAnalysisOpen(!analysisOpen)}
          >
            <Icon name="chevronDown" /> {analysisOpen ? t("ai.hideAnalysis") : t("ai.showAnalysis")}
          </button>

          {/* ---------- layer 2: the analysis ---------- */}
          {analysisOpen ? (
            <div id={`${uid}-analysis`} className="ai-layer" role="region" aria-label={t("ai.analysis")}>
              <LayerBar crumbs={[t("ai.analysis")]} onBack={back(() => setAnalysisOpen(false), () => analysisBtn.current)} />
              <p className="ai-summary-text" dir={dir}>{analysis.summary}</p>
              {work?.match_reason ? <p className="muted ai-summary-reason" dir={dir}>{work.match_reason}</p> : null}

              {behavior?.metrics ? <BehaviorTiles behavior={behavior} /> : null}

              {behavior && behavior.insights?.length > 0 ? (
                <div className="ai-block">
                  <h3>{t("ai.insights")}</h3>
                  <ul className="ai-insights">
                    {behavior.insights.map((x, i) => (
                      <li key={i} className={`ai-insight ai-insight-${x.kind}`} dir={dir}>
                        <span className="ai-insight-icon">
                          <Icon name={INSIGHT_ICON[x.kind] ?? "info"} />
                          <span className="sr-only">{t(`ai.insightKind.${x.kind}`, { defaultValue: t("ai.insightKind.neutral") })}</span>
                        </span>
                        <span className="ai-insight-text">
                          <strong>{x.title}</strong>
                          {x.detail ? <span className="muted">{x.detail}</span> : null}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              <div className="ai-more">
                {/* Insights replace the old highlights and concerns; old reports keep them. */}
                {!behavior?.insights?.length && (analysis.highlights ?? []).length > 0 ? (
                  <div>
                    <h3><Icon name="check" /> {t("ai.highlights")}</h3>
                    <ul>{analysis.highlights.map((x, i) => <li key={i} dir={dir}>{x}</li>)}</ul>
                  </div>
                ) : null}
                {!behavior?.insights?.length && (analysis.concerns ?? []).length > 0 ? (
                  <div>
                    <h3><Icon name="alert" /> {t("ai.concerns")}</h3>
                    <ul>{analysis.concerns.map((x, i) => <li key={i} dir={dir}>{x}</li>)}</ul>
                  </div>
                ) : null}
                {work && (work.ai_assistant_use ?? []).length > 0 ? (
                  <div>
                    <h3><Icon name="sparkle" /> {t("ai.aiTools")}</h3>
                    <ul>
                      {work.ai_assistant_use.map((u, i) => (
                        <li key={i} dir={dir}>
                          <strong className="ltr-auto">{u.tool}</strong>
                          {u.topics.length ? `: ${u.topics.join(dir === "rtl" ? "، " : ", ")}` : null}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                {work?.expected_work ? (
                  <div>
                    <h3><Icon name="target" /> {t("ai.expected")}</h3>
                    <p dir={dir}>{work.expected_work}</p>
                  </div>
                ) : null}
              </div>

              {report.hourly && report.hourly.length > 0 ? <HourStrip hours={report.hourly} /> : null}

              {tasks.length > 0 ? (
                <button
                  ref={tasksBtn}
                  type="button"
                  className="btn btn-sm ai-layer-toggle"
                  aria-expanded={tasksOpen}
                  aria-controls={`${uid}-tasks`}
                  onClick={() => setTasksOpen(!tasksOpen)}
                >
                  <Icon name="chevronDown" /> {t("ai.showTasks")}
                  <span className="badge num">{tasks.length}</span>
                </button>
              ) : null}

              {/* ---------- layer 3: the tasks ---------- */}
              {tasksOpen && tasks.length > 0 ? (
                <div id={`${uid}-tasks`} className="ai-layer" role="region" aria-label={t("ai.tasks")}>
                  <LayerBar crumbs={[t("ai.analysis"), t("ai.tasks")]} onBack={back(() => setTasksOpen(false), () => tasksBtn.current)} />
                  <p className="muted ai-hint">{t("ai.tasksHint")}</p>
                  <ul className="ai-tasks">
                    {tasks.map((task, i) => {
                      const open = openTask === i;
                      return (
                        <li key={i}>
                          <button
                            ref={(el) => { taskBtns.current[i] = el; }}
                            type="button"
                            className="ai-task"
                            dir={dir}
                            aria-expanded={open}
                            aria-controls={`${uid}-task-${i}`}
                            onClick={() => setOpenTask(open ? null : i)}
                          >
                            <span className="ai-task-main">
                              <strong>{task.title}</strong>
                              {task.detail ? <span className="muted">{task.detail}</span> : null}
                            </span>
                            <span className="ai-task-meta">
                              <span className={`badge ${RELATION_BADGE[task.relation] ?? ""}`}>{t(`ai.relation.${task.relation}`)}</span>
                              <span className="num">{fmtDuration(task.minutes * 60)}</span>
                              {task.first && task.last ? <span className="muted num ltr">{task.first}–{task.last}</span> : null}
                              <Icon name="chevronDown" className="ai-task-chevron" />
                            </span>
                          </button>

                          {/* ---------- layer 4: what one task was based on ---------- */}
                          {open ? (
                            <div id={`${uid}-task-${i}`} className="ai-layer ai-evidence" role="region" aria-label={task.title}>
                              <LayerBar
                                crumbs={[t("ai.tasks"), task.title]}
                                crumbDir={dir}
                                onBack={back(() => setOpenTask(null), () => taskBtns.current[i])}
                              />
                              <EvidenceList
                                task={task}
                                dayStart={from}
                                pageShots={pageShots}
                                onShot={setShot}
                                onWatchAt={onWatchAt}
                                onOpenLog={onOpenLog}
                              />
                            </div>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}
        </>
      )}

      <Dialog open={shot !== null} onClose={() => setShot(null)} title={shot?.title ?? ""} wide>
        {shot ? (
          <div className="page-shot">
            <p className="shot-url">{shot.url}</p>
            <ShotImage id={shot.id} alt={shot.title} full />
          </div>
        ) : null}
      </Dialog>
    </section>
  );
}

/** Where a deeper layer sits, and the way back up. */
function LayerBar({ crumbs, crumbDir, onBack }: { crumbs: string[]; crumbDir?: Dir; onBack: () => void }) {
  const { t } = useTranslation("app");
  return (
    <div className="ai-layer-bar">
      <button type="button" className="btn btn-ghost btn-sm" onClick={onBack}>
        <Icon name="chevronLeft" className="flip-rtl" /> {t("ai.back")}
      </button>
      <ol className="ai-crumbs">
        {crumbs.map((c, i) => (
          <li key={i} aria-current={i === crumbs.length - 1 ? "location" : undefined}>
            {/* Only the task's own title is AI text; the layer names are the UI's. */}
            <span className="truncate" dir={i === crumbs.length - 1 && crumbDir ? crumbDir : undefined}>{c}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/* ---------- layer 2: behavior ---------- */

type Line = {
  key: AiBehaviorMetricKey;
  label: string;
  polarity: Polarity;
  format: (v: number) => string;
  /** A clock metric ("HH:MM"): compared as minutes after midnight, earlier/later. */
  clock?: boolean;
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
      key: "focus", icon: "target", title: t("ai.behavior.focus"),
      lines: [
        { key: "longest_focus_min", label: t("ai.behavior.longestFocus"), polarity: "higher_better", format: minutes },
        { key: "deep_work_min", label: t("ai.behavior.deepWork"), polarity: "higher_better", format: minutes },
      ],
    },
    {
      key: "switching", icon: "layers", title: t("ai.behavior.switching"),
      lines: [
        // Breaks out of the work are what costs focus; moving between the job's own tools
        // (editor, terminal, AI agent, preview) is one workflow, so raw switching is neutral (ticket 167).
        { key: "interruptions_per_hour", label: t("ai.behavior.interruptionsPerHour"), polarity: "lower_better", format: perHour },
        { key: "switches_per_hour", label: t("ai.behavior.switchesPerHour"), polarity: "neutral", format: perHour },
      ],
    },
    {
      key: "mix", icon: "users", title: t("ai.behavior.mix"),
      lines: [
        // How much talking a role needs differs too much to call more or less good.
        { key: "communication_pct", label: t("ai.behavior.communication"), polarity: "neutral", format: pct },
        { key: "production_pct", label: t("ai.behavior.production"), polarity: "higher_better", format: pct },
        { key: "non_work_pct", label: t("ai.behavior.nonWork"), polarity: "lower_better", format: pct },
      ],
      extra: <MixBar communication={m.communication_pct} production={m.production_pct} nonWork={m.non_work_pct} />,
    },
    {
      key: "idle", icon: "coffee", title: t("ai.behavior.idle"),
      lines: [
        { key: "idle_pct", label: t("ai.behavior.idleShare"), polarity: "lower_better", format: pct },
        { key: "longest_idle_min", label: t("ai.behavior.longestIdle"), polarity: "lower_better", format: minutes },
      ],
    },
    {
      key: "hours", icon: "clock", title: t("ai.behavior.hours"),
      lines: [
        { key: "start", label: t("ai.behavior.start"), polarity: "neutral", format: clock, clock: true },
        { key: "end", label: t("ai.behavior.end"), polarity: "neutral", format: clock, clock: true },
      ],
    },
  ];
  const hasReference = Boolean(behavior.role_norm || behavior.baseline);

  return (
    <div className="ai-block">
      <h3>{t("ai.behavior.title")}</h3>
      {hasReference ? <p className="muted ai-hint">{t("ai.behavior.legend")}</p> : null}
      <div className="ai-tiles">
        {tiles.map((tile) => {
          const lines = tile.lines.filter((l) => referenceNumber(m[l.key], l.clock) !== null);
          if (lines.length === 0) return null;
          return (
            <div key={tile.key} className="ai-tile">
              <h4><Icon name={tile.icon} /> {tile.title}</h4>
              {lines.map((line, i) => (
                <MetricLine key={line.key} line={line} behavior={behavior} lead={i === 0} />
              ))}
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
  const roleBasis = role && (role.skill || role.peers != null)
    ? ` (${t("ai.cmp.roleBasis", { skill: role.skill || "—", count: role.peers ?? 0 })})` : "";
  const usualBasis = usual?.days != null ? ` (${t("ai.cmp.usualBasis", { count: usual.days })})` : "";
  return (
    <div className={`ai-metric${lead ? " is-lead" : ""}`}>
      <span className="ai-metric-label">{line.label}</span>
      {/* Clock times read left to right; "1س 14د" and "11/ساعة" follow the UI's direction. */}
      <strong className={`ai-metric-value num${line.clock ? " ltr" : ""}`}>{line.format(value)}</strong>
      {vsRole || vsUsual ? (
        <span className="ai-chips">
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
const TONE_CLASS = { good: "badge-ok", bad: "badge-warn", neutral: "" } as const;

function CompareChip({ cmp, clock, against, tip }: { cmp: Comparison; clock?: boolean; against: "role" | "usual"; tip: string }) {
  const { t } = useTranslation("app");
  const word = clock && cmp.direction !== "similar" ? (cmp.direction === "higher" ? "later" : "earlier") : cmp.direction;
  return (
    <span
      className={`badge ai-chip ${TONE_CLASS[cmp.tone]}`}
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
    { key: "communication", value: communication || 0 },
    { key: "production", value: production || 0 },
    { key: "nonwork", value: nonWork || 0 },
  ];
  const total = Math.max(100, parts.reduce((s, p) => s + p.value, 0));
  return (
    <span className="ai-mix" aria-hidden>
      {parts.map((p) => (p.value > 0 ? <span key={p.key} className={`ai-mix-${p.key}`} style={{ width: `${(p.value / total) * 100}%` }} /> : null))}
    </span>
  );
}

/* ---------- layer 2: hour by hour ---------- */

function HourStrip({ hours }: { hours: AiHour[] }) {
  const { t } = useTranslation("app");
  const sorted = [...hours].filter((h) => Number.isFinite(Number(h.hour))).sort((a, b) => Number(a.hour) - Number(b.hour));
  const every = sorted.length > 12 ? 2 : 1;
  return (
    <div className="ai-block">
      <h3>{t("ai.hourly.title")}</h3>
      <ol className="ai-hours" aria-label={t("ai.hourly.title")}>
        {sorted.map((h, i) => {
          const active = Math.max(0, Math.min(60, h.active_min || 0));
          const idle = Math.max(0, Math.min(60 - active, h.idle_min || 0));
          const top = [h.top_app, h.top_site].filter(Boolean).join(" · ");
          const tip = t("ai.hourly.tip", { hour: minutesToClock(Number(h.hour) * 60), active: fmtDuration(active * 60), idle: fmtDuration(idle * 60) })
            + (top ? ` · ${t("ai.hourly.top", { name: top })}` : "");
          return (
            <li key={h.hour} className="ai-hour" title={tip}>
              <span className="ai-hour-bar" aria-hidden>
                <span className="ai-hour-idle" style={{ height: `${(idle / 60) * 100}%` }} />
                <span className="ai-hour-active" style={{ height: `${(active / 60) * 100}%` }} />
              </span>
              <span className="ai-hour-label num" aria-hidden>{i % every === 0 ? String(h.hour).padStart(2, "0") : ""}</span>
              <span className="sr-only">{tip}</span>
            </li>
          );
        })}
      </ol>
      <p className="ai-hours-legend muted">
        <span><i className="ai-key ai-key-active" /> {t("ai.hourly.active")}</span>
        <span><i className="ai-key ai-key-idle" /> {t("ai.hourly.idle")}</span>
      </p>
    </div>
  );
}

/* ---------- layer 4: evidence ---------- */

function EvidenceList({ task, dayStart, pageShots, onShot, onWatchAt, onOpenLog }: {
  task: AiTask;
  dayStart: number;
  pageShots?: ReadonlyMap<string, string>;
  onShot: (shot: { id: string; title: string; url: string }) => void;
  onWatchAt?: (ts: number) => void;
  onOpenLog?: () => void;
}) {
  const { t } = useTranslation("app");
  const evidence: AiEvidence[] = task.evidence ?? [];
  if (evidence.length === 0) return <p className="muted">{t("ai.evidence.none")}</p>;
  return (
    <>
      <h4 className="ai-evidence-title">{t("ai.evidence.title")}</h4>
      <ul className="ai-evidence-list">
        {evidence.map((ev, i) => {
          const kind = ev.kind ?? (ev.url ? "site" : "app");
          const name = ev.title || ev.source;
          const shotId = shotForUrl(pageShots, ev.url);
          const firstClock = ev.first ?? task.first;
          const at = clockToUnix(dayStart, firstClock);
          return (
            <li key={i} className="ai-ev">
              <span className="ai-ev-icon" title={t(`ai.evidence.${kind}`)}>
                <Icon name={kind === "site" ? "globe" : "app"} label={t(`ai.evidence.${kind}`)} />
              </span>
              <span className="ai-ev-main">
                <strong className="ltr-auto" dir="auto">{ev.source}</strong>
                {ev.title && ev.title !== ev.source ? <span className="muted truncate" dir="auto">{ev.title}</span> : null}
              </span>
              <span className="ai-ev-meta">
                {typeof ev.minutes === "number" ? <span className="num">{fmtDuration(ev.minutes * 60)}</span> : null}
                {ev.first ? <span className="muted num ltr">{ev.first}{ev.last && ev.last !== ev.first ? `–${ev.last}` : ""}</span> : null}
              </span>
              <span className="ai-ev-actions">
                {shotId && ev.url ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    aria-label={`${t("ai.evidence.pageShot")}: ${name}`}
                    onClick={() => onShot({
                      id: shotId,
                      url: ev.url!,
                      title: at !== null ? t("employee.pageShotTitle", { page: name, time: fmtClock(at) }) : name,
                    })}
                  >
                    <Icon name="camera" /> {t("ai.evidence.pageShot")}
                  </button>
                ) : null}
                {onWatchAt && at !== null ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    aria-label={`${t("ai.evidence.inVideo")}: ${name}`}
                    onClick={() => onWatchAt(at)}
                  >
                    <Icon name="play" /> {t("ai.evidence.inVideo")}
                  </button>
                ) : null}
                {onOpenLog ? (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    aria-label={`${t("ai.evidence.activityLog")}: ${name}`}
                    onClick={onOpenLog}
                  >
                    <Icon name="activity" /> {t("ai.evidence.activityLog")}
                  </button>
                ) : null}
              </span>
            </li>
          );
        })}
      </ul>
    </>
  );
}
