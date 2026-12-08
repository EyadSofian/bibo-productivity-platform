import { useMemo } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { reportDepartments, reportEmployees } from "../api/endpoints";
import type { OdooDepartment, ReportEmployee } from "../api/types";
import { usePageHeader } from "../app/AppShell";
import { useBusinesses } from "../app/useBusinesses";
import { localDayWindow } from "../lib/day";
import { departmentToday } from "../lib/departments";
import { fmtDuration, fmtPercent } from "../lib/format";
import { useAsync } from "../lib/useAsync";
import { Icon } from "../ui/Icon";
import { Avatar, Card, Empty, ErrorNote, LoadingRows } from "../ui/kit";

/**
 * Departments as Odoo defines them (ticket 159), with today's live figures for
 * the people in each one who are tracked. The structure is synced hourly by the
 * AI service; the live numbers come from the same roster the Employees page uses.
 */
export default function Departments() {
  const { t } = useTranslation("app");
  const { selectedId, selected } = useBusinesses();

  const departments = useAsync(() => reportDepartments(), [], 5 * 60_000);
  const roster = useAsync(
    () => (selectedId ? reportEmployees(selectedId, localDayWindow()) : Promise.resolve({ employees: [] })),
    [selectedId],
    30_000,
  );

  const live = useMemo(() => new Map((roster.data?.employees ?? []).map((e) => [e.id, e])), [roster.data]);
  // The endpoint spans every business the caller owns; show the selected one.
  const list = useMemo(
    () => (departments.data?.departments ?? []).filter((d) => !selectedId || d.business_id === selectedId),
    [departments.data, selectedId],
  );

  usePageHeader(t("departments.title"), selected ? t("departments.subtitle", { company: selected.name }) : undefined);

  return (
    <div className="page">
      <ErrorNote error={departments.error} onRetry={departments.reload} />
      {departments.loading && !departments.data ? (
        <Card>
          <LoadingRows rows={4} />
        </Card>
      ) : list.length === 0 && !departments.error ? (
        <Card>
          <Empty icon="layers" title={t("departments.none")}>
            {t("departments.noneHint")}
          </Empty>
        </Card>
      ) : (
        <div className="dept-grid">
          {list.map((d) => (
            <DepartmentCard key={`${d.business_id}:${d.id}`} department={d} live={live} />
          ))}
        </div>
      )}
    </div>
  );
}

function DepartmentCard({ department: d, live }: { department: OdooDepartment; live: ReadonlyMap<string, ReportEmployee> }) {
  const { t } = useTranslation("app");
  const today = departmentToday(d.tracked_user_ids, live);
  const parentPath = d.path && d.path !== d.name ? d.path.slice(0, Math.max(0, d.path.lastIndexOf(" / "))) : "";

  return (
    <article className="glass dept-card">
      <header className="dept-card-head">
        <span className="kpi-icon" aria-hidden>
          <Icon name="layers" />
        </span>
        <div className="person-text">
          <h2 className="dept-card-title">
            <Link to={`/departments/${d.id}`}>{d.name}</Link>
          </h2>
          {parentPath ? <span className="person-sub">{parentPath}</span> : null}
        </div>
      </header>

      <div className="dept-head-row">
        <span className="field-hint">{t("departments.head")}</span>
        {d.manager.name ? (
          d.manager.user_id ? (
            <Link to={`/employees/${d.manager.user_id}`} className="person">
              <Avatar name={d.manager.name} size="sm" status={live.get(d.manager.user_id)?.presence_state} />
              <span className="person-name">{d.manager.name}</span>
            </Link>
          ) : (
            <span className="person">
              <Avatar name={d.manager.name} size="sm" />
              <span className="person-name">{d.manager.name}</span>
            </span>
          )
        ) : (
          <span className="subtle">{t("departments.noHead")}</span>
        )}
        {d.manager.name && d.manager.inferred ? <span className="subtle" title={t("departments.headInferredHint")}>{t("departments.headInferred")}</span> : null}
      </div>

      <div className="dept-stats">
        <div>
          <span className="field-hint">{t("departments.tracked")}</span>
          <strong className="num">{t("departments.trackedOf", { tracked: d.tracked_user_ids.length, total: d.employees_total })}</strong>
        </div>
        <div>
          <span className="field-hint">{t("departments.onlineNow")}</span>
          <strong className="num">{today.online}</strong>
        </div>
        <div>
          <span className="field-hint">{t("departments.workedToday")}</span>
          <strong className="num">{fmtDuration(today.workedS)}</strong>
        </div>
        <div>
          <span className="field-hint">{t("departments.avgIdle")}</span>
          <strong className="num">{today.idleShare === null ? "—" : fmtPercent(today.idleShare)}</strong>
        </div>
      </div>
    </article>
  );
}
