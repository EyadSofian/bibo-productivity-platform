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
import { Avatar, Card, Empty, ErrorNote, Kpi, LoadingRows, PresenceBadge } from "../ui/kit";

/**
 * One Odoo department (ticket 159): who heads it, its sub-departments, the
 * tracked people with today's figures, and the people Odoo lists who have no
 * tracking account linked yet.
 */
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

  const notFound = typeof detail.error === "object" && detail.error !== null && "status" in detail.error && (detail.error as { status: number }).status === 404;

  return (
    <div className="page">
      <section className="glass card profile-head">
        <Link to="/departments" className="btn btn-ghost btn-sm profile-back">
          <Icon name="chevronLeft" className="flip-rtl" />
          {t("departments.back")}
        </Link>
        {d ? (
          <div className="profile-id">
            <span className="kpi-icon dept-icon-lg" aria-hidden>
              <Icon name="layers" />
            </span>
            <div className="profile-text">
              <h2 className="profile-name">{d.name}</h2>
              {d.path && d.path !== d.name ? <span className="muted">{d.path}</span> : null}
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
              {(detail.data?.children.length ?? 0) > 0 ? (
                <div className="dept-head-row">
                  <span className="field-hint">{t("departments.subDepartments")}</span>
                  <div className="chip-row">
                    {detail.data!.children.map((c) => (
                      <Link key={c.id} to={`/departments/${c.id}`} className="badge badge-brand">
                        {c.name}
                        <span className="num">{c.employees_total}</span>
                      </Link>
                    ))}
                  </div>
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
        <div className="grid grid-kpi">
          <Kpi icon="users" label={t("departments.tracked")} value={t("departments.trackedOf", { tracked: d.tracked_user_ids.length, total: d.employees_total })} />
          <Kpi icon="activity" label={t("departments.onlineNow")} value={today.online} accent />
          <Kpi icon="clock" label={t("departments.workedToday")} value={fmtDuration(today.workedS)} />
          <Kpi icon="coffee" label={t("departments.avgIdle")} value={today.idleShare === null ? "—" : fmtPercent(today.idleShare)} />
        </div>
      ) : null}

      {detail.loading && !detail.data ? (
        <Card>
          <LoadingRows rows={5} />
        </Card>
      ) : d ? (
        <>
          <Card title={t("departments.trackedTitle")}>
            <div className="toolbar" style={{ marginBlockEnd: 18 }}>
              <label className="input-with-icon grow">
                <Icon name="search" />
                <input
                  className="input"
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
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>{t("table.employee")}</th>
                      <th className="hide-sm">{t("departments.job")}</th>
                      <th>{t("table.status")}</th>
                      <th className="end">{t("table.worked")}</th>
                      <th className="end hide-sm">{t("departments.idle")}</th>
                      <th className="end hide-sm">{t("table.lastSeen")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {tracked.map((e) => {
                      const r = live.get(e.user_id!);
                      const idle = idleShareOf(r);
                      return (
                        <tr key={e.odoo_id} className="is-link" onClick={() => navigate(`/employees/${e.user_id}`)}>
                          <td>
                            <Link to={`/employees/${e.user_id}`} className="person" onClick={(ev) => ev.stopPropagation()}>
                              <Avatar name={nameOf(e)} status={r?.presence_state} />
                              <span className="person-text">
                                <span className="person-name">{nameOf(e)}</span>
                                <span className="person-sub ltr">{e.email || r?.email || r?.username}</span>
                              </span>
                            </Link>
                          </td>
                          <td className="hide-sm">{e.job || <span className="subtle">—</span>}</td>
                          <td>
                            <PresenceBadge state={r?.presence_state} />
                          </td>
                          <td className="end num strong">{fmtDuration(r?.active_today_s ?? 0)}</td>
                          <td className="end num hide-sm">
                            {r?.idle_today_s !== undefined ? (
                              <>
                                {fmtDuration(r.idle_today_s)}
                                {idle !== null ? <span className="subtle"> · {fmtPercent(idle)}</span> : null}
                              </>
                            ) : (
                              <span className="subtle">—</span>
                            )}
                          </td>
                          <td className="end muted hide-sm">{fmtRelative(r?.presence_seen_at ?? r?.last_seen ?? null)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          {untracked.length > 0 ? (
            <Card title={t("departments.notTracked")} sub={t("departments.notTrackedHint")} className="dept-untracked">
              <ul className="dept-untracked-list">
                {untracked.map((e) => (
                  <li key={e.odoo_id} className="person">
                    <Avatar name={nameOf(e)} size="sm" />
                    <span className="person-text">
                      <span className="person-name">{nameOf(e)}</span>
                      <span className="person-sub">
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
    </div>
  );
}
