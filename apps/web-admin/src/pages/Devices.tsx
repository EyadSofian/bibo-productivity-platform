import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { listDevices, setDeviceArchived, setDeviceMonitoring } from "../api/endpoints";
import type { Device } from "../api/types";
import { usePageHeader } from "../app/AppShell";
import { useBusinesses } from "../app/useBusinesses";
import { fmtRelative } from "../lib/format";
import { useAsync } from "../lib/useAsync";
import { Icon } from "../ui/Icon";
import { Avatar, Badge, Card, Empty, ErrorNote, LoadingRows, Toggle } from "../ui/kit";
import { PageMotion } from "../ui/motion";

export function isConnected(d: Device, nowMs = Date.now()): boolean {
  return Boolean(d.last_seen_at && nowMs - Date.parse(d.last_seen_at) < 120_000);
}

/** Whether the bubble is on this device's screen, and if not, why. */
function BubbleState({ device }: { device: Device }) {
  const { t } = useTranslation("app");
  const state = device.widget_state;
  if (!state) return <span className="text-xs text-[var(--ink-3)]">{t("devices.bubble.unknown")}</span>;
  const tone = state === "shown" || state === "shown_setup" ? "emerald" : state === "failed" ? "rose" : "slate";
  return <Badge tone={tone}>{t(`devices.bubble.${state}`)}</Badge>;
}

export default function Devices() {
  const { t } = useTranslation("app");
  const { selectedId } = useBusinesses();
  const [showArchived, setShowArchived] = useState(false);
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [overrides, setOverrides] = useState<Map<string, Device>>(new Map());
  const [actionError, setActionError] = useState<unknown>(null);

  const devices = useAsync(
    () => (selectedId ? listDevices(selectedId) : Promise.resolve({ devices: [] })),
    [selectedId],
    60_000,
  );

  const all = useMemo(
    () =>
      (devices.data?.devices ?? []).map((d) => {
        const override = overrides.get(d.id);
        return override ? { ...d, monitoring_enabled: override.monitoring_enabled, deleted_at: override.deleted_at } : d;
      }),
    [devices.data, overrides],
  );
  const active = all.filter((d) => !d.deleted_at);
  const archived = all.filter((d) => d.deleted_at);
  const list = showArchived ? archived : active;
  const connected = active.filter((d) => isConnected(d)).length;
  const offline = active.filter((d) => d.monitoring_enabled && !isConnected(d)).length;

  usePageHeader(t("devices.title"), t("devices.subtitle", { count: active.length, connected }));

  const run = async (id: string, action: () => Promise<{ device: Device }>) => {
    setPending((s) => new Set(s).add(id));
    setActionError(null);
    try {
      const { device } = await action();
      setOverrides((m) => new Map(m).set(id, device));
    } catch (err) {
      setActionError(err);
    } finally {
      setPending((s) => {
        const next = new Set(s);
        next.delete(id);
        return next;
      });
    }
  };

  return (
    <PageMotion>
      {offline > 0 && (
        <div className="alert alert-danger items-center" role="status" aria-live="polite">
          <Icon name="alert" size={18} />
          <span>{t("devices.offlineNotice", { count: offline })}</span>
        </div>
      )}

      <Card
        title={showArchived ? t("devices.archivedTitle") : t("devices.listTitle")}
        sub={t("devices.listSub")}
        icon="monitor"
        iconTone="blue"
        actions={
          archived.length > 0 || showArchived ? (
            <button type="button" className="btn btn-sm" onClick={() => setShowArchived(!showArchived)}>
              <Icon name={showArchived ? "monitor" : "archive"} size={15} />
              {showArchived ? t("devices.showActive") : t("devices.showArchived", { count: archived.length })}
            </button>
          ) : null
        }
      >
        <ErrorNote error={devices.error ?? actionError} onRetry={devices.error ? devices.reload : undefined} />
        {devices.loading && !devices.data ? (
          <LoadingRows rows={5} />
        ) : list.length === 0 ? (
          <Empty icon="monitor" title={showArchived ? t("devices.noArchived") : t("devices.none")}>
            {showArchived ? null : t("devices.noneHint")}
          </Empty>
        ) : (
          <div className="overflow-x-auto -mx-2 px-2">
            <table className="w-full border-collapse text-start">
              <thead>
                <tr className="border-b border-[var(--border)] text-xs font-bold text-[var(--ink-3)]">
                  <th className="py-3 px-3 text-start">{t("devices.device")}</th>
                  <th className="py-3 px-3 text-start">{t("table.employee")}</th>
                  <th className="py-3 px-3 text-start hidden md:table-cell">{t("devices.version")}</th>
                  <th className="py-3 px-3 text-start">{t("devices.connection")}</th>
                  <th className="py-3 px-3 text-start">{t("devices.bubble.title")}</th>
                  <th className="py-3 px-3 text-start">{t("devices.monitoring")}</th>
                  <th className="py-3 px-3 text-end">
                    <span className="sr-only">{t("table.actions")}</span>
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)] text-sm">
                {list.map((d) => {
                  const on = isConnected(d);
                  const busy = pending.has(d.id);
                  return (
                    <tr key={d.id} className="hover:bg-[var(--surface-subtle)] transition-colors">
                      <td className="py-3.5 px-3">
                        <span className="inline-flex items-center gap-3">
                          <span className="w-10 h-10 rounded-xl bg-blue-50 dark:bg-blue-500/15 text-[var(--brand)] flex items-center justify-center shrink-0">
                            <Icon name="laptop" size={18} />
                          </span>
                          <span className="flex flex-col min-w-0">
                            <span className="font-bold text-[var(--ink)] ltr-auto">{d.label || t("devices.unnamed")}</span>
                            <span className="text-xs text-[var(--ink-3)] ltr-auto">{d.os || "—"}</span>
                          </span>
                        </span>
                      </td>
                      <td className="py-3.5 px-3">
                        <span className="inline-flex items-center gap-2.5">
                          <Avatar name={d.user_display_name || "?"} size="sm" />
                          <span className="flex flex-col min-w-0">
                            <span className="font-bold text-[var(--ink)]">{d.user_display_name}</span>
                            <span className="text-xs text-[var(--ink-3)] ltr">{d.user_login}</span>
                          </span>
                        </span>
                      </td>
                      <td className="py-3.5 px-3 hidden md:table-cell">
                        <code className="ltr text-xs font-bold px-2.5 py-1 rounded-lg bg-[var(--surface-subtle)] border border-[var(--border)] text-[var(--ink-2)]">
                          {d.agent_version || "—"}
                        </code>
                      </td>
                      <td className="py-3.5 px-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge tone={on ? "emerald" : "slate"}>
                            <span className={`dot ${on ? "dot-active dot-pulse-ok" : ""}`} />
                            {on ? t("devices.connected") : fmtRelative(d.last_seen_at ? Date.parse(d.last_seen_at) / 1000 : null)}
                          </Badge>
                          {d.recording_state === "recording" ? (
                            <Badge tone="rose">
                              <span className="dot dot-live" />
                              {t("devices.recording")}
                            </Badge>
                          ) : null}
                        </div>
                      </td>
                      <td className="py-3.5 px-3"><BubbleState device={d} /></td>
                      <td className="py-3.5 px-3">
                        {d.deleted_at ? (
                          <span className="text-[var(--ink-4)]">—</span>
                        ) : (
                          <Toggle
                            checked={d.monitoring_enabled}
                            disabled={busy}
                            onChange={(next) => void run(d.id, () => setDeviceMonitoring(d.id, next))}
                            label={<span className="sr-only">{t("devices.monitoringFor", { name: d.label || d.user_display_name })}</span>}
                          />
                        )}
                      </td>
                      <td className="py-3.5 px-3 text-end">
                        <button
                          type="button"
                          className={`btn btn-sm ${d.deleted_at ? "" : "btn-ghost"}`}
                          disabled={busy}
                          onClick={() => void run(d.id, () => setDeviceArchived(d.id, !d.deleted_at))}
                        >
                          <Icon name={d.deleted_at ? "restore" : "archive"} size={15} />
                          <span className="hidden sm:inline">{d.deleted_at ? t("devices.restore") : t("devices.archive")}</span>
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </PageMotion>
  );
}
