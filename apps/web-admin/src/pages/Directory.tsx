import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiError } from "../api/types";
import {
  createConnector,
  getAuthSettings,
  getLdap,
  getOverview,
  linkIdentity,
  listConnectors,
  listDirectoryUsers,
  provisionIdentity,
  putAuthSettings,
  putLdap,
  runSync,
  setMemberStatus,
  testLdap,
  type AuthMode,
  type AuthSettings,
  type LdapConnection,
  type SyncOutcome,
  type TestResult,
} from "../api/enterprise";
import { usePageHeader } from "../app/AppShell";
import { useBusinesses } from "../app/useBusinesses";
import { fmtRelative } from "../lib/format";
import { useAsync } from "../lib/useAsync";
import { Icon } from "../ui/Icon";
import { Badge, Card, Empty, ErrorNote as KitErrorNote, LoadingRows, Segmented, Toggle } from "../ui/kit";
import { PageMotion } from "../ui/motion";

function ErrorNote({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 401) {
    return (
      <div className="alert alert-danger" role="alert">
        <Icon name="alert" size={18} />
        <span className="flex-1">{error.message}</span>
      </div>
    );
  }
  return <KitErrorNote error={error} onRetry={onRetry} />;
}

export default function Directory() {
  const { t } = useTranslation("app");
  const { selectedId } = useBusinesses();
  usePageHeader(t("directory.title"), t("directory.subtitle"));

  const overview = useAsync(
    () => (selectedId ? getOverview(selectedId) : Promise.resolve(null)),
    [selectedId],
    60_000,
  );

  if (!selectedId) return null;
  if (overview.error instanceof ApiError && overview.error.status === 404) {
    return (
      <PageMotion>
        <Card>
          <Empty icon="lock" title={t("directory.disabledTitle")}>
            {t("directory.disabledHint")}
          </Empty>
        </Card>
      </PageMotion>
    );
  }

  const o = overview.data?.overview;
  return (
    <PageMotion>
      <ErrorNote error={overview.error} onRetry={overview.reload} />

      {o ? (
        <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-6 gap-3.5">
          <Stat label={t("directory.statMode")} value={t(`directory.mode.${o.auth_mode}`)} />
          <Stat
            label={t("directory.statConnection")}
            value={
              !o.ldap_configured
                ? t("directory.notConfigured")
                : o.last_test_ok
                  ? t("directory.healthy")
                  : t("directory.needsAttention")
            }
            tone={o.ldap_configured ? (o.last_test_ok ? "ok" : "warn") : undefined}
          />
          <Stat
            label={t("directory.statLastSync")}
            value={o.last_sync_at ? fmtRelative(Date.parse(o.last_sync_at) / 1000) : t("directory.never")}
          />
          <Stat label={t("directory.statEmployees")} value={String(o.active_employees)} />
          <Stat
            label={t("directory.statPending")}
            value={String(o.pending_links)}
            tone={o.pending_links > 0 ? "warn" : undefined}
          />
          <Stat label={t("directory.statFailures")} value={String(o.auth_failures_24h)} />
        </div>
      ) : null}

      {overview.data && !overview.data.secret_storage_configured ? (
        <div className="alert alert-warn" role="alert">
          <Icon name="alert" size={18} />
          <span>{t("directory.noSecretKey")}</span>
        </div>
      ) : null}

      <ConnectionCard biz={selectedId} onChanged={overview.reload} />
      <SignInCard biz={selectedId} onChanged={overview.reload} />
      <UsersCard biz={selectedId} onChanged={overview.reload} />
    </PageMotion>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: "ok" | "warn" }) {
  return (
    <div className="surface-card p-4 flex flex-col gap-1">
      <span className="text-xs font-bold text-[var(--ink-3)]">{label}</span>
      <span
        className={`text-base font-extrabold num ${
          tone === "ok"
            ? "text-emerald-600 dark:text-emerald-400"
            : tone === "warn"
              ? "text-amber-600 dark:text-amber-400"
              : "text-[var(--ink)]"
        }`}
      >
        {value}
      </span>
    </div>
  );
}

const TEST_KINDS = ["connection", "service_bind", "user_search", "group_search", "mapping"] as const;

function ConnectionCard({ biz, onChanged }: { biz: string; onChanged: () => void }) {
  const { t } = useTranslation("app");
  const loaded = useAsync(() => getLdap(biz), [biz]);
  const connectors = useAsync(() => listConnectors(biz), [biz]);
  const [form, setForm] = useState<LdapConnection | null>(null);
  const [groupsText, setGroupsText] = useState("");
  const [password, setPassword] = useState("");
  const [advanced, setAdvanced] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [testUser, setTestUser] = useState("");
  const [testing, setTesting] = useState<string | null>(null);
  const [result, setResult] = useState<TestResult | null>(null);
  const [newSecret, setNewSecret] = useState<{ secret: string; backend: string } | null>(null);

  useEffect(() => {
    if (!loaded.data) return;
    const c = loaded.data.connection ?? loaded.data.defaults;
    setForm(c);
    setGroupsText((c.allowed_groups ?? []).join("\n"));
  }, [loaded.data]);

  if (loaded.loading && !form) {
    return (
      <Card title={t("directory.connTitle")} icon="building" iconTone="blue">
        <LoadingRows rows={4} />
      </Card>
    );
  }
  if (!form) {
    return (
      <Card title={t("directory.connTitle")} icon="building" iconTone="blue">
        <ErrorNote error={loaded.error} onRetry={loaded.reload} />
      </Card>
    );
  }

  const set = <K extends keyof LdapConnection>(k: K, v: LdapConnection[K]) => {
    setSaved(false);
    setForm({ ...form, [k]: v });
  };
  const text = (k: keyof LdapConnection, label: string, hint?: string, placeholder?: string) => (
    <label className="flex flex-col gap-1.5">
      <span className="text-sm font-bold text-[var(--ink)]">{label}</span>
      <input
        className="wf-input"
        dir="ltr"
        value={String(form[k] ?? "")}
        placeholder={placeholder}
        onChange={(e) => set(k, e.target.value as never)}
      />
      {hint ? <span className="text-xs text-[var(--ink-3)]">{hint}</span> : null}
    </label>
  );

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const allowed = groupsText.split("\n").map((s) => s.trim()).filter(Boolean);
      const res = await putLdap(biz, {
        ...form,
        allowed_groups: allowed,
        port: Number(form.port),
        sync_interval_minutes: Number(form.sync_interval_minutes),
        bind_password: password ? password : null,
      });
      setForm(res.connection);
      setPassword("");
      setSaved(true);
      onChanged();
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  const runTest = async (kind: string) => {
    setTesting(kind);
    setResult(null);
    setError(null);
    try {
      const res = await testLdap(biz, kind, testUser.trim());
      setResult(res.result);
      onChanged();
      void loaded.reload();
    } catch (err) {
      setError(err);
    } finally {
      setTesting(null);
    }
  };

  const newConnector = async () => {
    setError(null);
    try {
      const res = await createConnector(biz, "Office connector");
      setNewSecret({ secret: res.secret, backend: res.backend_url });
      set("connector_id", res.connector.id);
      void connectors.reload();
    } catch (err) {
      setError(err);
    }
  };

  const isConnector = form.connectivity === "connector";

  return (
    <Card title={t("directory.connTitle")} sub={t("directory.connSub")} icon="building" iconTone="blue">
      <div className="flex flex-col gap-5">
        <ErrorNote error={error} />

        <div className="grid md:grid-cols-2 gap-4">
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-bold text-[var(--ink)]">{t("directory.connectivity")}</span>
            <div>
              <Segmented
                label={t("directory.connectivity")}
                value={form.connectivity}
                options={[
                  { value: "direct", label: t("directory.direct") },
                  { value: "connector", label: t("directory.connector") },
                ]}
                onChange={(v) => set("connectivity", v)}
              />
            </div>
            <span className="text-xs text-[var(--ink-3)]">
              {isConnector ? t("directory.connectorHint") : t("directory.directHint")}
            </span>
          </div>

          {isConnector ? (
            <div className="flex flex-col gap-2">
              <span className="text-sm font-bold text-[var(--ink)]">{t("directory.connectorPick")}</span>
              <div className="flex gap-2">
                <select
                  className="wf-select flex-1"
                  value={form.connector_id ?? ""}
                  onChange={(e) => set("connector_id", e.target.value || null)}
                >
                  <option value="">—</option>
                  {(connectors.data?.connectors ?? [])
                    .filter((c) => !c.revoked_at)
                    .map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.token_prefix}…) {c.online ? "●" : "○"}
                      </option>
                    ))}
                </select>
                <button type="button" className="btn btn-sm" onClick={() => void newConnector()}>
                  <Icon name="plus" size={15} />
                  {t("directory.newConnector")}
                </button>
              </div>
            </div>
          ) : (
            <>
              {text("host", t("directory.host"), undefined, "ldap.company.local")}
              <label className="flex flex-col gap-1.5">
                <span className="text-sm font-bold text-[var(--ink)]">{t("directory.port")}</span>
                <input
                  className="wf-input"
                  dir="ltr"
                  type="number"
                  value={form.port}
                  onChange={(e) => set("port", Number(e.target.value))}
                />
              </label>
              <div className="flex flex-col gap-1.5">
                <span className="text-sm font-bold text-[var(--ink)]">{t("directory.security")}</span>
                <div>
                  <Segmented
                    label={t("directory.security")}
                    value={form.security}
                    options={[
                      { value: "ldaps", label: "LDAPS" },
                      { value: "starttls", label: "StartTLS" },
                    ]}
                    onChange={(v) => set("security", v)}
                  />
                </div>
              </div>
              {text("bind_dn", t("directory.bindDn"), t("directory.bindDnHint"), "cn=bibo-reader,dc=company,dc=local")}
              <label className="flex flex-col gap-1.5">
                <span className="text-sm font-bold text-[var(--ink)]">{t("directory.bindPassword")}</span>
                <input
                  className="wf-input"
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  placeholder={form.has_bind_password ? t("directory.passwordKept") : ""}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </label>
            </>
          )}

          {text("base_dn", t("directory.baseDn"), undefined, "dc=company,dc=local")}
          {text("user_filter", t("directory.userFilter"), t("directory.userFilterHint"))}

          <label className="flex flex-col gap-1.5 md:col-span-2">
            <span className="text-sm font-bold text-[var(--ink)]">{t("directory.allowedGroups")}</span>
            <textarea
              className="wf-textarea"
              dir="ltr"
              rows={3}
              value={groupsText}
              placeholder="cn=bibo-users,ou=groups,dc=company,dc=local"
              onChange={(e) => {
                setSaved(false);
                setGroupsText(e.target.value);
              }}
            />
            <span className="text-xs text-[var(--ink-3)]">{t("directory.allowedGroupsHint")}</span>
          </label>

          <label className="flex flex-col gap-1.5">
            <span className="text-sm font-bold text-[var(--ink)]">{t("directory.syncInterval")}</span>
            <select
              className="wf-select"
              value={form.sync_interval_minutes}
              onChange={(e) => set("sync_interval_minutes", Number(e.target.value))}
            >
              <option value={0}>{t("directory.manualOnly")}</option>
              <option value={60}>{t("directory.everyHour")}</option>
              <option value={360}>{t("directory.every6h")}</option>
              <option value={1440}>{t("directory.daily")}</option>
            </select>
          </label>
        </div>

        <div className="flex flex-wrap gap-5 pt-2">
          <Toggle checked={form.auto_provision} onChange={(v) => set("auto_provision", v)} label={t("directory.autoProvision")} />
          <Toggle checked={form.auto_deactivate} onChange={(v) => set("auto_deactivate", v)} label={t("directory.autoDeactivate")} />
          <Toggle checked={form.enabled} onChange={(v) => set("enabled", v)} label={t("directory.enabled")} />
        </div>

        <div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAdvanced(!advanced)}>
            <Icon name="sliders" size={15} />
            {advanced ? t("directory.hideAdvanced") : t("directory.showAdvanced")}
          </button>
        </div>

        {advanced ? (
          <div className="grid md:grid-cols-2 gap-4 p-4 rounded-2xl bg-[var(--surface-subtle)] border border-[var(--border)]">
            {text("user_search_base", t("directory.userBase"))}
            {text("group_search_base", t("directory.groupBase"))}
            {text("user_list_filter", t("directory.userListFilter"))}
            {text("group_filter", t("directory.groupFilter"))}
            {text("user_disabled_filter", t("directory.disabledFilter"), t("directory.disabledFilterHint"))}
            {text("attr_immutable_id", t("directory.attrImmutable"), t("directory.attrImmutableHint"))}
            {text("attr_username", t("directory.attrUsername"))}
            {text("attr_email", t("directory.attrEmail"))}
            {text("attr_display_name", t("directory.attrName"))}
            {text("attr_employee_id", t("directory.attrEmployeeId"))}
            {text("attr_department", t("directory.attrDepartment"))}
            {text("attr_manager", t("directory.attrManager"))}
            {text("attr_member_of", t("directory.attrMemberOf"))}
            {text("attr_group_member", t("directory.attrGroupMember"))}
            {!isConnector ? (
              <label className="flex flex-col gap-1.5 md:col-span-2">
                <span className="text-sm font-bold text-[var(--ink)]">{t("directory.caCert")}</span>
                <textarea
                  className="wf-textarea"
                  dir="ltr"
                  rows={4}
                  value={form.ca_cert_pem}
                  placeholder="-----BEGIN CERTIFICATE-----"
                  onChange={(e) => set("ca_cert_pem", e.target.value)}
                />
                <span className="text-xs text-[var(--ink-3)]">{t("directory.caCertHint")}</span>
              </label>
            ) : null}
          </div>
        ) : null}

        <div className="flex items-center gap-3">
          <button type="button" className="btn btn-primary" disabled={saving} onClick={() => void save()}>
            <Icon name="check" size={16} />
            {saving ? t("directory.saving") : t("directory.save")}
          </button>
          {saved ? <Badge tone="emerald">{t("directory.saved")}</Badge> : null}
        </div>

        {newSecret ? (
          <div className="alert alert-warn">
            <Icon name="key" size={18} />
            <div className="flex flex-col gap-1.5 min-w-0 flex-1">
              <strong>{t("directory.connectorSecretTitle")}</strong>
              <p className="text-xs m-0">{t("directory.connectorSecretHint")}</p>
              <pre
                dir="ltr"
                className="p-3 rounded-xl bg-[var(--surface)] border border-[var(--border)] text-xs overflow-x-auto m-0"
              >
                {`BIBO_BACKEND_URL=${newSecret.backend}\nBIBO_CONNECTOR_TOKEN=${newSecret.secret}`}
              </pre>
            </div>
          </div>
        ) : null}

        <div className="pt-5 border-t border-[var(--border)] flex flex-col gap-3">
          <div>
            <h3 className="text-base font-extrabold text-[var(--ink)]">{t("directory.testTitle")}</h3>
            <p className="text-xs sm:text-sm text-[var(--ink-3)] mt-0.5">{t("directory.testSub")}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input
              className="wf-input max-w-[240px]"
              dir="ltr"
              value={testUser}
              placeholder={t("directory.testUser")}
              onChange={(e) => setTestUser(e.target.value)}
            />
            {TEST_KINDS.map((k) => (
              <button key={k} type="button" className="btn btn-sm" disabled={testing !== null} onClick={() => void runTest(k)}>
                {testing === k ? <Icon name="refresh" size={14} className="animate-spin" /> : null}
                {t(`directory.test.${k}`)}
              </button>
            ))}
          </div>
          {result ? <TestOutput result={result} /> : null}
        </div>
      </div>
    </Card>
  );
}

function TestOutput({ result }: { result: TestResult }) {
  const { t } = useTranslation("app");
  return (
    <div className={`alert ${result.ok ? "alert-ok" : "alert-warn"}`}>
      <Icon name={result.ok ? "checkCircle" : "alert"} size={18} />
      <div className="flex flex-col gap-1.5 min-w-0 flex-1">
        <strong>{result.ok ? t("directory.testOk") : t("directory.testFailed")}</strong>
        <span dir="ltr" className="text-xs font-mono">{result.detail}</span>
        {result.tls ? (
          <span className="text-xs opacity-80" dir="ltr">
            TLS: {result.tls.subject} · {result.tls.issuer}
          </span>
        ) : null}
        {result.missing_attributes && result.missing_attributes.length > 0 ? (
          <span className="text-xs" dir="ltr">
            {t("directory.missingAttrs")}: {result.missing_attributes.join(", ")}
          </span>
        ) : null}
        {result.entries && result.entries.length > 0 ? (
          <ul className="list-disc ps-5 text-xs space-y-1 m-0" dir="ltr">
            {result.entries.slice(0, 10).map((e) => (
              <li key={e.external_id}>
                <strong>{e.username}</strong> · {e.display_name} · {e.email || "—"} · {(e.groups ?? []).length} groups
                {e.disabled ? " · disabled" : ""}
              </li>
            ))}
          </ul>
        ) : null}
        {result.groups && result.groups.length > 0 ? (
          <ul className="list-disc ps-5 text-xs space-y-1 m-0" dir="ltr">
            {result.groups.slice(0, 15).map((g) => (
              <li key={g.dn}>
                <strong>{g.name}</strong> · {g.dn} · {g.member_count}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}

function SignInCard({ biz, onChanged }: { biz: string; onChanged: () => void }) {
  const { t } = useTranslation("app");
  const loaded = useAsync(() => getAuthSettings(biz), [biz]);
  const [s, setS] = useState<AuthSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (loaded.data) setS(loaded.data.settings);
  }, [loaded.data]);
  if (!s) return null;

  const save = async (next: AuthSettings) => {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const res = await putAuthSettings(biz, next);
      setS(res.settings);
      setSaved(true);
      onChanged();
    } catch (err) {
      setError(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card title={t("directory.signinTitle")} sub={t("directory.signinSub")} icon="shield" iconTone="emerald">
      <div className="flex flex-col gap-4">
        <ErrorNote error={error} />
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-bold text-[var(--ink)]">{t("directory.signinMode")}</span>
          <div>
            <Segmented<AuthMode>
              label={t("directory.signinMode")}
              value={s.auth_mode}
              options={(["local", "mixed", "ldap"] as const).map((m) => ({ value: m, label: t(`directory.mode.${m}`) }))}
              onChange={(v) => void save({ ...s, auth_mode: v, join_code_enabled: v === "ldap" ? false : s.join_code_enabled })}
            />
          </div>
          <span className="text-xs text-[var(--ink-3)]">{t(`directory.modeHint.${s.auth_mode}`)}</span>
        </div>

        <div className="flex flex-wrap gap-5">
          <Toggle
            checked={s.join_code_enabled}
            disabled={saving || s.auth_mode === "ldap"}
            onChange={(v) => void save({ ...s, join_code_enabled: v })}
            label={t("directory.joinCode")}
          />
          <Toggle
            checked={s.managed_passwordless}
            disabled={saving || s.auth_mode === "local"}
            onChange={(v) => void save({ ...s, managed_passwordless: v })}
            label={t("directory.passwordless")}
          />
        </div>

        <div className="flex flex-col gap-1 text-xs text-[var(--ink-3)] bg-[var(--surface-subtle)] p-3.5 rounded-xl border border-[var(--border)]">
          <p className="m-0">{t("directory.passwordlessHint")}</p>
          <p className="m-0">{t("directory.ownerRecovery")}</p>
          <p className="m-0">
            {t("directory.companyId")} <code dir="ltr" className="font-bold text-[var(--ink)]">{biz}</code>
          </p>
        </div>

        {saved ? (
          <div>
            <Badge tone="emerald">{t("directory.saved")}</Badge>
          </div>
        ) : null}
      </div>
    </Card>
  );
}

function UsersCard({ biz, onChanged }: { biz: string; onChanged: () => void }) {
  const { t } = useTranslation("app");
  const [q, setQ] = useState("");
  const users = useAsync(() => listDirectoryUsers(biz, q), [biz, q]);
  const [syncing, setSyncing] = useState(false);
  const [sync, setSync] = useState<SyncOutcome | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const doSync = async (confirm = false) => {
    setSyncing(true);
    setError(null);
    try {
      const res = await runSync(biz, confirm);
      setSync(res.sync);
      void users.reload();
      onChanged();
    } catch (err) {
      setError(err);
    } finally {
      setSyncing(false);
    }
  };

  const act = async (id: string, fn: () => Promise<unknown>) => {
    setBusyId(id);
    setError(null);
    try {
      await fn();
      void users.reload();
      onChanged();
    } catch (err) {
      setError(err);
    } finally {
      setBusyId(null);
    }
  };

  const list = users.data?.users ?? [];
  return (
    <Card
      title={t("directory.usersTitle")}
      sub={t("directory.usersSub", { count: users.data?.total ?? 0 })}
      icon="users"
      iconTone="violet"
      actions={
        <button type="button" className="btn btn-sm btn-primary" disabled={syncing} onClick={() => void doSync(false)}>
          <Icon name="refresh" size={15} className={syncing ? "animate-spin" : ""} />
          {syncing ? t("directory.syncing") : t("directory.syncNow")}
        </button>
      }
    >
      <div className="flex flex-col gap-4">
        <ErrorNote error={error ?? users.error} />
        {sync ? (
          <div className={`alert ${sync.status === "succeeded" ? "alert-ok" : "alert-warn"}`}>
            <Icon name={sync.status === "succeeded" ? "checkCircle" : "alert"} size={18} />
            <div className="flex flex-col gap-1 flex-1">
              <strong>{t(`directory.syncStatus.${sync.status}`, { defaultValue: sync.status })}</strong>
              <span className="text-xs sm:text-sm">
                {t("directory.syncStats", {
                  seen: sync.stats.seen,
                  provisioned: sync.stats.accounts_provisioned,
                  deactivated: sync.stats.deactivated,
                  pending: sync.stats.pending_review,
                })}
              </span>
              {sync.error ? (
                <span className="text-xs font-mono" dir="ltr">
                  {sync.error}
                </span>
              ) : null}
              {sync.error_code === "MASS_DEACTIVATION_GUARD" ? (
                <div className="mt-1">
                  <button type="button" className="btn btn-sm" onClick={() => void doSync(true)}>
                    {t("directory.confirmSync")}
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        <label className="relative flex items-center max-w-md">
          <Icon name="search" size={17} className="absolute start-3.5 text-[var(--ink-4)] pointer-events-none" />
          <input className="wf-input ps-10" value={q} placeholder={t("directory.search")} onChange={(e) => setQ(e.target.value)} />
        </label>

        {users.loading && !users.data ? (
          <LoadingRows rows={4} />
        ) : list.length === 0 ? (
          <Empty icon="users" title={t("directory.noUsers")}>
            {t("directory.noUsersHint")}
          </Empty>
        ) : (
          <div className="overflow-x-auto -mx-2 px-2">
            <table className="w-full border-collapse text-start">
              <thead>
                <tr className="border-b border-[var(--border)] text-xs font-bold text-[var(--ink-3)]">
                  <th className="py-3 px-3 text-start">{t("directory.colName")}</th>
                  <th className="py-3 px-3 text-start">{t("directory.colUsername")}</th>
                  <th className="py-3 px-3 text-start">{t("directory.colDirectory")}</th>
                  <th className="py-3 px-3 text-start">{t("directory.colAccount")}</th>
                  <th className="py-3 px-3 text-start">{t("directory.colLastSignIn")}</th>
                  <th className="py-3 px-3 text-end" />
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)] text-sm">
                {list.map((u) => (
                  <tr key={u.identity_id} className="hover:bg-[var(--surface-subtle)] transition-colors">
                    <td className="py-3 px-3">
                      <div className="flex flex-col">
                        <span className="font-bold text-[var(--ink)]">{u.display_name || u.username}</span>
                        <span className="text-xs text-[var(--ink-3)]" dir="ltr">{u.email}</span>
                      </div>
                    </td>
                    <td className="py-3 px-3 font-medium text-[var(--ink-2)]" dir="ltr">{u.username}</td>
                    <td className="py-3 px-3">
                      <Badge tone={u.directory_state === "present" ? "emerald" : "orange"}>
                        {t(`directory.dirState.${u.directory_state}`)}
                      </Badge>
                    </td>
                    <td className="py-3 px-3">
                      {u.link_state === "link_pending" ? (
                        <Badge tone="orange">{t("directory.pendingReview")}</Badge>
                      ) : u.link_state === "unlinked" ? (
                        <Badge tone="slate">{t("directory.noAccount")}</Badge>
                      ) : (
                        <Badge tone={u.membership_status === "active" ? "emerald" : "rose"}>
                          {t(`directory.status.${u.membership_status ?? "active"}`)}
                        </Badge>
                      )}
                    </td>
                    <td className="py-3 px-3 text-xs font-medium text-[var(--ink-3)]">
                      {u.last_auth_at ? fmtRelative(Date.parse(u.last_auth_at) / 1000) : "—"}
                    </td>
                    <td className="py-3 px-3 text-end">
                      <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                        {u.link_state === "link_pending" && u.link_candidate_user_id ? (
                          <>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busyId === u.identity_id}
                              title={`${u.link_candidate_name ?? ""} ${u.link_candidate_email ?? ""}`}
                              onClick={() => void act(u.identity_id, () => linkIdentity(biz, u.identity_id, u.link_candidate_user_id!))}
                            >
                              {t("directory.linkExisting", { name: u.link_candidate_name ?? "" })}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              disabled={busyId === u.identity_id}
                              onClick={() => void act(u.identity_id, () => provisionIdentity(biz, u.identity_id))}
                            >
                              {t("directory.createNew")}
                            </button>
                          </>
                        ) : u.link_state === "unlinked" && u.directory_state === "present" ? (
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={busyId === u.identity_id}
                            onClick={() => void act(u.identity_id, () => provisionIdentity(biz, u.identity_id))}
                          >
                            {t("directory.createAccount")}
                          </button>
                        ) : u.user_id ? (
                          u.membership_status === "active" ? (
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              disabled={busyId === u.identity_id}
                              onClick={() => void act(u.identity_id, () => setMemberStatus(biz, u.user_id!, "suspended"))}
                            >
                              {t("directory.suspend")}
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={busyId === u.identity_id}
                              onClick={() => void act(u.identity_id, () => setMemberStatus(biz, u.user_id!, "active"))}
                            >
                              {t("directory.activate")}
                            </button>
                          )
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Card>
  );
}
