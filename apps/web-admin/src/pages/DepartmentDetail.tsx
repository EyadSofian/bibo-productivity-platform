import { useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { reportDepartment, reportEmployees } from "../api/endpoints";
import type { OdooDepartmentEmployee } from "../api/types";
import { usePageHeader } from "../app/AppShell";
import { useBusinesses } from "../app/useBusinesses";
import { localDayWindow } from "../lib/day";
import { departmentToday, idleShareOf } from "../lib/departments";
import { fmtDuration, fmtPercent, fmtRelative } from "../lib/format";
import { useAsync } from "../lib/useAsync";
import { Icon } from "../ui/Icon";
import { Avatar, Badge, Card, Empty, ErrorNote, Kpi, LoadingRows, PresenceBadge } from "../ui/kit";
import { MotionItem, PageMotion, StaggerGrid } from "../ui/motion";

const normalizeSearch = (s: string) => s.trim().toLocaleLowerCase();

export default function DepartmentDetail() {
  const { t, i18n } = useTranslation("app");
  const navigate = useNavigate();
  const { id = "" } = useParams();
  const { selectedId } = useBusinesses();
  const [query, setQuery] = useState("");

  const detail = useAsync(() => reportDepartment(id, selectedId ?? undefined), [id, selectedId], 5 * 60_000);
  const roster = useAsync(
    () => (selectedId ? reportEmployees(selectedId, localDayWindow()) : Promise.resolve({ employees: [] })),
    [selectedId],
    30_000,
  );

  const live = useMemo(() => new Map((roster.data?.employees ?? []).map((e) => [e.id, e])), [roster.data]);
  const arabic = (i18n.resolvedLanguage ?? i18n.language ?? "").startsWith("ar");
  const nameOf = (e: OdooDepartmentEmployee) => (arabic && e.name_ar ? e.name_ar : e.name);

  const { tracked, untracked } = useMemo(() => {
    const q = normalizeSearch(query);
    const match = (e: OdooDepartmentEmployee) =>
      !q || [e.name, e.name_ar, e.email, live.get(e.user_id ?? "")?.display_name ?? ""].some((s) => normalizeSearch(s).includes(q));
    const people = (detail.data?.employees ?? []).filter(match);
    return {
      tracked: people.filter((e) => e.user_id),
      untracked: people.filter((e) => !e.user_id),
    };
  }, [detail.data, query, live]);

  const d = detail.data?.department;
  const today = departmentToday(d?.tracked_user_ids ?? [], live);
  usePageHeader(d?.name ?? t("departments.title"), d?.path && d.path !== d.name ? d.path : undefined);

  const notFound =
    typeof detail.error === "object" && detail.error !== null && "status" in detail.error && (detail.error as { status: number }).status === 404;

  return (
    <PageMotion>
      <section className="surface-card p-5 sm:p-6 flex flex-col gap-4">
        <div>
          <Link to="/departments" className="btn btn-ghost btn-sm -ms-2">
            <Icon name="chevronLeft" size={16} className="flip-rtl" />
            {t("departments.back")}
          </Link>
        </div>

        {d ? (
          <div className="flex flex-wrap items-start gap-4">
            <span className="w-14 h-14 rounded-2xl bg-gradient-to-br from-[#3B5BFF] to-[#1D4ED8] text-white flex items-center justify-center shrink-0 shadow-md" aria-hidden>
              <Icon name="layers" size={26} />
            </span>
            <div className="flex flex-col gap-2 min-w-0 flex-1">
              <h2 className="text-xl sm:text-2xl font-extrabold text-[var(--ink)]">{d.name}</h2>
              {d.path && d.path !== d.name ? <span className="text-xs sm:text-sm font-medium text-[var(--ink-3)]">{d.path}</span> : null}

              <div className="flex flex-wrap items-center gap-2.5 mt-1">
                <span className="text-xs font-bold text-[var(--ink-3)]">{t("departments.head")}:</span>
                {d.manager.name ? (
                  d.manager.user_id ? (
                    <Link to={`/employees/${d.manager.user_id}`} className="inline-flex items-center gap-2 no-underline hover:underline">
                      <Avatar name={d.manager.name} size="sm" status={live.get(d.manager.user_id)?.presence_state} />
                      <span className="text-sm font-bold text-[var(--ink)]">{d.manager.name}</span>
                    </Link>
                  ) : (
                    <span className="inline-flex items-center gap-2">
                      <Avatar name={d.manager.name} size="sm" />
                      <span className="text-sm font-bold text-[var(--ink)]">{d.manager.name}</span>
                    </span>
                  )
                ) : (
                  <span className="text-sm text-[var(--ink-4)]">{t("departments.noHead")}</span>
                )}
                {d.manager.name && d.manager.inferred ? (
                  <span className="text-xs text-[var(--ink-4)]" title={t("departments.headInferredHint")}>
                    {t("departments.headInferred")}
                  </span>
                ) : null}
              </div>

              {(detail.data?.children.length ?? 0) > 0 ? (
                <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--border)] mt-1">
                  <span className="text-xs font-bold text-[var(--ink-3)]">{t("departments.subDepartments")}:</span>
                  {detail.data!.children.map((c) => (
                    <Link key={c.id} to={`/departments/${c.id}`} className="no-underline hover:no-underline">
                      <Badge tone="blue" className="hover:brightness-95 transition">
                        {c.name}
                        <span className="num font-extrabold">({c.employees_total})</span>
                      </Badge>
                    </Link>
                  ))}
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </section>

      {notFound ? (
        <Card>
          <Empty icon="layers" title={t("departments.notFound")} />
        </Card>
      ) : (
        <ErrorNote error={detail.error} onRetry={detail.reload} />
      )}

      {d ? (
        <StaggerGrid className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <MotionItem>
            <Kpi
              icon="users"
              tone="blue"
              label={t("departments.tracked")}
              value={t("departments.trackedOf", { tracked: d.tracked_user_ids.length, total: d.employees_total })}
            />
          </MotionItem>
          <MotionItem>
            <Kpi icon="activity" tone="emerald" label={t("departments.onlineNow")} value={today.online} />
          </MotionItem>
          <MotionItem>
            <Kpi icon="clock" tone="violet" label={t("departments.workedToday")} value={fmtDuration(today.workedS)} />
          </MotionItem>
          <MotionItem>
            <Kpi
              icon="coffee"
              tone="orange"
              label={t("departments.avgIdle")}
              value={today.idleShare === null ? "—" : fmtPercent(today.idleShare)}
            />
          </MotionItem>
        </StaggerGrid>
      ) : null}

      {detail.loading && !detail.data ? (
        <Card>
          <LoadingRows rows={5} />
        </Card>
      ) : d ? (
        <>
          <Card title={t("departments.trackedTitle")} icon="users" iconTone="blue">
            <div className="mb-5 max-w-md">
              <label className="relative flex items-center">
                <Icon name="search" size={17} className="absolute start-3.5 text-[var(--ink-4)] pointer-events-none" />
                <input
                  className="wf-input ps-10"
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t("departments.search")}
                  aria-label={t("departments.search")}
                />
              </label>
            </div>
            {tracked.length === 0 ? (
              <Empty icon="users" title={query ? t("departments.noMatch") : t("departments.noTracked")} />
            ) : (
              <div className="overflow-x-auto -mx-2 px-2">
                <table className="w-full border-collapse text-start">
                  <thead>
                    <tr className="border-b border-[var(--border)] text-xs font-bold text-[var(--ink-3)]">
                      <th className="py-3 px-3 text-start">{t("table.employee")}</th>
                      <th className="py-3 px-3 text-start hidden md:table-cell">{t("departments.job")}</th>
                      <th className="py-3 px-3 text-start">{t("table.status")}</th>
                      <th className="py-3 px-3 text-end">{t("table.worked")}</th>
                      <th className="py-3 px-3 text-end hidden md:table-cell">{t("departments.idle")}</th>
                      <th className="py-3 px-3 text-end hidden sm:table-cell">{t("table.lastSeen")}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)] text-sm">
                    {tracked.map((e) => {
                      const r = live.get(e.user_id!);
                      const idle = idleShareOf(r);
                      return (
                        <tr
                          key={e.odoo_id}
                          className="group cursor-pointer hover:bg-[var(--surface-subtle)] transition-colors"
                          onClick={() => navigate(`/employees/${e.user_id}`)}
                        >
                          <td className="py-3.5 px-3">
                            <Link
                              to={`/employees/${e.user_id}`}
                              className="inline-flex items-center gap-3 no-underline hover:no-underline"
                              onClick={(ev) => ev.stopPropagation()}
                            >
                              <Avatar name={nameOf(e)} status={r?.presence_state} />
                              <span className="flex flex-col min-w-0">
                                <span className="font-bold text-[var(--ink)] group-hover:text-[var(--brand)] transition-colors">
                                  {nameOf(e)}
                                </span>
                                <span className="text-xs text-[var(--ink-3)] ltr">{e.email || r?.email || r?.username}</span>
                              </span>
                            </Link>
                          </td>
                          <td className="py-3.5 px-3 hidden md:table-cell font-medium text-[var(--ink-2)]">
                            {e.job || <span className="text-[var(--ink-4)]">—</span>}
                          </td>
                          <td className="py-3.5 px-3">
                            <PresenceBadge state={r?.presence_state} />
                          </td>
                          <td className="py-3.5 px-3 text-end font-extrabold text-[var(--ink)] num">
                            {fmtDuration(r?.active_today_s ?? 0)}
                          </td>
                          <td className="py-3.5 px-3 text-end font-semibold text-[var(--ink-2)] num hidden md:table-cell">
                            {r?.idle_today_s !== undefined ? (
                              <>
                                {fmtDuration(r.idle_today_s)}
                                {idle !== null ? <span className="text-[var(--ink-4)]"> · {fmtPercent(idle)}</span> : null}
                              </>
                            ) : (
                              <span className="text-[var(--ink-4)]">—</span>
                            )}
                          </td>
                          <td className="py-3.5 px-3 text-end text-xs font-medium text-[var(--ink-3)] hidden sm:table-cell">
                            {fmtRelative(r?.presence_seen_at ?? r?.last_seen ?? null)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          {untracked.length > 0 ? (
            <Card title={t("departments.notTracked")} sub={t("departments.notTrackedHint")} icon="user" iconTone="slate">
              <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 list-none p-0 m-0">
                {untracked.map((e) => (
                  <li
                    key={e.odoo_id}
                    className="flex items-center gap-3 p-3 rounded-2xl bg-[var(--surface-subtle)] border border-[var(--border)]"
                  >
                    <Avatar name={nameOf(e)} size="sm" />
                    <span className="flex flex-col min-w-0">
                      <span className="text-sm font-bold text-[var(--ink)] truncate">{nameOf(e)}</span>
                      <span className="text-xs text-[var(--ink-3)] truncate">
                        {[e.job, e.email].filter(Boolean).join(" · ")}
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
          ) : null}
        </>
      ) : null}
    </PageMotion>
  );
}
