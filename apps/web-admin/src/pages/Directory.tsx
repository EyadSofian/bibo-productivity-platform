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
import { Card, Empty, ErrorNote as KitErrorNote, LoadingRows, Segmented, Toggle } from "../ui/kit";

/** Shows the server's own explanation for request errors (4xx) — on this page
 * they say exactly what to fix ("run a successful test first") — and falls
 * back to the generic note for network and server failures. */
function ErrorNote({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 401) {
    return (
      <div className="alert alert-danger" role="alert">
        <Icon name="alert" />
        <span style={{ flex: 1 }}>{error.message}</span>
      </div>
    );
  }
  return <KitErrorNote error={error} onRetry={onRetry} />;
}

/** Company directory (LDAP) sign-in: connect, test, choose who may sign in, sync. */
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
      <div className="page">
        <Card>
          <Empty icon="lock" title={t("directory.disabledTitle")}>
            {t("directory.disabledHint")}
          </Empty>
        </Card>
      </div>
    );
  }

  const o = overview.data?.overview;
  return (
    <div className="page">
      <ErrorNote error={overview.error} onRetry={overview.reload} />
      {o ? (
        <div className="dir-stats">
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
          <Icon name="alert" />
          <span>{t("directory.noSecretKey")}</span>
        </div>
      ) : null}
      <ConnectionCard biz={selectedId} onChanged={overview.reload} />
      <SignInCard biz={selectedId} onChanged={overview.reload} />
      <UsersCard biz={selectedId} onChanged={overview.reload} />
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: "ok" | "warn" }) {
  return (
    <div className="glass dir-stat">
      <span className="field-hint">{label}</span>
      <span className={`dir-stat-value${tone ? ` tone-${tone}` : ""}`}>{value}</span>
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

  if (loaded.loading && !form) return <Card title={t("directory.connTitle")}><LoadingRows rows={4} /></Card>;
  if (!form) return <Card title={t("directory.connTitle")}><ErrorNote error={loaded.error} onRetry={loaded.reload} /></Card>;

  const set = <K extends keyof LdapConnection>(k: K, v: LdapConnection[K]) => {
    setSaved(false);
    setForm({ ...form, [k]: v });
  };
  const text = (k: keyof LdapConnection, label: string, hint?: string, placeholder?: string) => (
    <label className="field">
      <span className="field-label">{label}</span>
      <input
        className="input"
        dir="ltr"
        value={String(form[k] ?? "")}
        placeholder={placeholder}
        onChange={(e) => set(k, e.target.value as never)}
      />
      {hint ? <span className="field-hint">{hint}</span> : null}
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
    <Card title={t("directory.connTitle")} sub={t("directory.connSub")}>
      <ErrorNote error={error} />
      <div className="dir-grid">
        <div className="field">
          <span className="field-label">{t("directory.connectivity")}</span>
          <Segmented
            label={t("directory.connectivity")}
            value={form.connectivity}
            options={[
              { value: "direct", label: t("directory.direct") },
              { value: "connector", label: t("directory.connector") },
            ]}
            onChange={(v) => set("connectivity", v)}
          />
          <span className="field-hint">{isConnector ? t("directory.connectorHint") : t("directory.directHint")}</span>
        </div>

        {isConnector ? (
          <div className="field">
            <span className="field-label">{t("directory.connectorPick")}</span>
            <select
              className="select"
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
              <Icon name="plus" />
              {t("directory.newConnector")}
            </button>
          </div>
        ) : (
          <>
            {text("host", t("directory.host"), undefined, "ldap.company.local")}
            <label className="field">
              <span className="field-label">{t("directory.port")}</span>
              <input className="input" dir="ltr" type="number" value={form.port} onChange={(e) => set("port", Number(e.target.value))} />
            </label>
            <div className="field">
              <span className="field-label">{t("directory.security")}</span>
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
            {text("bind_dn", t("directory.bindDn"), t("directory.bindDnHint"), "cn=bibo-reader,dc=company,dc=local")}
            <label className="field">
              <span className="field-label">{t("directory.bindPassword")}</span>
              <input
                className="input"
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
        <label className="field dir-span">
          <span className="field-label">{t("directory.allowedGroups")}</span>
          <textarea
            className="textarea"
            dir="ltr"
            rows={3}
            value={groupsText}
            placeholder="cn=bibo-users,ou=groups,dc=company,dc=local"
            onChange={(e) => {
              setSaved(false);
              setGroupsText(e.target.value);
            }}
          />
          <span className="field-hint">{t("directory.allowedGroupsHint")}</span>
        </label>
        <label className="field">
          <span className="field-label">{t("directory.syncInterval")}</span>
          <select
            className="select"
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

      <div className="dir-toggles">
        <Toggle checked={form.auto_provision} onChange={(v) => set("auto_provision", v)} label={t("directory.autoProvision")} />
        <Toggle checked={form.auto_deactivate} onChange={(v) => set("auto_deactivate", v)} label={t("directory.autoDeactivate")} />
        <Toggle checked={form.enabled} onChange={(v) => set("enabled", v)} label={t("directory.enabled")} />
      </div>

      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAdvanced(!advanced)}>
        <Icon name="layers" />
        {advanced ? t("directory.hideAdvanced") : t("directory.showAdvanced")}
      </button>
      {advanced ? (
        <div className="dir-grid">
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
            <label className="field dir-span">
              <span className="field-label">{t("directory.caCert")}</span>
              <textarea
                className="textarea"
                dir="ltr"
                rows={4}
                value={form.ca_cert_pem}
                placeholder="-----BEGIN CERTIFICATE-----"
                onChange={(e) => set("ca_cert_pem", e.target.value)}
              />
              <span className="field-hint">{t("directory.caCertHint")}</span>
            </label>
          ) : null}
        </div>
      ) : null}

      <div className="dir-actions">
        <button type="button" className="btn btn-primary" disabled={saving} onClick={() => void save()}>
          <Icon name="check" />
          {saving ? t("directory.saving") : t("directory.save")}
        </button>
        {saved ? <span className="field-hint">{t("directory.saved")}</span> : null}
      </div>

      {newSecret ? (
        <div className="alert alert-warn dir-secret">
          <Icon name="key" />
          <div>
            <strong>{t("directory.connectorSecretTitle")}</strong>
            <p className="field-hint">{t("directory.connectorSecretHint")}</p>
            <pre dir="ltr">{`BIBO_BACKEND_URL=${newSecret.backend}\nBIBO_CONNECTOR_TOKEN=${newSecret.secret}`}</pre>
          </div>
        </div>
      ) : null}

      <div className="settings-section">
        <h3 className="card-title">{t("directory.testTitle")}</h3>
        <p className="card-sub">{t("directory.testSub")}</p>
        <div className="dir-actions">
          <input
            className="input dir-test-user"
            dir="ltr"
            value={testUser}
            placeholder={t("directory.testUser")}
            onChange={(e) => setTestUser(e.target.value)}
          />
          {TEST_KINDS.map((k) => (
            <button key={k} type="button" className="btn btn-sm" disabled={testing !== null} onClick={() => void runTest(k)}>
              {testing === k ? <Icon name="refresh" /> : null}
              {t(`directory.test.${k}`)}
            </button>
          ))}
        </div>
        {result ? <TestOutput result={result} /> : null}
      </div>
    </Card>
  );
}

function TestOutput({ result }: { result: TestResult }) {
  const { t } = useTranslation("app");
  return (
    <div className={`alert ${result.ok ? "alert-ok" : "alert-warn"}`}>
      <Icon name={result.ok ? "check" : "alert"} />
      <div className="dir-result">
        <strong>{result.ok ? t("directory.testOk") : t("directory.testFailed")}</strong>
        <span dir="ltr">{result.detail}</span>
        {result.tls ? <span className="field-hint" dir="ltr">TLS: {result.tls.subject} · {result.tls.issuer}</span> : null}
        {result.missing_attributes && result.missing_attributes.length > 0 ? (
          <span className="field-hint" dir="ltr">{t("directory.missingAttrs")}: {result.missing_attributes.join(", ")}</span>
        ) : null}
        {result.entries && result.entries.length > 0 ? (
          <ul className="dir-sample" dir="ltr">
            {result.entries.slice(0, 10).map((e) => (
              <li key={e.external_id}>
                <strong>{e.username}</strong> · {e.display_name} · {e.email || "—"} · {(e.groups ?? []).length} groups
                {e.disabled ? " · disabled" : ""}
              </li>
            ))}
          </ul>
        ) : null}
        {result.groups && result.groups.length > 0 ? (
          <ul className="dir-sample" dir="ltr">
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
    <Card title={t("directory.signinTitle")} sub={t("directory.signinSub")}>
      <ErrorNote error={error} />
      <div className="field">
        <span className="field-label">{t("directory.signinMode")}</span>
        <Segmented<AuthMode>
          label={t("directory.signinMode")}
          value={s.auth_mode}
          options={(["local", "mixed", "ldap"] as const).map((m) => ({ value: m, label: t(`directory.mode.${m}`) }))}
          onChange={(v) => void save({ ...s, auth_mode: v, join_code_enabled: v === "ldap" ? false : s.join_code_enabled })}
        />
        <span className="field-hint">{t(`directory.modeHint.${s.auth_mode}`)}</span>
      </div>
      <div className="dir-toggles">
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
      <p className="field-hint">{t("directory.passwordlessHint")}</p>
      <p className="field-hint">{t("directory.ownerRecovery")}</p>
      <p className="field-hint">
        {t("directory.companyId")} <code dir="ltr">{biz}</code>
      </p>
      {saved ? <span className="field-hint">{t("directory.saved")}</span> : null}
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
      actions={
        <button type="button" className="btn btn-sm btn-primary" disabled={syncing} onClick={() => void doSync(false)}>
          <Icon name="refresh" />
          {syncing ? t("directory.syncing") : t("directory.syncNow")}
        </button>
      }
    >
      <ErrorNote error={error ?? users.error} />
      {sync ? (
        <div className={`alert ${sync.status === "succeeded" ? "alert-ok" : "alert-warn"}`}>
          <Icon name={sync.status === "succeeded" ? "check" : "alert"} />
          <div className="dir-result">
            <strong>{t(`directory.syncStatus.${sync.status}`, { defaultValue: sync.status })}</strong>
            <span>
              {t("directory.syncStats", {
                seen: sync.stats.seen,
                provisioned: sync.stats.accounts_provisioned,
                deactivated: sync.stats.deactivated,
                pending: sync.stats.pending_review,
              })}
            </span>
            {sync.error ? <span className="field-hint" dir="ltr">{sync.error}</span> : null}
            {sync.error_code === "MASS_DEACTIVATION_GUARD" ? (
              <button type="button" className="btn btn-sm" onClick={() => void doSync(true)}>
                {t("directory.confirmSync")}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      <input className="input" value={q} placeholder={t("directory.search")} onChange={(e) => setQ(e.target.value)} />
      {users.loading && !users.data ? (
        <LoadingRows rows={4} />
      ) : list.length === 0 ? (
        <Empty icon="users" title={t("directory.noUsers")}>{t("directory.noUsersHint")}</Empty>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>{t("directory.colName")}</th>
                <th>{t("directory.colUsername")}</th>
                <th>{t("directory.colDirectory")}</th>
                <th>{t("directory.colAccount")}</th>
                <th>{t("directory.colLastSignIn")}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.map((u) => (
                <tr key={u.identity_id}>
                  <td>
                    <div className="person-text">
                      <span className="strong">{u.display_name || u.username}</span>
                      <span className="field-hint" dir="ltr">{u.email}</span>
                    </div>
                  </td>
                  <td dir="ltr">{u.username}</td>
                  <td>
                    <span className={`badge ${u.directory_state === "present" ? "badge-ok" : "badge-warn"}`}>
                      {t(`directory.dirState.${u.directory_state}`)}
                    </span>
                  </td>
                  <td>
                    {u.link_state === "link_pending" ? (
                      <span className="badge badge-warn">{t("directory.pendingReview")}</span>
                    ) : u.link_state === "unlinked" ? (
                      <span className="badge">{t("directory.noAccount")}</span>
                    ) : (
                      <span className={`badge ${u.membership_status === "active" ? "badge-ok" : "badge-danger"}`}>
                        {t(`directory.status.${u.membership_status ?? "active"}`)}
                      </span>
                    )}
                  </td>
                  <td>{u.last_auth_at ? fmtRelative(Date.parse(u.last_auth_at) / 1000) : "—"}</td>
                  <td className="dir-row-actions">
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
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
