import { useMemo } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { reportEmployees, reportTeam } from "../api/endpoints";
import { getRecordingSummary } from "../api/media";
import type { ReportEmployee } from "../api/types";
import { usePageHeader } from "../app/AppShell";
import { useBusinesses } from "../app/useBusinesses";
import { dayRange, elapsedEnd } from "../lib/day";
import {
  fmtClock,
  fmtCompact,
  fmtDistance,
  fmtDuration,
  fmtHours,
  fmtLongDay,
  fmtNumber,
  fmtRelative,
} from "../lib/format";
import { useAsync } from "../lib/useAsync";
import { DonutChart, HourBars, type HourBar } from "../ui/charts";
import { Icon } from "../ui/Icon";
import { Avatar, Badge, Card, Empty, ErrorNote, Kpi, LoadingRows, PresenceBadge, UsageList } from "../ui/kit";
import { MotionItem, PageMotion, StaggerGrid } from "../ui/motion";

const ASSET_BASE = import.meta.env.BASE_URL;
const ORDER: Record<string, number> = { active: 0, idle: 1, online: 2, offline: 3 };

export function sortByPresence(list: ReportEmployee[]): ReportEmployee[] {
  return [...list].sort(
    (a, b) =>
      (ORDER[a.presence_state] ?? 9) - (ORDER[b.presence_state] ?? 9) ||
      b.active_today_s - a.active_today_s ||
      a.display_name.localeCompare(b.display_name),
  );
}

/** Hours worth drawing: the working day at minimum, stretched to cover any
 *  activity before 8:00 or after 18:00 and the current hour. */
export function hourWindow(hours: Array<{ hour: number }>, currentHour: number): [number, number] {
  const seen = hours.map((h) => h.hour);
  const first = Math.min(8, ...seen);
  const last = Math.max(18, currentHour, ...seen);
  return [Math.max(0, first), Math.min(23, last)];
}

export default function Overview() {
  const { t } = useTranslation("app");
  const navigate = useNavigate();
  const { selectedId, selected, loading: bizLoading } = useBusinesses();
  const today = useMemo(() => dayRange(new Date()), []);

  usePageHeader(t("overview.title"), fmtLongDay(today.date));

  const roster = useAsync(
    () => (selectedId ? reportEmployees(selectedId, { from: today.start, to: today.end }) : Promise.resolve({ employees: [] })),
    [selectedId, today.start],
    30_000,
  );
  const team = useAsync(
    () => (selectedId ? reportTeam(selectedId, today.start, Math.max(today.start + 60, elapsedEnd(today))) : Promise.resolve(null)),
    [selectedId, today.start],
    60_000,
  );
  const recordings = useAsync(
    () => (selectedId ? getRecordingSummary(selectedId).catch(() => null) : Promise.resolve(null)),
    [selectedId],
    120_000,
  );

  const people = useMemo(() => sortByPresence(roster.data?.employees ?? []), [roster.data]);
  const counts = useMemo(() => {
    const c = { active: 0, idle: 0, online: 0, offline: 0 };
    for (const p of people) c[p.presence_state in c ? p.presence_state : "offline"] += 1;
    return c;
  }, [people]);

  const totalActive = people.reduce((s, p) => s + p.active_today_s, 0);
  const workedPeople = people.filter((p) => p.active_today_s > 0);
  const avgWorked = workedPeople.length ? totalActive / workedPeople.length : 0;
  const focusValues = people.map((p) => p.focus_pct_today).filter((v): v is number => v !== null && v !== undefined);
  const avgFocus = focusValues.length ? Math.round(focusValues.reduce((a, b) => a + b, 0) / focusValues.length) : null;

  const now = new Date();
  const hourBars: HourBar[] = useMemo(() => {
    const hours = team.data?.hours ?? [];
    const [first, last] = hourWindow(hours, now.getHours());
    const byHour = new Map(hours.map((h) => [h.hour, h.duration_s]));
    const bars: HourBar[] = [];
    for (let h = first; h <= last; h++) {
      const value = byHour.get(h) ?? 0;
      const label = fmtClock(today.start + h * 3600);
      bars.push({ key: h, label, value, tip: t("overview.hourTip", { time: fmtDuration(value) }) });
    }
    return bars;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [team.data, today.start, t]);

  if (!bizLoading && !selectedId) {
    return (
      <PageMotion>
        <Card>
          <Empty
            icon="building"
            title={t("overview.noCompanyTitle")}
            action={
              <Link to="/employees" className="btn btn-primary">
                <Icon name="plus" size={16} />
                {t("overview.createCompany")}
              </Link>
            }
          >
            {t("overview.noCompanyBody")}
          </Empty>
        </Card>
      </PageMotion>
    );
  }

  const workingNow = people.filter(
    (p) => p.presence_state === "active" || p.presence_state === "idle" || p.presence_state === "online",
  );
  const loadingRoster = roster.loading && !roster.data;
  const activePct = people.length ? Math.round(((counts.active + counts.online) / people.length) * 100) : 0;

  return (
    <PageMotion>
      {/* Royal Blue Hero Banner with bespoke 3D visual artwork */}
      <section className="relative overflow-hidden rounded-[26px] bg-gradient-to-br from-[#1E3A8A] via-[#2563EB] to-[#3B5BFF] text-white p-6 sm:p-8 shadow-[0_18px_40px_-14px_rgba(37,99,235,0.45)]">
        {/* Decorative 3D visual on the trailing edge */}
        <img
          src={`${ASSET_BASE}assets/overview-banner.jpg`}
          alt=""
          aria-hidden
          className="pointer-events-none select-none hidden md:block absolute inset-y-0 end-0 w-1/2 h-full object-cover opacity-85 mix-blend-lighten"
        />
        <div
          className="pointer-events-none absolute inset-0 bg-gradient-to-r rtl:bg-gradient-to-l from-[#1E3A8A] via-[#2563EB]/85 to-transparent"
          aria-hidden
        />

        <div className="relative z-10 flex flex-col lg:flex-row lg:items-end justify-between gap-6">
          <div className="flex flex-col gap-2 max-w-2xl">
            <span className="inline-flex items-center gap-2 self-start px-3 py-1 rounded-full bg-white/15 backdrop-blur-md border border-white/20 text-xs font-bold text-blue-50">
              <Icon name="building" size={14} />
              {selected?.name}
            </span>
            <h2 className="text-2xl sm:text-3xl font-extrabold text-white leading-tight mt-1">
              {loadingRoster ? "…" : t("overview.heroTitle", { hours: fmtHours(totalActive) })}
            </h2>
            <p className="text-sm sm:text-base font-medium text-blue-100">
              {t("overview.heroSub", { count: workedPeople.length })}
            </p>
          </div>

          <div className="grid grid-cols-3 gap-3 sm:gap-4 shrink-0">
            <div className="rounded-2xl bg-white/14 backdrop-blur-md border border-white/20 px-4 py-3 text-center min-w-[96px]">
              <strong className="block text-2xl font-extrabold text-white num leading-none">{counts.active}</strong>
              <span className="mt-1.5 inline-flex items-center justify-center gap-1.5 text-xs font-semibold text-blue-50">
                <span className="w-2 h-2 rounded-full bg-emerald-400 dot-pulse-ok" />
                {t("overview.activeNow")}
              </span>
            </div>
            <div className="rounded-2xl bg-white/14 backdrop-blur-md border border-white/20 px-4 py-3 text-center min-w-[96px]">
              <strong className="block text-2xl font-extrabold text-white num leading-none">{counts.idle}</strong>
              <span className="mt-1.5 inline-flex items-center justify-center gap-1.5 text-xs font-semibold text-blue-50">
                <span className="w-2 h-2 rounded-full bg-amber-300" />
                {t("overview.idleNow")}
              </span>
            </div>
            <div className="rounded-2xl bg-white/14 backdrop-blur-md border border-white/20 px-4 py-3 text-center min-w-[96px]">
              <strong className="block text-2xl font-extrabold text-white num leading-none">{counts.offline}</strong>
              <span className="mt-1.5 inline-flex items-center justify-center gap-1.5 text-xs font-semibold text-blue-50">
                <span className="w-2 h-2 rounded-full bg-slate-300/80" />
                {t("overview.offlineNow")}
              </span>
            </div>
          </div>
        </div>
      </section>

      <ErrorNote error={roster.error} onRetry={roster.reload} />

      {/* 4 Colorful Circular-Icon KPI Cards (Image 2 signature) */}
      <StaggerGrid className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <MotionItem>
          <Kpi
            icon="clock"
            tone="blue"
            label={t("overview.kpiAvgWorked")}
            value={fmtDuration(avgWorked)}
            foot={t("overview.kpiAvgWorkedFoot", { count: workedPeople.length })}
            loading={loadingRoster}
          />
        </MotionItem>
        <MotionItem>
          <Kpi
            icon="keyboard"
            tone="violet"
            label={t("overview.kpiKeystrokes")}
            value={fmtCompact(team.data?.input.keystrokes ?? people.reduce((s, p) => s + (p.keystrokes_today ?? 0), 0))}
            foot={t("overview.kpiKeystrokesFoot")}
            loading={team.loading && !team.data}
          />
        </MotionItem>
        <MotionItem>
          <Kpi
            icon="click"
            tone="orange"
            label={t("overview.kpiClicks")}
            value={fmtCompact(team.data?.input.clicks ?? people.reduce((s, p) => s + (p.clicks_today ?? 0), 0))}
            foot={team.data ? t("overview.kpiClicksFoot", { distance: fmtDistance(team.data.input.mouse_px) }) : undefined}
            loading={team.loading && !team.data}
          />
        </MotionItem>
        <MotionItem>
          <Kpi
            icon="target"
            tone="emerald"
            label={t("overview.kpiFocus")}
            value={avgFocus === null ? "—" : `${avgFocus}%`}
            foot={t("overview.kpiFocusFoot")}
            loading={loadingRoster}
          />
        </MotionItem>
      </StaggerGrid>

      {/* Main Analytics Row: Hatched Bar Chart + Donut Team Distribution */}
      <div className="grid gap-5 lg:grid-cols-12">
        <div className="lg:col-span-8">
          <Card
            title={t("overview.hoursTitle")}
            sub={t("overview.hoursSub")}
            icon="barChart"
            iconTone="blue"
            className="h-full"
          >
            {team.error ? (
              <ErrorNote error={team.error} onRetry={team.reload} />
            ) : (
              <HourBars
                bars={hourBars}
                caption={t("overview.hoursTitle")}
                valueLabel={t("overview.activeTime")}
                format={(v) => fmtDuration(v)}
                height={210}
              />
            )}
          </Card>
        </div>

        <div className="lg:col-span-4">
          <Card
            title={t("overview.nowTitle")}
            sub={t("overview.nowSub", { count: workingNow.length })}
            icon="radio"
            iconTone="emerald"
            className="h-full"
            actions={
              <Link to="/live" className="btn btn-primary btn-sm">
                <Icon name="live" size={14} />
                {t("overview.watchLive")}
              </Link>
            }
          >
            {loadingRoster ? (
              <LoadingRows rows={4} />
            ) : people.length === 0 ? (
              <Empty icon="coffee" title={t("overview.nobodyOnline")}>
                {t("overview.nobodyOnlineBody")}
              </Empty>
            ) : (
              <DonutChart
                caption={t("overview.nowTitle")}
                centerValue={`${activePct}%`}
                centerLabel={t("overview.activeNow")}
                segments={[
                  { key: "active", label: t("overview.activeNow"), value: counts.active + counts.online, color: "#3B5BFF" },
                  { key: "idle", label: t("overview.idleNow"), value: counts.idle, color: "#F59E0B" },
                  { key: "offline", label: t("overview.offlineNow"), value: counts.offline, color: "#CBD5E1" },
                ]}
              />
            )}
          </Card>
        </div>
      </div>

      {/* Top Apps, Top Sites, and Active Now List */}
      <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">
        <Card title={t("overview.appsTitle")} sub={t("overview.appsSub")} icon="app" iconTone="blue">
          {team.loading && !team.data ? (
            <LoadingRows rows={5} />
          ) : (
            <UsageList
              items={(team.data?.apps ?? []).map((a) => ({
                key: a.name,
                name: a.name,
                seconds: a.duration_s,
                meta: t("overview.people", { count: a.employees }),
              }))}
              total={(team.data?.apps ?? []).reduce((s, a) => s + a.duration_s, 0)}
              format={fmtDuration}
              limit={6}
              emptyTitle={t("overview.noApps")}
            />
          )}
        </Card>

        <Card title={t("overview.sitesTitle")} sub={t("overview.sitesSub")} icon="globe" iconTone="orange">
          {team.loading && !team.data ? (
            <LoadingRows rows={5} />
          ) : (
            <UsageList
              items={(team.data?.domains ?? []).map((d) => ({
                key: d.name,
                name: d.name,
                seconds: d.duration_s,
                glyph: "globe" as const,
                meta: t("overview.people", { count: d.employees }),
              }))}
              total={(team.data?.domains ?? []).reduce((s, d) => s + d.duration_s, 0)}
              format={fmtDuration}
              limit={6}
              barColor="linear-gradient(90deg, #FF7A1F, #EA580C)"
              emptyTitle={t("overview.noSites")}
            />
          )}
        </Card>

        <Card
          title={t("overview.nowTitle")}
          sub={t("overview.nowSub", { count: workingNow.length })}
          icon="users"
          iconTone="emerald"
        >
          {loadingRoster ? (
            <LoadingRows rows={5} />
          ) : workingNow.length === 0 ? (
            <Empty icon="coffee" title={t("overview.nobodyOnline")}>
              {t("overview.nobodyOnlineBody")}
            </Empty>
          ) : (
            <ul className="flex flex-col gap-2 list-none p-0 m-0">
              {workingNow.slice(0, 6).map((p) => (
                <li key={p.id}>
                  <Link
                    to={`/employees/${p.id}`}
                    className="flex items-center gap-3 p-2.5 rounded-2xl hover:bg-[var(--surface-subtle)] border border-transparent hover:border-[var(--border)] transition-all no-underline hover:no-underline"
                  >
                    <Avatar name={p.display_name} status={p.presence_state} size="sm" />
                    <span className="flex flex-col min-w-0 flex-1">
                      <span className="text-sm font-bold text-[var(--ink)] truncate">{p.display_name}</span>
                      <span className="text-xs font-medium text-[var(--ink-3)] truncate ltr-auto">
                        {p.current_app || t("overview.noApp")}
                      </span>
                    </span>
                    <span className="text-xs font-extrabold text-[var(--brand)] bg-[var(--brand-soft)] px-2.5 py-1 rounded-full num shrink-0">
                      {fmtDuration(p.active_today_s)}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      {/* Team Today Table */}
      <Card
        title={t("overview.teamTitle")}
        sub={t("overview.teamSub", { count: people.length })}
        icon="users"
        iconTone="blue"
        actions={
          <Link to="/employees" className="btn btn-sm">
            {t("overview.allEmployees")}
            <Icon name="chevronRight" size={15} className="flip-rtl" />
          </Link>
        }
      >
        {loadingRoster ? (
          <LoadingRows rows={5} />
        ) : people.length === 0 ? (
          <Empty icon="users" title={t("overview.noEmployees")}>
            {t("overview.noEmployeesBody")}
          </Empty>
        ) : (
          <div className="overflow-x-auto -mx-2 px-2">
            <table className="w-full border-collapse text-start">
              <thead>
                <tr className="border-b border-[var(--border)] text-xs font-bold text-[var(--ink-3)]">
                  <th className="py-3 px-2.5 text-start whitespace-nowrap">{t("table.employee")}</th>
                  <th className="py-3 px-2.5 text-start whitespace-nowrap">{t("table.status")}</th>
                  <th className="py-3 px-2.5 text-start whitespace-nowrap hidden md:table-cell">{t("table.now")}</th>
                  <th className="py-3 px-2.5 text-end whitespace-nowrap">{t("table.worked")}</th>
                  <th className="py-3 px-2.5 text-end whitespace-nowrap hidden xl:table-cell">{t("table.keys")}</th>
                  <th className="py-3 px-2.5 text-end whitespace-nowrap hidden xl:table-cell">{t("table.clicks")}</th>
                  <th className="py-3 px-2.5 text-start whitespace-nowrap hidden md:table-cell">{t("table.focus")}</th>
                  <th className="py-3 px-2.5 text-end whitespace-nowrap hidden sm:table-cell">{t("table.lastSeen")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)] text-sm">
                {people.map((p) => (
                  <tr
                    key={p.id}
                    className="group cursor-pointer hover:bg-[var(--surface-subtle)] transition-colors"
                    onClick={() => navigate(`/employees/${p.id}`)}
                  >
                    <td className="py-3.5 px-2.5">
                      <Link
                        to={`/employees/${p.id}`}
                        className="inline-flex items-center gap-2.5 no-underline hover:no-underline"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <Avatar name={p.display_name} size="sm" status={p.presence_state} />
                        <span className="flex flex-col min-w-0">
                          <span className="font-bold text-[var(--ink)] group-hover:text-[var(--brand)] transition-colors flex items-center gap-1.5 whitespace-nowrap">
                            <span>{p.display_name}</span>
                            {p.role === "owner" ? <Badge tone="blue">{t("table.you")}</Badge> : null}
                          </span>
                          <span className="text-xs text-[var(--ink-3)] ltr truncate max-w-[180px]">{p.email || p.username}</span>
                        </span>
                      </Link>
                    </td>
                    <td className="py-3.5 px-2.5 whitespace-nowrap">
                      <PresenceBadge state={p.presence_state} />
                    </td>
                    <td className="py-3.5 px-2.5 hidden md:table-cell">
                      <span className="block max-w-[160px] truncate font-medium text-[var(--ink-2)] ltr-auto">
                        {p.current_app ?? <span className="text-[var(--ink-4)]">—</span>}
                      </span>
                    </td>
                    <td className="py-3.5 px-2.5 text-end font-extrabold text-[var(--ink)] num whitespace-nowrap">
                      {fmtDuration(p.active_today_s)}
                    </td>
                    <td className="py-3.5 px-2.5 text-end font-semibold text-[var(--ink-2)] num whitespace-nowrap hidden xl:table-cell">
                      {fmtNumber(p.keystrokes_today ?? 0)}
                    </td>
                    <td className="py-3.5 px-2.5 text-end font-semibold text-[var(--ink-2)] num whitespace-nowrap hidden xl:table-cell">
                      {fmtNumber(p.clicks_today ?? 0)}
                    </td>
                    <td className="py-3.5 px-2.5 hidden md:table-cell">
                      {p.focus_pct_today === null ? (
                        <span className="text-[var(--ink-4)]">—</span>
                      ) : (
                        <div className="flex items-center gap-2 min-w-[92px]">
                          <div className="flex-1 h-2 rounded-full bg-[var(--surface-subtle)] border border-[var(--border)] overflow-hidden" aria-hidden>
                            <span
                              className="block h-full rounded-full bg-gradient-to-r from-[#3B5BFF] to-[#2563EB]"
                              style={{ width: `${p.focus_pct_today}%` }}
                            />
                          </div>
                          <span className="text-xs font-bold text-[var(--ink)] num w-8 text-end">{p.focus_pct_today}%</span>
                        </div>
                      )}
                    </td>
                    <td className="py-3.5 px-2.5 text-end text-xs font-medium text-[var(--ink-3)] whitespace-nowrap hidden sm:table-cell">
                      {fmtRelative(p.presence_seen_at ?? p.last_seen)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Screen Recordings Summary */}
      {recordings.data ? (
        <Card
          title={t("overview.videoTitle")}
          sub={t("overview.videoSub", { days: recordings.data.window_days })}
          icon="live"
          iconTone="violet"
        >
          <div className="flex flex-wrap items-center gap-2.5">
            <Badge tone="emerald">
              <Icon name="check" size={14} />
              {t("overview.videoReady", { count: recordings.data.summary.ready })}
            </Badge>
            <Badge tone="blue">
              <span className="dot dot-live" />
              {t("overview.videoRecording", { count: recordings.data.summary.recording })}
            </Badge>
            {recordings.data.summary.failed > 0 ? (
              <Badge tone="rose">
                <Icon name="alert" size={14} />
                {t("overview.videoFailed", { count: recordings.data.summary.failed })}
              </Badge>
            ) : null}
            {recordings.data.summary.last_ready_at ? (
              <Badge tone="slate">
                <Icon name="clock" size={14} />
                {t("overview.videoLast", {
                  when: fmtRelative(Date.parse(recordings.data.summary.last_ready_at) / 1000),
                })}
              </Badge>
            ) : null}
          </div>
        </Card>
      ) : null}
    </PageMotion>
  );
}
