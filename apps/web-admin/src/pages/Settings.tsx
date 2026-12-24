import { useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  createMonitoringProfile,
  deleteMonitoringProfile,
  deleteOrganizationItem,
  listBusinessEmployees,
  listDevices,
  listMonitoringProfiles,
  listOrganization,
  saveDepartment,
  saveJobRole,
  updateBusinessSettings,
  updateMonitoringProfile,
} from "../api/endpoints";
import type { Department, MonitoringProfile, MonitoringProfileInput, MonitoringScopeType } from "../api/types";
import { usePageHeader } from "../app/AppShell";
import { useBusinesses } from "../app/useBusinesses";
import { useTheme, type ThemeMode } from "../app/theme";
import { localTimeZone, normalizeTimeZone } from "../lib/timeZone";
import { useAsync } from "../lib/useAsync";
import { Icon, type IconName } from "../ui/Icon";
import { Badge, Card, Dialog, Empty, ErrorNote, LoadingRows, Segmented, Tabs, Toggle } from "../ui/kit";
import { PageMotion } from "../ui/motion";
import { LOCALES } from "../i18n";
import { WidgetSettings } from "./WidgetSettings";

type Tab = "general" | "widget" | "schedules" | "organization";

const API_BASE = (import.meta.env.VITE_API_BASE ?? "").replace(/\/$/, "");

export default function Settings() {
  const { t } = useTranslation("app");
  const [params, setParams] = useSearchParams();
  const tab = (params.get("tab") as Tab) || "general";
  usePageHeader(t("settings.title"), t("settings.subtitle"));

  return (
    <PageMotion>
      <section className="surface-card p-5 sm:p-6">
        <Tabs<Tab>
          value={tab}
          onChange={(v) => setParams({ tab: v }, { replace: true })}
          label={t("settings.title")}
          tabs={[
            { value: "general", label: t("settings.general"), icon: "settings" },
            { value: "widget", label: t("widget.tab"), icon: "bell" },
            { value: "schedules", label: t("settings.schedules"), icon: "calendar" },
            { value: "organization", label: t("settings.organization"), icon: "building" },
          ]}
        />
        {tab === "general" ? <General /> : tab === "widget" ? <WidgetSettings /> : tab === "schedules" ? <Schedules /> : <Organization />}
      </section>
    </PageMotion>
  );
}

/* ---------- general ---------- */

const IDLE_MINUTES = [1, 2, 3, 5, 10, 15];

function General() {
  const { t, i18n } = useTranslation("app");
  const { selected, reload } = useBusinesses();
  const { mode, setMode } = useTheme();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);

  const patch = async (p: Parameters<typeof updateBusinessSettings>[1]) => {
    if (!selected) return;
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      await updateBusinessSettings(selected.id, p);
      await reload();
      setSaved(true);
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const tracked: Array<[IconName, string]> = [
    ["app", t("settings.tracks.apps")],
    ["link", t("settings.tracks.sites")],
    ["clock", t("settings.tracks.time")],
    ["keyboard", t("settings.tracks.keys")],
    ["mouse", t("settings.tracks.mouse")],
    ["live", t("settings.tracks.video")],
  ];

  return (
    <div className="grid gap-5 lg:grid-cols-2">
      {/* Tracking rules */}
      <div className="rounded-2xl bg-[var(--surface-subtle)] border border-[var(--border)] p-5 flex flex-col gap-4">
        <div>
          <h3 className="text-base font-extrabold text-[var(--ink)]">{t("settings.trackingTitle")}</h3>
          <p className="text-xs sm:text-sm text-[var(--ink-3)] mt-0.5">{t("settings.trackingSub")}</p>
        </div>
        <ErrorNote error={error} />
        {saved ? (
          <div className="alert alert-ok">
            <Icon name="checkCircle" size={17} />
            <span>{t("settings.saved")}</span>
          </div>
        ) : null}

        <label className="flex flex-col gap-1.5">
          <span className="text-sm font-bold text-[var(--ink)]">{t("settings.idle")}</span>
          <select
            className="wf-select"
            disabled={!selected || saving}
            value={selected ? Math.round(selected.idle_threshold_s / 60) : 5}
            onChange={(e) => void patch({ idle_threshold_s: Number(e.target.value) * 60 })}
          >
            {IDLE_MINUTES.map((m) => (
              <option key={m} value={m}>
                {t("settings.minutes", { count: m })}
              </option>
            ))}
          </select>
          <span className="text-xs text-[var(--ink-3)]">{t("settings.idleHint")}</span>
        </label>

        <div className="pt-2">
          <Toggle
            checked={selected?.allow_employee_override ?? false}
            disabled={!selected || saving}
            onChange={(v) => void patch({ allow_employee_override: v })}
            label={
              <span className="flex flex-col">
                <span className="font-bold text-[var(--ink)]">{t("settings.override")}</span>
                <span className="text-xs text-[var(--ink-3)] font-normal">{t("settings.overrideHint")}</span>
              </span>
            }
          />
        </div>
      </div>

      {/* Appearance */}
      <div className="rounded-2xl bg-[var(--surface-subtle)] border border-[var(--border)] p-5 flex flex-col gap-5">
        <h3 className="text-base font-extrabold text-[var(--ink)]">{t("settings.appearance")}</h3>
        <div className="flex flex-col gap-2">
          <span className="text-sm font-bold text-[var(--ink)]">{t("settings.language")}</span>
          <div>
            <Segmented
              value={i18n.resolvedLanguage === "en" ? "en" : "ar"}
              onChange={(v) => void i18n.changeLanguage(v)}
              label={t("settings.language")}
              options={LOCALES.map((l) => ({ value: l.code, label: l.label }))}
            />
          </div>
        </div>
        <div className="flex flex-col gap-2">
          <span className="text-sm font-bold text-[var(--ink)]">{t("settings.theme")}</span>
          <div>
            <Segmented<ThemeMode>
              value={mode}
              onChange={setMode}
              label={t("settings.theme")}
              options={[
                { value: "light", label: t("settings.light") },
                { value: "dark", label: t("settings.dark") },
                { value: "system", label: t("settings.system") },
              ]}
            />
          </div>
        </div>
      </div>

      {/* Desktop Agent Downloads & Capabilities */}
      <div className="rounded-2xl bg-[var(--surface-subtle)] border border-[var(--border)] p-5 flex flex-col gap-4 lg:col-span-2">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h3 className="text-base font-extrabold text-[var(--ink)]">{t("settings.agentTitle")}</h3>
            <p className="text-xs sm:text-sm text-[var(--ink-3)] mt-0.5">{t("settings.agentSub")}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <a className="btn btn-primary btn-sm" href={`${API_BASE}/download/BiBoTracking-Windows-x64-Setup.exe`}>
              <Icon name="download" size={15} />
              {t("settings.downloadWindows")}
            </a>
            <a className="btn btn-sm" href={`${API_BASE}/download/EmployeeTracker-macOS.dmg`}>
              <Icon name="download" size={15} />
              {t("settings.downloadMac")}
            </a>
          </div>
        </div>

        <ul className="grid sm:grid-cols-2 lg:grid-cols-3 gap-2.5 list-none p-0 m-0">
          {tracked.map(([icon, label]) => (
            <li
              key={label}
              className="flex items-center gap-3 p-3 rounded-xl bg-[var(--surface)] border border-[var(--border)] text-sm font-semibold text-[var(--ink)]"
            >
              <span className="w-8 h-8 rounded-lg bg-blue-50 dark:bg-blue-500/15 text-[var(--brand)] flex items-center justify-center shrink-0">
                <Icon name={icon} size={16} />
              </span>
              <span className="leading-snug">{label}</span>
            </li>
          ))}
        </ul>

        <div className="alert">
          <Icon name="shield" size={18} className="text-emerald-600 dark:text-emerald-400" />
          <span>{t("settings.never")}</span>
        </div>
      </div>
    </div>
  );
}

/* ---------- monitoring schedules ---------- */

const CHANNELS = ["applications", "websites", "keystrokes", "screen", "recording"] as const;
type Channel = (typeof CHANNELS)[number];
const CHANNEL_ICON: Record<Channel, IconName> = {
  applications: "app",
  websites: "link",
  keystrokes: "keyboard",
  screen: "live",
  recording: "play",
};

type Rule = { enabled: boolean; days: number[]; start: string; end: string };
type Draft = {
  id: string | null;
  name: string;
  scope: string;
  timezone: string;
  rules: Record<Channel, Rule>;
  parentId: string | null;
  isPrivate: boolean;
  description: string;
};

const WEEK = [6, 7, 1, 2, 3, 4, 5];
const minuteToTime = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const timeToMinute = (v: string) => {
  const [h, m] = v.split(":").map(Number);
  return h * 60 + m;
};

const defaultRule = (enabled = true): Rule => ({ enabled, days: [7, 1, 2, 3, 4], start: "09:00", end: "17:00" });

function blankDraft(businessId: string): Draft {
  return {
    id: null,
    name: "",
    scope: `business:${businessId}`,
    timezone: localTimeZone(),
    rules: Object.fromEntries(CHANNELS.map((c) => [c, defaultRule(c !== "recording")])) as Draft["rules"],
    parentId: null,
    isPrivate: false,
    description: "",
  };
}

export function draftFromProfile(p: MonitoringProfile): Draft {
  const rules = Object.fromEntries(
    CHANNELS.map((c) => {
      const d = p.details.find((x) => x.tracking_key === c);
      return [
        c,
        d
          ? { enabled: d.tracking_val === true, days: [...d.days_of_week], start: minuteToTime(d.start_minute), end: minuteToTime(d.end_minute) }
          : defaultRule(c !== "recording"),
      ];
    }),
  ) as Draft["rules"];
  const a = p.assignments[0];
  return {
    id: p.id,
    name: p.name,
    scope: a ? `${a.scope_type}:${a.scope_id}` : "",
    timezone: p.details[0]?.timezone ?? localTimeZone(),
    rules,
    parentId: p.parent_id,
    isPrivate: p.private,
    description: p.description,
  };
}

export function inputFromDraft(draft: Draft, businessId: string): MonitoringProfileInput {
  const [scopeType, scopeId] = draft.scope.split(":", 2);
  const tz = normalizeTimeZone(draft.timezone);
  return {
    business_id: businessId,
    name: draft.name.trim(),
    description: draft.description,
    parent_id: draft.parentId,
    private: draft.isPrivate,
    details: CHANNELS.map((c) => ({
      tracking_key: c,
      tracking_val: draft.rules[c].enabled,
      days_of_week: [...draft.rules[c].days].sort((a, b) => a - b),
      start_minute: timeToMinute(draft.rules[c].start),
      end_minute: timeToMinute(draft.rules[c].end) || 1440,
      timezone: tz,
    })),
    assignments: scopeType && scopeId ? [{ scope_type: scopeType as MonitoringScopeType, scope_id: scopeId }] : [],
  };
}

function Schedules() {
  const { t } = useTranslation("app");
  const { selectedId } = useBusinesses();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const data = useAsync(async () => {
    if (!selectedId) return null;
    const [profiles, org, employees, devices] = await Promise.all([
      listMonitoringProfiles(selectedId),
      listOrganization(selectedId),
      listBusinessEmployees(selectedId),
      listDevices(selectedId),
    ]);
    return {
      profiles: profiles.profiles,
      departments: org.departments,
      employees: employees.employees,
      devices: devices.devices.filter((d) => !d.deleted_at),
    };
  }, [selectedId]);

  const scopeLabel = (scope: MonitoringProfile["assignments"][number] | undefined) => {
    if (!scope) return t("schedules.unassigned");
    const d = data.data;
    switch (scope.scope_type) {
      case "business":
        return t("schedules.wholeCompany");
      case "department":
        return d?.departments.find((x) => x.id === scope.scope_id)?.name ?? t("schedules.department");
      case "employee":
        return d?.employees.find((x) => x.id === scope.scope_id)?.display_name ?? t("schedules.employee");
      case "device":
        return d?.devices.find((x) => x.id === scope.scope_id)?.label ?? t("schedules.device");
    }
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft || !selectedId) return;
    setBusy(true);
    setError(null);
    try {
      const input = inputFromDraft(draft, selectedId);
      if (draft.id) await updateMonitoringProfile(draft.id, input);
      else await createMonitoringProfile(input);
      setDraft(null);
      data.reload();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (id: string) => {
    if (!window.confirm(t("schedules.confirmDelete"))) return;
    try {
      await deleteMonitoringProfile(id);
      data.reload();
    } catch (err) {
      setError(err);
    }
  };

  const setRule = (c: Channel, patch: Partial<Rule>) =>
    setDraft((d) => (d ? { ...d, rules: { ...d.rules, [c]: { ...d.rules[c], ...patch } } } : d));

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm font-medium text-[var(--ink-3)] flex-1">{t("schedules.intro")}</p>
        <button
          type="button"
          className="btn btn-primary btn-sm"
          disabled={!selectedId}
          onClick={() => selectedId && setDraft(blankDraft(selectedId))}
        >
          <Icon name="plus" size={16} />
          {t("schedules.new")}
        </button>
      </div>

      <ErrorNote error={data.error ?? (draft ? null : error)} onRetry={data.error ? data.reload : undefined} />

      {data.loading && !data.data ? (
        <LoadingRows rows={3} />
      ) : (data.data?.profiles.length ?? 0) === 0 ? (
        <Empty icon="calendar" title={t("schedules.none")}>
          {t("schedules.noneHint")}
        </Empty>
      ) : (
        <ul className="flex flex-col gap-3 list-none p-0 m-0">
          {data.data!.profiles.map((p) => (
            <li
              key={p.id}
              className="flex flex-wrap items-center gap-3.5 p-4 rounded-2xl bg-[var(--surface-subtle)] border border-[var(--border)]"
            >
              <span className="w-10 h-10 rounded-xl bg-blue-50 dark:bg-blue-500/15 text-[var(--brand)] flex items-center justify-center shrink-0">
                <Icon name="calendar" size={18} />
              </span>
              <span className="flex flex-col min-w-0 flex-1">
                <span className="font-bold text-[var(--ink)]">{p.name}</span>
                <span className="text-xs font-medium text-[var(--ink-3)]">{scopeLabel(p.assignments[0])}</span>
              </span>
              <span className="hidden md:flex flex-wrap items-center gap-1.5">
                {p.details.map((d) => (
                  <Badge
                    key={d.tracking_key}
                    tone={d.tracking_val === true ? "blue" : "slate"}
                    title={t(`schedules.channel.${d.tracking_key}`, { defaultValue: d.tracking_key })}
                  >
                    <Icon name={CHANNEL_ICON[d.tracking_key as Channel] ?? "info"} size={13} />
                    {d.tracking_val === true ? (
                      <bdi dir="ltr">{`${minuteToTime(d.start_minute)}–${minuteToTime(d.end_minute)}`}</bdi>
                    ) : (
                      t("schedules.off")
                    )}
                  </Badge>
                ))}
              </span>
              <div className="flex items-center gap-1.5">
                <button type="button" className="btn btn-sm" onClick={() => setDraft(draftFromProfile(p))}>
                  <Icon name="edit" size={14} />
                  <span className="hidden sm:inline">{t("schedules.edit")}</span>
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm btn-icon hover:text-rose-600"
                  onClick={() => void remove(p.id)}
                  aria-label={t("schedules.delete")}
                >
                  <Icon name="trash" size={15} />
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      <Dialog
        open={draft !== null}
        onClose={() => setDraft(null)}
        title={draft?.id ? t("schedules.editTitle") : t("schedules.newTitle")}
        wide
      >
        {draft ? (
          <form className="flex flex-col gap-4" onSubmit={save}>
            <ErrorNote error={error} />
            <div className="grid sm:grid-cols-2 gap-4">
              <label className="flex flex-col gap-1.5">
                <span className="text-sm font-bold text-[var(--ink)]">{t("schedules.name")}</span>
                <input
                  className="wf-input"
                  required
                  dir="auto"
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                />
              </label>
              <label className="flex flex-col gap-1.5">
                <span className="text-sm font-bold text-[var(--ink)]">{t("schedules.appliesTo")}</span>
                <select
                  className="wf-select"
                  value={draft.scope}
                  onChange={(e) => setDraft({ ...draft, scope: e.target.value })}
                >
                  <option value={`business:${selectedId}`}>{t("schedules.wholeCompany")}</option>
                  {(data.data?.departments ?? []).length ? (
                    <optgroup label={t("schedules.departments")}>
                      {data.data!.departments.map((d: Department) => (
                        <option key={d.id} value={`department:${d.id}`}>
                          {d.name}
                        </option>
                      ))}
                    </optgroup>
                  ) : null}
                  <optgroup label={t("schedules.employees")}>
                    {(data.data?.employees ?? []).map((e) => (
                      <option key={e.id} value={`employee:${e.id}`}>
                        {e.display_name}
                      </option>
                    ))}
                  </optgroup>
                  {(data.data?.devices ?? []).length ? (
                    <optgroup label={t("schedules.devices")}>
                      {data.data!.devices.map((d) => (
                        <option key={d.id} value={`device:${d.id}`}>
                          {d.label || d.user_display_name}
                        </option>
                      ))}
                    </optgroup>
                  ) : null}
                </select>
              </label>
            </div>

            <label className="flex flex-col gap-1.5">
              <span className="text-sm font-bold text-[var(--ink)]">{t("schedules.timezone")}</span>
              <input
                className="wf-input ltr"
                value={draft.timezone}
                onChange={(e) => setDraft({ ...draft, timezone: e.target.value })}
                list="tz-list"
              />
              <datalist id="tz-list">
                {["Africa/Cairo", "Asia/Riyadh", "Asia/Dubai", "Asia/Amman", "Asia/Kuwait", "Asia/Qatar", "Europe/London", "UTC"].map((z) => (
                  <option key={z} value={z} />
                ))}
              </datalist>
            </label>

            <div className="flex flex-col gap-3">
              {CHANNELS.map((c) => {
                const r = draft.rules[c];
                return (
                  <div
                    key={c}
                    className={`rounded-2xl border p-4 flex flex-col gap-3 transition-opacity ${
                      r.enabled
                        ? "bg-[var(--surface-subtle)] border-[var(--border)]"
                        : "bg-[var(--surface-subtle)]/50 border-[var(--border)] opacity-70"
                    }`}
                  >
                    <Toggle
                      checked={r.enabled}
                      onChange={(v) => setRule(c, { enabled: v })}
                      label={
                        <span className="inline-flex items-center gap-2 font-bold text-[var(--ink)]">
                          <Icon name={CHANNEL_ICON[c]} size={16} className="text-[var(--brand)]" />
                          {t(`schedules.channel.${c}`)}
                        </span>
                      }
                    />
                    {r.enabled ? (
                      <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-[var(--border)]">
                        <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("schedules.days")}>
                          {WEEK.map((day) => {
                            const on = r.days.includes(day);
                            return (
                              <button
                                key={day}
                                type="button"
                                aria-pressed={on}
                                onClick={() => setRule(c, { days: on ? r.days.filter((x) => x !== day) : [...r.days, day] })}
                                className={`px-2.5 py-1.5 rounded-lg text-xs font-bold border transition-all ${
                                  on
                                    ? "bg-[var(--brand)] text-white border-transparent shadow-xs"
                                    : "bg-[var(--surface)] text-[var(--ink-2)] border-[var(--border)] hover:border-[var(--brand-200)]"
                                }`}
                              >
                                {t(`schedules.day.${day}`)}
                              </button>
                            );
                          })}
                        </div>
                        <div className="flex items-center gap-2" dir="ltr">
                          <input
                            className="wf-input min-h-[36px] py-1 px-2.5 w-auto text-xs font-bold"
                            type="time"
                            aria-label={t("schedules.from")}
                            value={r.start}
                            onChange={(e) => setRule(c, { start: e.target.value })}
                          />
                          <span className="text-[var(--ink-3)] font-bold">→</span>
                          <input
                            className="wf-input min-h-[36px] py-1 px-2.5 w-auto text-xs font-bold"
                            type="time"
                            aria-label={t("schedules.to")}
                            value={r.end}
                            onChange={(e) => setRule(c, { end: e.target.value })}
                          />
                        </div>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button type="button" className="btn btn-ghost" onClick={() => setDraft(null)}>
                {t("actions.cancel", { ns: "common" })}
              </button>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? t("actions.saving", { ns: "common" }) : t("actions.save", { ns: "common" })}
              </button>
            </div>
          </form>
        ) : null}
      </Dialog>
    </div>
  );
}

/* ---------- departments & roles ---------- */

function Organization() {
  const { t } = useTranslation("app");
  const { selectedId } = useBusinesses();
  const org = useAsync(
    () => (selectedId ? listOrganization(selectedId) : Promise.resolve({ departments: [], job_roles: [] })),
    [selectedId],
  );
  const [editing, setEditing] = useState<{ kind: "department" | "job_role"; id: string | null; name: string; description: string } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!editing || !selectedId) return;
    setBusy(true);
    setError(null);
    try {
      const input = { business_id: selectedId, name: editing.name.trim(), description: editing.description.trim() };
      if (editing.kind === "department") await saveDepartment(editing.id, input);
      else await saveJobRole(editing.id, input);
      setEditing(null);
      org.reload();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (kind: "department" | "job_role", id: string) => {
    if (!window.confirm(t("org.confirmDelete"))) return;
    try {
      await deleteOrganizationItem(kind, id);
      org.reload();
    } catch (err) {
      setError(err);
    }
  };

  const column = (kind: "department" | "job_role", items: Department[]) => (
    <Card
      title={kind === "department" ? t("org.departments") : t("org.roles")}
      sub={t("org.count", { count: items.length })}
      icon={kind === "department" ? "building" : "user"}
      iconTone={kind === "department" ? "blue" : "violet"}
      actions={
        <button type="button" className="btn btn-sm" onClick={() => setEditing({ kind, id: null, name: "", description: "" })}>
          <Icon name="plus" size={15} />
          {t("org.add")}
        </button>
      }
    >
      {items.length === 0 ? (
        <Empty
          icon={kind === "department" ? "building" : "user"}
          title={kind === "department" ? t("org.noDepartments") : t("org.noRoles")}
        />
      ) : (
        <ul className="flex flex-col gap-2.5 list-none p-0 m-0">
          {items.map((item) => (
            <li
              key={item.id}
              className="flex items-center gap-3 p-3.5 rounded-2xl bg-[var(--surface-subtle)] border border-[var(--border)]"
            >
              <span className="flex flex-col min-w-0 flex-1">
                <span className="font-bold text-sm text-[var(--ink)]">{item.name}</span>
                {item.description ? <span className="text-xs text-[var(--ink-3)] mt-0.5">{item.description}</span> : null}
              </span>
              <button
                type="button"
                className="btn btn-ghost btn-sm btn-icon"
                aria-label={t("org.edit")}
                onClick={() => setEditing({ kind, id: item.id, name: item.name, description: item.description })}
              >
                <Icon name="edit" size={15} />
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm btn-icon hover:text-rose-600"
                aria-label={t("org.delete")}
                onClick={() => void remove(kind, item.id)}
              >
                <Icon name="trash" size={15} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );

  return (
    <div className="flex flex-col gap-4">
      <p className="text-sm font-medium text-[var(--ink-3)]">{t("org.intro")}</p>
      <ErrorNote error={org.error ?? (editing ? null : error)} onRetry={org.error ? org.reload : undefined} />
      {org.loading && !org.data ? (
        <LoadingRows rows={3} />
      ) : (
        <div className="grid gap-5 lg:grid-cols-2">
          {column("department", org.data?.departments ?? [])}
          {column("job_role", org.data?.job_roles ?? [])}
        </div>
      )}

      <Dialog
        open={editing !== null}
        onClose={() => setEditing(null)}
        title={
          editing?.kind === "department"
            ? editing.id
              ? t("org.editDepartment")
              : t("org.newDepartment")
            : editing?.id
              ? t("org.editRole")
              : t("org.newRole")
        }
      >
        {editing ? (
          <form className="flex flex-col gap-4" onSubmit={save}>
            <ErrorNote error={error} />
            <label className="flex flex-col gap-1.5">
              <span className="text-sm font-bold text-[var(--ink)]">{t("org.name")}</span>
              <input
                className="wf-input"
                required
                dir="auto"
                value={editing.name}
                onChange={(e) => setEditing({ ...editing, name: e.target.value })}
              />
            </label>
            <label className="flex flex-col gap-1.5">
              <span className="text-sm font-bold text-[var(--ink)]">{t("org.description")}</span>
              <textarea
                className="wf-textarea"
                dir="auto"
                value={editing.description}
                onChange={(e) => setEditing({ ...editing, description: e.target.value })}
              />
            </label>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button type="button" className="btn btn-ghost" onClick={() => setEditing(null)}>
                {t("actions.cancel", { ns: "common" })}
              </button>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? t("actions.saving", { ns: "common" }) : t("actions.save", { ns: "common" })}
              </button>
            </div>
          </form>
        ) : null}
      </Dialog>
    </div>
  );
}
