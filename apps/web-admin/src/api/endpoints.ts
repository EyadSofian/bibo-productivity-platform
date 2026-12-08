import { request } from "./client";
import { tokenStore } from "./tokenStore";
import {
  demoActivity,
  demoAssignEmployeeOrganization,
  demoBrowser,
  demoBusinesses,
  demoDevices,
  demoDeleteOrganizationItem,
  demoCreateMonitoringProfile,
  demoDeleteMonitoringProfile,
  demoOdooDepartment,
  demoOdooDepartments,
  demoEmployees,
  demoKeystrokes,
  demoRoster,
  demoScreenshots,
  demoStates,
  demoTeam,
  demoMonitoringProfiles,
  demoOrganization,
  demoSaveOrganizationItem,
  demoSetDeviceMonitoring,
  demoSetDeviceArchived,
  demoUpdateMonitoringProfile,
  isDemo,
} from "./demo";
import type {
  AccountType,
  ActivityResponse,
  AuthResponse,
  BrowserVisit,
  Business,
  BusinessSettingsPatch,
  CreateEmployeeResponse,
  Device,
  Department,
  EmployeePresence,
  Employee,
  JobRole,
  KeystrokeBucket,
  PrivacyAppCategory,
  PublicBusiness,
  ReportEmployee,
  RemoteAssistSession,
  ScreenshotsResponse,
  TimelapsesResponse,
  AiSummaryResponse,
  Tokens,
  User,
  MonitoringProfile,
  MonitoringProfileInput,
  Organization,
  OrganizationItemInput,
  OsStateReport,
  OdooDepartment,
  OdooDepartmentDetail,
  WorkTask,
  CreateTaskInput,
  TaskTimeline,
  TaskAnalysis,
  TeamReport,
} from "./types";

// ---------- public ----------
export function listPublicBusinesses() {
  return request<{ businesses: PublicBusiness[] }>("/v1/public/businesses", {
    auth: false,
  });
}

export function registerEmployee(input: { business_id: string; join_code: string; email: string; password: string; display_name: string }) {
  return request<{ status: "joined" }>("/v1/auth/register-employee", {
    method: "POST", auth: false, body: input,
  });
}

export function getBusinessJoinCode(businessId: string) {
  return request<{ join_code: string }>(`/v1/businesses/${businessId}/join-code`);
}

export function rotateBusinessJoinCode(businessId: string) {
  return request<{ join_code: string }>(`/v1/businesses/${businessId}/join-code/rotate`, { method: "POST" });
}

// ---------- auth ----------
export async function login(identifier: string, password: string, business_id?: string) {
  const res = await request<AuthResponse>("/v1/auth/login", {
    method: "POST",
    auth: false,
    body: { identifier, password, business_id },
  });
  tokenStore.setSession(res.tokens, res.user);
  return res;
}

export async function register(
  identifier: string,
  password: string,
  display_name: string,
  account_type: AccountType = "manager",
) {
  // One field accepts an email or a username; route it to the right body key.
  const isEmail = identifier.includes("@");
  const res = await request<AuthResponse>("/v1/auth/register", {
    method: "POST",
    auth: false,
    body: {
      email: isEmail ? identifier : undefined,
      username: isEmail ? undefined : identifier.toLowerCase(),
      password,
      display_name,
      account_type,
    },
  });
  tokenStore.setSession(res.tokens, res.user);
  return res;
}

export function refresh(refresh_token: string) {
  return request<Tokens>("/v1/auth/refresh", {
    method: "POST",
    auth: false,
    body: { refresh_token },
  });
}

export function getMe() {
  return request<User>("/v1/me");
}

// ---------- businesses ----------
export function createBusiness(name: string) {
  return request<Business>("/v1/businesses", { method: "POST", body: { name } });
}

export function listMyBusinesses() {
  if (isDemo()) return Promise.resolve({ businesses: demoBusinesses });
  return request<{ businesses: Business[] }>("/v1/businesses/mine");
}

export function updateBusinessSettings(id: string, patch: BusinessSettingsPatch) {
  return request<{ status: string }>(`/v1/businesses/${id}/settings`, {
    method: "PATCH",
    body: patch,
  });
}

/**
 * Deployment state from the unauthenticated health endpoint.
 *
 * `still_capture_enabled` is what the screenshot settings depend on: screen
 * monitoring is video (docs/adr/0002-video-first-media-plane.md), so on every
 * current deployment it is false and those settings no longer drive capture.
 */
export type PlatformState = {
  version: string;
  still_capture_enabled: boolean;
};

/**
 * Reads deployment state. Callers must treat a failure as "still capture is
 * retired": that is both the production value and the safe thing to tell an
 * owner, since claiming capture is running when it might not be is the worse
 * error of the two.
 */
export function getPlatformState() {
  return request<PlatformState>("/healthz");
}

export function getPrivacyApps() {
  return request<{ categories: PrivacyAppCategory[] }>("/v1/public/screenshot-privacy-apps");
}

export function cleanupScreenshots(id: string, olderThanDays: number) {
  return request<{ deleted_count: number; bytes_freed: number }>(
    `/v1/businesses/${id}/screenshots/cleanup`,
    { method: "POST", query: { older_than_days: olderThanDays } },
  );
}

// ---------- employees ----------
export function createEmployee(input: {
  email?: string;
  username?: string;
  password: string;
  display_name: string;
  business_id?: string;
}) {
  return request<CreateEmployeeResponse>("/v1/employees", {
    method: "POST",
    body: input,
  });
}

export function listBusinessEmployees(businessId: string) {
  if (isDemo()) return Promise.resolve({ employees: demoEmployees() });
  return request<{ employees: Employee[] }>(`/v1/businesses/${businessId}/employees`);
}

// ---------- organization (F7) ----------
export function listOrganization(businessId: string) {
  if (isDemo()) return Promise.resolve(demoOrganization());
  return request<Organization>(`/v1/businesses/${businessId}/organization`);
}

export function saveDepartment(id: string | null, input: OrganizationItemInput) {
  if (isDemo()) return Promise.resolve({ department: demoSaveOrganizationItem("department", id, input) as Department });
  return request<{ department: Department }>(id ? `/v1/departments/${id}` : "/v1/departments", {
    method: id ? "PUT" : "POST",
    body: input,
  });
}

export function saveJobRole(id: string | null, input: OrganizationItemInput) {
  if (isDemo()) return Promise.resolve({ job_role: demoSaveOrganizationItem("job_role", id, input) as JobRole });
  return request<{ job_role: JobRole }>(id ? `/v1/job-roles/${id}` : "/v1/job-roles", {
    method: id ? "PUT" : "POST",
    body: input,
  });
}

export function deleteOrganizationItem(kind: "department" | "job_role", id: string) {
  if (isDemo()) {
    demoDeleteOrganizationItem(kind, id);
    return Promise.resolve(undefined);
  }
  return request<void>(`/v1/${kind === "department" ? "departments" : "job-roles"}/${id}`, { method: "DELETE" });
}

export function assignEmployeeOrganization(businessId: string, employeeId: string, department_id: string | null, job_role_id: string | null) {
  if (isDemo()) return Promise.resolve({ employee: demoAssignEmployeeOrganization(employeeId, department_id, job_role_id) });
  return request<{ employee: Employee }>(`/v1/businesses/${businessId}/employees/${employeeId}/organization`, {
    method: "PUT",
    body: { department_id, job_role_id },
  });
}

// ---------- tasks ----------
export function listTasks(businessId: string) {
  if (isDemo()) return Promise.resolve({ tasks: [] as WorkTask[] });
  return request<{ tasks: WorkTask[] }>(`/v1/businesses/${businessId}/tasks`);
}

export function createTask(input: CreateTaskInput) {
  return request<{ task: WorkTask }>("/v1/tasks", { method: "POST", body: input });
}

export function cancelTask(taskId: string) {
  return request<{ task: WorkTask }>(`/v1/tasks/${taskId}/cancel`, { method: "POST" });
}

export function getTaskTimeline(taskId: string) {
  return request<TaskTimeline>(`/v1/tasks/${taskId}/timeline`);
}

export function getTaskAnalysis(taskId: string) {
  return request<TaskAnalysis>(`/v1/tasks/${taskId}/analysis`);
}

// ---------- reports ----------
/**
 * The roster with today's totals. Pass the viewer's local day so "today" means
 * the manager's day, not the UTC one; older backends ignore the window and use
 * the UTC day.
 */
export function reportEmployees(businessId: string, day?: { from: number; to: number }) {
  if (isDemo()) return Promise.resolve({ employees: demoRoster() });
  return request<{ employees: ReportEmployee[] }>("/v1/reports/employees", {
    query: day ? { business_id: businessId, from: day.from, to: day.to } : { business_id: businessId },
  });
}

/** Odoo departments of every business the caller owns, largest first (ticket 159). */
export function reportDepartments() {
  if (isDemo()) return Promise.resolve({ departments: demoOdooDepartments() });
  return request<{ departments: OdooDepartment[] }>("/v1/reports/departments");
}

/** One Odoo department with its employees and direct sub-departments. 404 when not the caller's. */
export function reportDepartment(id: number | string, businessId?: string) {
  if (isDemo()) return demoOdooDepartment(Number(id));
  return request<OdooDepartmentDetail>(`/v1/reports/departments/${encodeURIComponent(String(id))}`, {
    query: businessId ? { business_id: businessId } : undefined,
  });
}

/** Business-wide apps, sites, input and hourly activity for a window. */
export function reportTeam(businessId: string, from: number, to: number) {
  if (isDemo()) return Promise.resolve(demoTeam(from, to));
  return request<TeamReport>("/v1/reports/team", { query: { business_id: businessId, from, to } });
}

export function reportActivity(employeeId: string, from: number, to: number) {
  if (isDemo()) return Promise.resolve(demoActivity(employeeId));
  return request<ActivityResponse>(`/v1/reports/employees/${employeeId}/activity`, {
    query: { from, to },
  });
}

export function reportPresence(employeeId: string) {
  if (isDemo()) {
    const now = Math.floor(Date.now() / 1000);
    return Promise.resolve({
      presence: {
        device_id: "demo-device",
        state: "active" as const,
        app: "Google Chrome",
        window_title: "Engosoft Workforce — Dashboard",
        since: now - 12 * 60,
        seen_at: now,
        session_started_at: now - 2 * 60 * 60,
        resources: {
          cpu_pct: 34.6,
          memory_used_bytes: 9_230_000_000,
          memory_total_bytes: 17_180_000_000,
          disk_used_bytes: 238_000_000_000,
          disk_total_bytes: 512_000_000_000,
          network_rx_bps: 1_820_000,
          network_tx_bps: 284_000,
          seen_at: now,
        },
      },
    });
  }
  return request<{ presence: EmployeePresence }>(`/v1/reports/employees/${employeeId}/presence`);
}

export function reportKeystrokes(employeeId: string, from: number, to: number) {
  if (isDemo()) return Promise.resolve(demoKeystrokes(employeeId));
  return request<{ buckets: KeystrokeBucket[] }>(
    `/v1/reports/employees/${employeeId}/keystrokes`,
    { query: { from, to } },
  );
}

export function reportBrowser(employeeId: string, from: number, to: number) {
  if (isDemo()) return Promise.resolve(demoBrowser(employeeId));
  return request<{ visits: BrowserVisit[] }>(`/v1/reports/employees/${employeeId}/browser`, {
    query: { from, to },
  });
}

/**
 * Device-state timeline: how the window splits into active / idle / suspended /
 * offline. This is the only source for idle and total-device time; the activity
 * report records active foreground intervals only.
 */
export function reportStates(employeeId: string, from: number, to: number) {
  if (isDemo()) return Promise.resolve(demoStates());
  return request<OsStateReport>(`/v1/reports/employees/${employeeId}/states`, {
    query: { from, to },
  });
}

export function reportScreenshots(
  employeeId: string,
  from: number,
  to: number,
  limit = 60,
  offset = 0,
) {
  if (isDemo()) return Promise.resolve(demoScreenshots(employeeId));
  return request<ScreenshotsResponse>(`/v1/reports/employees/${employeeId}/screenshots`, {
    query: { from, to, limit, offset },
  });
}

export function reportAiSummary(employeeId: string, from: number, to: number, lang: string) {
  if (isDemo()) return Promise.resolve<AiSummaryResponse>({ summaries: [DEMO_AI_SUMMARY] });
  return request<AiSummaryResponse>(`/v1/reports/employees/${employeeId}/ai-summary`, {
    query: { from, to, lang },
  });
}

export function reportTimelapses(employeeId: string, from: number, to: number) {
  if (isDemo()) return Promise.resolve<TimelapsesResponse>({ timelapses: [], enabled: true, time_zone: "" });
  return request<TimelapsesResponse>(`/v1/reports/employees/${employeeId}/timelapses`, {
    query: { from, to },
  });
}

export function rebuildTimelapse(employeeId: string, day: string) {
  return request<{ queued: boolean; day: string }>(
    `/v1/reports/employees/${employeeId}/timelapses/rebuild`,
    { method: "POST", body: { day } },
  );
}

// ---------- devices (F40) ----------
// Fleet inventory for one business. The backend scopes by ownership in SQL, so a
// business the caller does not own yields an empty list rather than an error.
export function listDevices(businessId: string) {
  if (isDemo()) return Promise.resolve({ devices: demoDevices() });
  return request<{ devices: Device[] }>(`/v1/businesses/${businessId}/devices`, {
    query: { include_deleted: "true" },
  });
}

export function setDeviceArchived(deviceId: string, archived: boolean) {
  if (isDemo()) return Promise.resolve({ device: demoSetDeviceArchived(deviceId, archived) });
  return request<{ device: Device }>(
    `/v1/devices/${deviceId}/${archived ? "archive" : "restore"}`,
    { method: "POST" },
  );
}

// ---------- monitoring profiles (F41) ----------
export function listMonitoringProfiles(businessId: string) {
  if (isDemo()) return Promise.resolve({ profiles: demoMonitoringProfiles() });
  return request<{ profiles: MonitoringProfile[] }>(`/v1/businesses/${businessId}/monitoring-profiles`);
}

export function createMonitoringProfile(input: MonitoringProfileInput) {
  if (isDemo()) return Promise.resolve({ profile: demoCreateMonitoringProfile(input) });
  return request<{ profile: MonitoringProfile }>("/v1/monitoring-profiles", {
    method: "POST",
    body: input,
  });
}

export function updateMonitoringProfile(id: string, input: MonitoringProfileInput) {
  if (isDemo()) return Promise.resolve({ profile: demoUpdateMonitoringProfile(id, input) });
  return request<{ profile: MonitoringProfile }>(`/v1/monitoring-profiles/${id}`, {
    method: "PUT",
    body: input,
  });
}

export function deleteMonitoringProfile(id: string) {
  if (isDemo()) {
    demoDeleteMonitoringProfile(id);
    return Promise.resolve(undefined);
  }
  return request<void>(`/v1/monitoring-profiles/${id}`, { method: "DELETE" });
}

// Turning monitoring off stops the backend ingesting that machine's data; it
// keeps registering heartbeats, so it stays visible as alive. Nothing is deleted.
export function setDeviceMonitoring(deviceId: string, enabled: boolean) {
  if (isDemo()) return Promise.resolve({ device: demoSetDeviceMonitoring(deviceId, enabled) });
  return request<{ device: Device }>(`/v1/devices/${deviceId}/monitoring`, {
    method: "POST",
    body: { enabled },
  });
}

export function requestLiveCapture(deviceId: string) {
  if (isDemo()) {
    return Promise.resolve({ device_id: deviceId, requested_at: Math.floor(Date.now() / 1000) });
  }
  return request<{ device_id: string; requested_at: number }>(
    `/v1/devices/${deviceId}/live-capture`,
    { method: "POST" },
  );
}

let demoRemoteSession: RemoteAssistSession | null = null;

export function createRemoteAssist(deviceId: string) {
  if (isDemo()) {
    const now = Date.now();
    demoRemoteSession = {
      id: `demo-remote-${now}`,
      device_id: deviceId,
      business_id: "demo-northstar",
      employee_user_id: "demo-daniel",
      owner_user_id: "demo-owner",
      owner_name: "Amina Farouk",
      status: "pending",
      requested_at: new Date(now).toISOString(),
      decided_at: null,
      expires_at: new Date(now + 120_000).toISOString(),
      ended_at: null,
      end_reason: null,
      last_frame_at: null,
    };
    return Promise.resolve({ session: demoRemoteSession });
  }
  return request<{ session: RemoteAssistSession }>(`/v1/devices/${deviceId}/remote-assist`, {
    method: "POST",
  });
}

export function getRemoteAssist(sessionId: string) {
  if (isDemo() && demoRemoteSession?.id === sessionId) {
    return Promise.resolve({ session: demoRemoteSession });
  }
  return request<{ session: RemoteAssistSession }>(`/v1/remote-assist/${sessionId}`);
}

export function endRemoteAssist(sessionId: string) {
  if (isDemo() && demoRemoteSession?.id === sessionId) {
    demoRemoteSession = {
      ...demoRemoteSession,
      status: "ended",
      ended_at: new Date().toISOString(),
      end_reason: "owner_ended",
    };
    return Promise.resolve({ session: demoRemoteSession });
  }
  return request<{ session: RemoteAssistSession }>(`/v1/remote-assist/${sessionId}/end`, {
    method: "POST",
  });
}

export type RemoteAssistAction =
  | { kind: "click" | "move"; payload: { x: number; y: number; button?: "left" | "right" } }
  | { kind: "key"; payload: { key: string } }
  | { kind: "text"; payload: { text: string } };

export function sendRemoteAssistAction(sessionId: string, action: RemoteAssistAction) {
  if (isDemo()) return Promise.resolve({ action_id: Date.now() });
  return request<{ action_id: number }>(`/v1/remote-assist/${sessionId}/actions`, {
    method: "POST",
    body: action,
  });
}

const DEMO_AI_SUMMARY: AiSummaryResponse["summaries"][number] = {
  day: new Date().toISOString().slice(0, 10),
  language: "ar",
  final: false,
  built_at: new Date().toISOString(),
  report: {
    metrics: { score: 86, verdict: "good" },
    analysis: {
      summary: "تركّز اليوم أساسًا على متابعة العملاء على Chatwoot وWhatsApp، مع مراجعة سجلات Odoo وملفات التقارير على OneDrive.",
      role_fit: "الشغل مناسب لدور قائد فريق التشغيل.",
      highlights: ["متابعة مستمرة لقنوات الدعم طول اليوم", "تحديث ملفات التقارير التشغيلية"],
      concerns: ["فترة خمول طويلة بعد الضهر"],
    },
    work: {
      tasks: [
        { title: "متابعة المحادثات التشغيلية على Chatwoot", detail: "الرد على العملاء ومتابعة الطلبات.", minutes: 139, first: "09:37", last: "18:59", relation: "core", confidence: "high", evidence: [] },
        { title: "متابعة سجلات العملاء في Odoo", detail: "مراجعة سجلات العملاء والكورسات.", minutes: 19, first: "10:41", last: "19:02", relation: "core", confidence: "medium", evidence: [] },
        { title: "مراجعة SCHEDULE REPORT 2026", detail: "تحديث جدول التقارير.", minutes: 14, first: "09:39", last: "18:56", relation: "supporting", confidence: "high", evidence: [] },
      ],
      ai_assistant_use: [{ tool: "Gemini", topics: ["ترجمة رسالة ترحيب"] }],
      expected_work: "متابعة طلبات العملاء والفريق، وتنسيق الفعاليات والحضور، ومتابعة التقارير التشغيلية.",
      match: "matches",
      match_reason: "الأدلة بتوضح شغل واضح على قنوات الدعم وOdoo والتقارير.",
    },
  },
};
