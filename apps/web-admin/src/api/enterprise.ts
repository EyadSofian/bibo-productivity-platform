// Enterprise Managed Mode endpoints (LDAP sign-in for an organization).
// All routes are owner-only and scoped to one business.
import { request } from "./client";

export type AuthMode = "local" | "ldap" | "mixed";

export type AuthSettings = {
  business_id: string;
  auth_mode: AuthMode;
  enterprise_managed: boolean;
  join_code_enabled: boolean;
  public_listing_enabled: boolean;
  enrollment_policy: "optional" | "required";
  deactivation_action: "suspend_and_revoke" | "revoke_sessions_only";
  session_max_age_hours: number;
  offline_grace_hours: number;
  managed_passwordless: boolean;
};

export type LdapConnection = {
  id?: string;
  connectivity: "direct" | "connector";
  connector_id: string | null;
  host: string;
  port: number;
  security: "ldaps" | "starttls";
  base_dn: string;
  user_search_base: string;
  group_search_base: string;
  bind_dn: string;
  has_bind_password?: boolean;
  user_filter: string;
  user_list_filter: string;
  group_filter: string;
  user_disabled_filter: string;
  attr_username: string;
  attr_email: string;
  attr_display_name: string;
  attr_employee_id: string;
  attr_immutable_id: string;
  attr_member_of: string;
  attr_group_member: string;
  attr_group_name: string;
  attr_department: string;
  attr_manager: string;
  ca_cert_pem: string;
  connect_timeout_s: number;
  search_timeout_s: number;
  sync_interval_minutes: number;
  allowed_groups: string[];
  auto_provision: boolean;
  auto_deactivate: boolean;
  enabled: boolean;
  last_test_at?: string | null;
  last_test_ok?: boolean | null;
  last_test_error?: string | null;
};

export type Overview = {
  auth_mode: AuthMode;
  join_code_enabled: boolean;
  ldap_configured: boolean;
  ldap_enabled: boolean;
  last_test_ok: boolean | null;
  last_sync_at: string | null;
  last_sync_status: string | null;
  directory_identities: number;
  linked_identities: number;
  pending_links: number;
  active_employees: number;
  inactive_employees: number;
  connectors_online: number;
  auth_failures_24h: number;
  auth_successes_24h: number;
};

export type DirectoryEntry = {
  dn: string;
  external_id: string;
  username: string;
  email: string;
  display_name: string;
  groups: string[] | null;
  disabled: boolean;
};

export type TestResult = {
  kind: string;
  ok: boolean;
  code?: string;
  detail: string;
  entries?: DirectoryEntry[];
  groups?: Array<{ dn: string; name: string; member_count: number }>;
  tls?: { subject: string; issuer: string; not_after: string };
  missing_attributes?: string[];
};

export type DirectoryUser = {
  identity_id: string;
  username: string;
  email: string;
  display_name: string;
  department: string;
  directory_state: "present" | "disabled" | "missing" | "ineligible";
  link_state: "linked" | "link_pending" | "unlinked";
  user_id: string | null;
  membership_status: string | null;
  link_candidate_user_id: string | null;
  link_candidate_name: string | null;
  link_candidate_email: string | null;
  last_auth_at: string | null;
};

export type SyncOutcome = {
  job_id: string;
  status: string;
  error_code?: string;
  error?: string;
  stats: {
    seen: number;
    accounts_provisioned: number;
    deactivated: number;
    reactivated: number;
    pending_review: number;
    marked_missing: number;
  };
};

export type Connector = {
  id: string;
  name: string;
  token_prefix: string;
  version: string | null;
  last_seen_at: string | null;
  revoked_at: string | null;
  online: boolean;
};

const base = (biz: string) => `/v1/enterprise/businesses/${encodeURIComponent(biz)}`;

export const getOverview = (biz: string) => request<{ overview: Overview; secret_storage_configured: boolean }>(`${base(biz)}/overview`);
export const getAuthSettings = (biz: string) => request<{ settings: AuthSettings }>(`${base(biz)}/auth-settings`);
export const putAuthSettings = (biz: string, s: AuthSettings) =>
  request<{ settings: AuthSettings }>(`${base(biz)}/auth-settings`, { method: "PUT", body: s });
export const getLdap = (biz: string) =>
  request<{ connection: LdapConnection | null; defaults: LdapConnection }>(`${base(biz)}/ldap`);
export const putLdap = (biz: string, c: LdapConnection & { bind_password?: string | null }) =>
  request<{ connection: LdapConnection }>(`${base(biz)}/ldap`, { method: "PUT", body: c });
export const testLdap = (biz: string, kind: string, username = "") =>
  request<{ result: TestResult }>(`${base(biz)}/ldap/test`, { method: "POST", body: { kind, username } });
export const runSync = (biz: string, confirm = false) =>
  request<{ sync: SyncOutcome }>(`${base(biz)}/sync`, { method: "POST", body: { confirm_mass_deactivation: confirm } });
export const listDirectoryUsers = (biz: string, q: string) =>
  request<{ users: DirectoryUser[]; total: number }>(`${base(biz)}/directory/users`, { query: { q, limit: "200" } });
export const linkIdentity = (biz: string, identityId: string, userId: string) =>
  request(`${base(biz)}/directory/users/${identityId}/link`, { method: "POST", body: { user_id: userId } });
export const provisionIdentity = (biz: string, identityId: string) =>
  request(`${base(biz)}/directory/users/${identityId}/provision`, { method: "POST", body: {} });
export const setMemberStatus = (biz: string, userId: string, status: "active" | "suspended") =>
  request(`${base(biz)}/members/${userId}/status`, { method: "POST", body: { status, reason: "dashboard" } });
export const listConnectors = (biz: string) => request<{ connectors: Connector[] }>(`${base(biz)}/connectors`);
export const createConnector = (biz: string, name: string) =>
  request<{ connector: Connector; secret: string; backend_url: string }>(`${base(biz)}/connectors`, { method: "POST", body: { name } });
