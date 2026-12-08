import { useState } from "react";
import { useTranslation } from "react-i18next";
import { reportAiSummary } from "../api/endpoints";
import type { AiDayReport, AiTask } from "../api/types";
import { fmtClock, fmtDuration } from "../lib/format";
import { useAsync } from "../lib/useAsync";
import { Icon } from "../ui/Icon";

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

/**
 * The AI service's reading of the employee's day (ticket 158), shown first on
 * the employee page. The AI service prepares it on its own schedule (today
 * about every two hours), so opening the page never waits for a model.
 */
export function AiSummaryCard({ employeeId, from, to, today }: {
  employeeId: string; from: number; to: number; today: boolean;
}) {
  const { t, i18n } = useTranslation("app");
  const lang = i18n.language.startsWith("ar") ? "ar" : "en";
  const res = useAsync(() => reportAiSummary(employeeId, from, to, lang), [employeeId, from, to, lang], today ? 300_000 : undefined);
  const [more, setMore] = useState(false);
  const item = res.data?.summaries[0];
  const report: AiDayReport | undefined = item?.report;
  const analysis = report?.analysis;
  const work = report?.work;
  const score = report?.metrics?.score;

  if (res.error) return null; // the rest of the page still works without it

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
          </div>
        ) : null}
      </header>

      {res.loading && !res.data ? (
        <p className="muted"><span className="spinner" /> {t("ai.loading")}</p>
      ) : !report || !analysis ? (
        <p className="muted">{today ? t("ai.pendingToday") : t("ai.none")}</p>
      ) : (
        <>
          <p className="ai-summary-text">{analysis.summary}</p>
          {work?.match_reason ? <p className="muted ai-summary-reason">{work.match_reason}</p> : null}

          {work && work.tasks.length > 0 ? (
            <div className="ai-tasks">
              <h3>{t("ai.tasks")}</h3>
              <ul>
                {(more ? work.tasks : work.tasks.slice(0, 4)).map((task, i) => (
                  <li key={i} className="ai-task">
                    <div className="ai-task-main">
                      <strong>{task.title}</strong>
                      {task.detail ? <span className="muted">{task.detail}</span> : null}
                    </div>
                    <div className="ai-task-meta">
                      <span className={`badge ${RELATION_BADGE[task.relation] ?? ""}`}>{t(`ai.relation.${task.relation}`)}</span>
                      <span className="num">{fmtDuration(task.minutes * 60)}</span>
                      {task.first && task.last ? <span className="muted num ltr">{task.first}–{task.last}</span> : null}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {more ? (
            <div className="ai-more">
              {analysis.highlights.length > 0 ? (
                <div>
                  <h3><Icon name="check" /> {t("ai.highlights")}</h3>
                  <ul>{analysis.highlights.map((x, i) => <li key={i}>{x}</li>)}</ul>
                </div>
              ) : null}
              {analysis.concerns.length > 0 ? (
                <div>
                  <h3><Icon name="alert" /> {t("ai.concerns")}</h3>
                  <ul>{analysis.concerns.map((x, i) => <li key={i}>{x}</li>)}</ul>
                </div>
              ) : null}
              {work && work.ai_assistant_use.length > 0 ? (
                <div>
                  <h3><Icon name="sparkle" /> {t("ai.aiTools")}</h3>
                  <ul>{work.ai_assistant_use.map((u, i) => <li key={i}><strong>{u.tool}</strong>{u.topics.length ? `: ${u.topics.join("، ")}` : ""}</li>)}</ul>
                </div>
              ) : null}
              {work?.expected_work ? (
                <div>
                  <h3><Icon name="target" /> {t("ai.expected")}</h3>
                  <p>{work.expected_work}</p>
                </div>
              ) : null}
            </div>
          ) : null}

          <button type="button" className="btn btn-ghost btn-sm ai-summary-toggle" aria-expanded={more} onClick={() => setMore(!more)}>
            <Icon name="chevronDown" /> {more ? t("ai.less") : t("ai.more")}
          </button>
        </>
      )}
    </section>
  );
}
