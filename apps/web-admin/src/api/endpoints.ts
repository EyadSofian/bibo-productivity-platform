import { request } from "./client";
import { tokenStore } from "./tokenStore";
import {
  demoActivity,
  demoAssignEmployeeOrganization,
  demoBrowser,
  demoBusinesses,
  demoMessages,
  demoReplies,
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
  DEMO_PAGE_VISITS,
} from "./demo";
import type {
  WidgetOverview,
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
  DayTaskSession,
  DisplayContext,
  BackgroundContext,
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

/** Messages sent to employees and the state of the Qodo link. */
export function getWidgetOverview(businessId: string): Promise<WidgetOverview> {
  if (isDemo()) return Promise.resolve({ qodo_linked: true, messages: demoMessages(), replies: demoReplies() });
  return request<WidgetOverview>(`/v1/businesses/${businessId}/widget`);
}

export function sendEmployeeMessage(businessId: string, input: { body: string } & ({ all: true } | { user_ids: string[] })) {
  return request<{ id: string; recipients: number }>(`/v1/businesses/${businessId}/messages`, { method: "POST", body: input });
}

export function markReplyRead(businessId: string, replyId: string) {
  return request<{ status: string }>(`/v1/businesses/${businessId}/replies/${replyId}/read`, { method: "POST" });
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

/** Replaces the employee's password and ends their sessions. The new password is
 *  returned once and cannot be read again. */
export function resetEmployeePassword(businessId: string, employeeId: string) {
  return request<{ password: string }>(`/v1/businesses/${businessId}/employees/${employeeId}/password-reset`, {
    method: "POST",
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

export function reportDayTasks(employeeId: string, businessId: string, from: number, to: number) {
  if (isDemo()) return Promise.resolve({ sessions: [] as DayTaskSession[] });
  return request<{ sessions: DayTaskSession[] }>(`/v1/reports/employees/${employeeId}/day-tasks`, {
    query: { business_id: businessId, from, to },
  });
}

export function reportIdleContext(employeeId: string, from: number, to: number) {
  if (isDemo()) return Promise.resolve({ displays: [] as DisplayContext[], background: [] as BackgroundContext[] });
  const path = `/v1/reports/employees/${employeeId}`;
  const query = { from, to };
  return Promise.all([
    request<{ samples: DisplayContext[] }>(`${path}/displays`, { query }),
    request<{ samples: BackgroundContext[] }>(`${path}/background`, { query }),
  ]).then(([displays, background]) => ({ displays: displays.samples, background: background.samples }));
}

export function reportScreenshots(
  employeeId: string,
  from: number,
  to: number,
  limit = 60,
  offset = 0,
  deviceId?: string,
) {
  if (isDemo()) {
    const result = demoScreenshots(employeeId);
    if (!deviceId) return Promise.resolve(result);
    const matching = result.screenshots.filter((shot) =>
      shot.ts >= from && shot.ts < to && shot.device_id === deviceId);
    return Promise.resolve({ screenshots: matching.slice(offset, offset + limit), limit, offset });
  }
  return request<ScreenshotsResponse>(`/v1/reports/employees/${employeeId}/screenshots`, {
    query: { from, to, limit, offset, device_id: deviceId },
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

/** Evidence for one of the demo day's shot pages. */
const demoPage = (i: number, source: string, last: string) => {
  const page = DEMO_PAGE_VISITS[i];
  return { kind: "site" as const, source, title: page.title, minutes: page.minutes, first: page.at, last, url: page.url };
};

const DEMO_AI_SUMMARY: AiSummaryResponse["summaries"][number] = {
  day: new Date().toISOString().slice(0, 10),
  language: "ar",
  final: false,
  built_at: new Date().toISOString(),
  report: {
    metrics: { score: 84, verdict: "good" },
    analysis: {
      summary: "يوم شغل مركّز على مراجعة الكود وحل مشكلة الدفع في صفحة الـ checkout، مع متابعة الفريق على Slack في فترات قصيرة. بعد الضهر اتنقل لمراجعة تصميم Checkout v3 على Figma، وآخر اليوم تابع فشل بناء على GitHub Actions.",
      role_fit: "الشغل مناسب لدور قائد فريق هندسي: مراجعة كود وتوجيه الفريق مع مساهمة مباشرة في الكود.",
      highlights: ["فترات تركيز طويلة الصبح على الكود", "مراجعة طلبَي دمج مهمين في نفس اليوم"],
      concerns: ["فترة خمول طويلة بعد الضهر"],
    },
    work: {
      tasks: [
        {
          title: "إصلاح مشكلة التزامن في صفحة الدفع",
          detail: "مراجعة وتعديل الكود في طلب الدمج #482 وتجربته محليًا.",
          minutes: 142, first: "09:12", last: "12:40", relation: "core", confidence: "high",
          evidence: [
            { kind: "app", source: "VS Code", title: "checkout/session.ts — web-app", minutes: 74, first: "09:12", last: "12:40", url: null },
            demoPage(0, "github.com", "10:58"),
            demoPage(1, "linear.app", "10:44"),
            { kind: "app", source: "Terminal", title: "npm test -- checkout", minutes: 12, first: "10:05", last: "12:31", url: null },
          ],
        },
        {
          title: "مراجعة طلبات دمج الفريق",
          detail: "مراجعة دعم الفواتير بالعربي وكتابة تعليقات.",
          minutes: 48, first: "11:05", last: "15:20", relation: "core", confidence: "high",
          evidence: [
            demoPage(2, "github.com", "11:41"),
            { kind: "site", source: "github.com", title: "Pull requests · northstar/web-app", minutes: 14, first: "15:02", last: "15:20", url: "https://github.com/northstar/web-app/pulls" },
          ],
        },
        {
          title: "متابعة الفريق على Slack",
          detail: "رد على أسئلة الفريق وتنسيق الإصدار.",
          minutes: 46, first: "09:30", last: "17:45", relation: "supporting", confidence: "medium",
          evidence: [
            { kind: "app", source: "Slack", title: "#eng-checkout", minutes: 31, first: "09:30", last: "17:45", url: null },
            { kind: "app", source: "Zoom", title: "Daily stand-up", minutes: 15, first: "10:00", last: "10:15", url: null },
          ],
        },
        {
          title: "مراجعة تصميم Checkout v3",
          detail: "ملاحظات على تدفق الدفع الجديد مع فريق التصميم.",
          minutes: 21, first: "14:12", last: "14:33", relation: "supporting", confidence: "high",
          evidence: [demoPage(3, "figma.com", "14:33")],
        },
        {
          title: "متابعة فشل البناء على CI",
          detail: "تحليل سبب فشل البناء وإعادة تشغيله.",
          minutes: 9, first: "16:30", last: "16:39", relation: "core", confidence: "medium",
          evidence: [demoPage(4, "github.com", "16:39")],
        },
        {
          title: "تصفح YouTube",
          detail: "فيديوهات غير مرتبطة بالشغل وقت الغدا.",
          minutes: 12, first: "13:10", last: "13:22", relation: "non_work", confidence: "medium",
          evidence: [{ kind: "site", source: "youtube.com", title: "YouTube", minutes: 12, first: "13:10", last: "13:22", url: "https://youtube.com" }],
        },
      ],
      ai_assistant_use: [{ tool: "ChatGPT", topics: ["شرح رسالة خطأ في Postgres", "صياغة وصف طلب الدمج"] }],
      expected_work: "قيادة الفريق الهندسي: مراجعة الكود، حل المشاكل الحرجة، وتنسيق الإصدارات مع المنتج والتصميم.",
      match: "matches",
      match_reason: "أغلب الوقت راح في الكود ومراجعة طلبات الدمج ومتابعة الفريق، وده المتوقع من قائد فريق هندسي.",
    },
    hourly: [
      { hour: 9, active_min: 48, idle_min: 6, top_app: "VS Code", top_site: "github.com" },
      { hour: 10, active_min: 52, idle_min: 4, top_app: "VS Code", top_site: "linear.app" },
      { hour: 11, active_min: 55, idle_min: 3, top_app: "VS Code", top_site: "github.com" },
      { hour: 12, active_min: 41, idle_min: 9, top_app: "Terminal", top_site: "github.com" },
      { hour: 13, active_min: 18, idle_min: 34, top_app: "Chrome", top_site: "youtube.com" },
      { hour: 14, active_min: 44, idle_min: 8, top_app: "Figma", top_site: "figma.com" },
      { hour: 15, active_min: 39, idle_min: 12, top_app: "Slack", top_site: "github.com" },
      { hour: 16, active_min: 46, idle_min: 7, top_app: "VS Code", top_site: "github.com" },
      { hour: 17, active_min: 27, idle_min: 11, top_app: "Slack", top_site: null },
    ],
    work_hours: { first_activity: "09:12", last_activity: "17:48", span_hours: 8.6, on_hours: 8.1, active_hours: 6.2, idle_hours: 1.6, idle_pct: 20 },
    input: { keys: 18420, clicks: 3110, scrolls: 940, mouse_px: 1450000 },
    behavior: {
      pattern: "deep_focus",
      metrics: {
        start: "09:12", end: "17:48", active_min: 370, idle_pct: 20, focus_blocks: 4, longest_focus_min: 74,
        deep_work_min: 196, switches_per_hour: 11, interruptions_per_hour: 2, communication_pct: 18, production_pct: 66, non_work_pct: 4,
        longest_idle_min: 34, peak_hour: 11,
      },
      role_norm: {
        skill: "Engineering Lead", peers: 6,
        start: "09:30", end: "18:00", active_min: 340, idle_pct: 18, focus_blocks: 3, longest_focus_min: 52,
        deep_work_min: 150, switches_per_hour: 16, interruptions_per_hour: 5, communication_pct: 27, production_pct: 58, non_work_pct: 6,
        longest_idle_min: 25, peak_hour: 11,
      },
      baseline: {
        days: 14,
        start: "09:05", end: "17:40", active_min: 360, idle_pct: 15, focus_blocks: 4, longest_focus_min: 70,
        deep_work_min: 180, switches_per_hour: 12, interruptions_per_hour: 3, communication_pct: 20, production_pct: 64, non_work_pct: 5,
        longest_idle_min: 22, peak_hour: 10,
      },
      insights: [
        { kind: "strength", title: "تركيز أطول من متوسط الوظيفة", detail: "أطول فترة تركيز كانت ساعة و14 دقيقة الصبح على صفحة الدفع، أكتر من متوسط قادة الفرق بحوالي 40%." },
        { kind: "watch", title: "خمول أطول من المعتاد بعد الضهر", detail: "34 دقيقة خمول متواصلة حوالي الساعة 1، والمعتاد عنده حوالي 22 دقيقة." },
        { kind: "neutral", title: "تواصل أقل من باقي قادة الفرق", detail: "18% من الوقت على Slack وZoom مقابل 27% في المتوسط؛ ممكن يكون يوم تنفيذ مش يوم تنسيق." },
      ],
    },
  },
};
