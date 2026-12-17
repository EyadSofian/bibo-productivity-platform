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
import { MotionItem, PageMotion, StaggerGrid } from "../ui/motion";

const CARD_ACCENTS = [
  "from-blue-500 to-indigo-600",
  "from-emerald-500 to-teal-600",
  "from-violet-500 to-purple-600",
  "from-orange-500 to-amber-600",
  "from-cyan-500 to-blue-600",
];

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
  const list = useMemo(
    () => (departments.data?.departments ?? []).filter((d) => !selectedId || d.business_id === selectedId),
    [departments.data, selectedId],
  );

  usePageHeader(t("departments.title"), selected ? t("departments.subtitle", { company: selected.name }) : undefined);

  return (
    <PageMotion>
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
        <StaggerGrid className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">
          {list.map((d, idx) => (
            <MotionItem key={`${d.business_id}:${d.id}`}>
              <DepartmentCard department={d} live={live} accent={CARD_ACCENTS[idx % CARD_ACCENTS.length]} />
            </MotionItem>
          ))}
        </StaggerGrid>
      )}
    </PageMotion>
  );
}

function DepartmentCard({
  department: d,
  live,
  accent,
}: {
  department: OdooDepartment;
  live: ReadonlyMap<string, ReportEmployee>;
  accent: string;
}) {
  const { t } = useTranslation("app");
  const today = departmentToday(d.tracked_user_ids, live);
  const parentPath = d.path && d.path !== d.name ? d.path.slice(0, Math.max(0, d.path.lastIndexOf(" / "))) : "";

  return (
    <article className="surface-card surface-card-interactive p-5 flex flex-col gap-4 h-full group hover:-translate-y-0.5">
      <header className="flex items-start gap-3.5">
        <span
          className={`w-12 h-12 rounded-2xl bg-gradient-to-br ${accent} text-white flex items-center justify-center shrink-0 shadow-sm`}
          aria-hidden
        >
          <Icon name="layers" size={21} />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-base font-extrabold text-[var(--ink)] leading-snug">
            <Link
              to={`/departments/${d.id}`}
              className="text-[var(--ink)] group-hover:text-[var(--brand)] transition-colors no-underline hover:underline"
            >
              {d.name}
            </Link>
          </h2>
          {parentPath ? <span className="block text-xs font-medium text-[var(--ink-3)] truncate mt-0.5">{parentPath}</span> : null}
        </div>
        <span
          className="w-8 h-8 rounded-xl bg-[var(--surface-subtle)] border border-[var(--border)] inline-flex items-center justify-center text-[var(--ink-3)] group-hover:text-[var(--brand)] group-hover:border-[var(--brand-200)] transition-colors shrink-0"
          aria-hidden
        >
          <Icon name="chevronRight" size={16} className="flip-rtl" />
        </span>
      </header>

      {/* Department Head */}
      <div className="flex flex-wrap items-center gap-2.5 px-3 py-2.5 rounded-xl bg-[var(--surface-subtle)] border border-[var(--border)]">
        <span className="text-xs font-bold text-[var(--ink-3)]">{t("departments.head")}:</span>
        {d.manager.name ? (
          d.manager.user_id ? (
            <Link to={`/employees/${d.manager.user_id}`} className="inline-flex items-center gap-2 no-underline hover:underline">
              <Avatar name={d.manager.name} size="sm" status={live.get(d.manager.user_id)?.presence_state} />
              <span className="text-xs sm:text-sm font-bold text-[var(--ink)]">{d.manager.name}</span>
            </Link>
          ) : (
            <span className="inline-flex items-center gap-2">
              <Avatar name={d.manager.name} size="sm" />
              <span className="text-xs sm:text-sm font-bold text-[var(--ink)]">{d.manager.name}</span>
            </span>
          )
        ) : (
          <span className="text-xs text-[var(--ink-4)]">{t("departments.noHead")}</span>
        )}
        {d.manager.name && d.manager.inferred ? (
          <span className="text-[11px] text-[var(--ink-4)]" title={t("departments.headInferredHint")}>
            {t("departments.headInferred")}
          </span>
        ) : null}
      </div>

      {/* 2x2 Metrics Grid */}
      <div className="grid grid-cols-2 gap-2.5 mt-auto">
        <div className="rounded-xl bg-[var(--surface-subtle)] border border-[var(--border)] p-3">
          <span className="block text-[11px] font-bold text-[var(--ink-3)]">{t("departments.tracked")}</span>
          <strong className="block text-sm sm:text-base font-extrabold text-[var(--ink)] num mt-0.5">
            {t("departments.trackedOf", { tracked: d.tracked_user_ids.length, total: d.employees_total })}
          </strong>
        </div>
        <div className="rounded-xl bg-[var(--surface-subtle)] border border-[var(--border)] p-3">
          <span className="block text-[11px] font-bold text-[var(--ink-3)]">{t("departments.onlineNow")}</span>
          <strong className="block text-sm sm:text-base font-extrabold text-emerald-600 dark:text-emerald-400 num mt-0.5">
            {today.online}
          </strong>
        </div>
        <div className="rounded-xl bg-[var(--surface-subtle)] border border-[var(--border)] p-3">
          <span className="block text-[11px] font-bold text-[var(--ink-3)]">{t("departments.workedToday")}</span>
          <strong className="block text-sm sm:text-base font-extrabold text-[var(--brand)] num mt-0.5">
            {fmtDuration(today.workedS)}
          </strong>
        </div>
        <div className="rounded-xl bg-[var(--surface-subtle)] border border-[var(--border)] p-3">
          <span className="block text-[11px] font-bold text-[var(--ink-3)]">{t("departments.avgIdle")}</span>
          <strong className="block text-sm sm:text-base font-extrabold text-[var(--ink)] num mt-0.5">
            {today.idleShare === null ? "—" : fmtPercent(today.idleShare)}
          </strong>
        </div>
      </div>
    </article>
  );
}
