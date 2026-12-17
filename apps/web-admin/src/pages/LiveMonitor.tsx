import { lazy, Suspense, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { reportEmployees } from "../api/endpoints";
import type { ReportEmployee } from "../api/types";
import { usePageHeader } from "../app/AppShell";
import { useBusinesses } from "../app/useBusinesses";
import { localDayWindow } from "../lib/day";
import { fmtDuration, fmtRelative } from "../lib/format";
import { useAsync } from "../lib/useAsync";
import { Icon } from "../ui/Icon";
import { Avatar, Badge, Card, Empty, ErrorNote, LoadingRows, PresenceBadge, Segmented } from "../ui/kit";
import { MotionItem, PageMotion, StaggerGrid } from "../ui/motion";
import { sortByPresence } from "./Overview";

const DeviceLiveVideo = lazy(() => import("../components/LivePlayer/DeviceLiveVideo"));

type Filter = "online" | "all";

/**
 * Live monitor: who is at their device right now, and their screen on demand
 * via WebRTC video stream.
 */
export default function LiveMonitor() {
  const { t } = useTranslation("app");
  const { selectedId } = useBusinesses();
  const [filter, setFilter] = useState<Filter>("online");
  const [watching, setWatching] = useState<ReportEmployee | null>(null);

  usePageHeader(t("live.title"), t("live.subtitle"));

  const roster = useAsync(
    () => (selectedId ? reportEmployees(selectedId, localDayWindow()) : Promise.resolve({ employees: [] })),
    [selectedId],
    15_000,
  );

  const people = useMemo(() => sortByPresence(roster.data?.employees ?? []), [roster.data]);
  const online = people.filter((p) => p.presence_state !== "offline");
  const shown = filter === "online" ? online : people;
  const stage = watching ? people.find((p) => p.id === watching.id) ?? watching : null;

  return (
    <PageMotion>
      {stage && stage.device_id ? (
        <section
          className="surface-card p-5 sm:p-6 border-blue-200 dark:border-blue-500/30 shadow-[0_14px_34px_-12px_rgba(37,99,235,0.22)] flex flex-col gap-4"
          aria-label={t("live.stage")}
        >
          <div className="flex flex-wrap items-center justify-between gap-4 pb-3 border-b border-[var(--border)]">
            <div className="flex items-center gap-3.5 min-w-0">
              <Avatar name={stage.display_name} status={stage.presence_state} size="lg" />
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-lg font-extrabold text-[var(--ink)] truncate">{stage.display_name}</span>
                  <Badge tone="rose">
                    <span className="dot dot-live" />
                    LIVE
                  </Badge>
                </div>
                <span className="block text-sm font-medium text-[var(--ink-3)] truncate ltr-auto mt-0.5">
                  {stage.current_app ?? t("overview.noApp")}
                </span>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <Link to={`/employees/${stage.id}`} className="btn btn-sm">
                <Icon name="arrowUpRight" size={15} />
                {t("live.openDay")}
              </Link>
              <button
                type="button"
                className="btn btn-ghost btn-sm btn-icon"
                onClick={() => setWatching(null)}
                aria-label={t("live.close")}
              >
                <Icon name="x" size={17} />
              </button>
            </div>
          </div>

          <Suspense fallback={<div className="py-16 flex justify-center"><span className="spinner" /></div>}>
            <DeviceLiveVideo
              key={stage.device_id}
              deviceId={stage.device_id}
              online={stage.presence_state !== "offline"}
              autoStart
            />
          </Suspense>
        </section>
      ) : null}

      <Card
        title={t("live.peopleTitle")}
        sub={t("live.peopleSub", { online: online.length, total: people.length })}
        icon="radio"
        iconTone="rose"
        actions={
          <Segmented<Filter>
            value={filter}
            onChange={setFilter}
            label={t("live.filter")}
            options={[
              { value: "online", label: t("live.onlineOnly") },
              { value: "all", label: t("live.everyone") },
            ]}
          />
        }
      >
        <ErrorNote error={roster.error} onRetry={roster.reload} />
        {roster.loading && !roster.data ? (
          <LoadingRows rows={4} />
        ) : shown.length === 0 ? (
          <Empty icon="wifiOff" title={t("live.nobody")}>
            {t("live.nobodyHint")}
          </Empty>
        ) : (
          <StaggerGrid className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {shown.map((p) => {
              const canWatch = p.presence_state !== "offline" && Boolean(p.device_id);
              const isOn = stage?.id === p.id;
              return (
                <MotionItem key={p.id}>
                  <article
                    className={`rounded-2xl p-4 border flex flex-col gap-3.5 h-full transition-all ${
                      isOn
                        ? "bg-blue-50/70 dark:bg-blue-500/12 border-[var(--brand)] ring-2 ring-[var(--brand)]/20"
                        : canWatch
                          ? "bg-[var(--surface-subtle)] border-[var(--border)] hover:border-[var(--brand-200)] hover:bg-[var(--surface)] hover:shadow-md"
                          : "bg-[var(--surface-subtle)]/70 border-[var(--border)] opacity-75"
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <Avatar name={p.display_name} status={p.presence_state} />
                      <div className="min-w-0 flex-1">
                        <Link
                          to={`/employees/${p.id}`}
                          className="block text-sm font-extrabold text-[var(--ink)] hover:text-[var(--brand)] truncate no-underline hover:underline"
                        >
                          {p.display_name}
                        </Link>
                        <span className="block text-xs font-medium text-[var(--ink-3)] mt-0.5">
                          {canWatch ? t("live.workedToday", { time: fmtDuration(p.active_today_s) }) : fmtRelative(p.last_seen)}
                        </span>
                      </div>
                    </div>

                    <div>
                      <PresenceBadge state={p.presence_state} />
                    </div>

                    <div className="flex items-center gap-2 px-3 py-2 rounded-xl bg-[var(--surface)] border border-[var(--border)] text-xs font-semibold text-[var(--ink-2)]">
                      <Icon name="app" size={14} className="text-[var(--brand)] shrink-0" />
                      <span className="truncate ltr-auto">
                        {p.current_window_title || p.current_app || t("live.noWindow")}
                      </span>
                    </div>

                    <button
                      type="button"
                      className={`btn btn-sm btn-block mt-auto ${isOn ? "btn-danger" : "btn-primary"}`}
                      disabled={!canWatch}
                      onClick={() => {
                        setWatching(isOn ? null : p);
                        if (!isOn) window.scrollTo({ top: 0, behavior: "smooth" });
                      }}
                    >
                      <Icon name={isOn ? "stop" : "live"} size={15} />
                      {isOn ? t("live.stopWatching") : canWatch ? t("live.watch") : t("live.offline")}
                    </button>
                  </article>
                </MotionItem>
              );
            })}
          </StaggerGrid>
        )}
      </Card>
    </PageMotion>
  );
}
