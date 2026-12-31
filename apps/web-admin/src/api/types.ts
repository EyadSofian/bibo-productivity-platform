// Shapes mirror the backend contract in docs/11-backend-and-sync.md.

export interface PublicBusiness {
  business_id: string;
  name: string;
  owner_name: string;
}

/** Persona of a self-signup owner. Personal users have no account at all. */
export type AccountType = "manager" | "parent";

export interface User {
  id: string;
  email: string;
  username?: string;
  display_name: string;
  account_type: AccountType;
}

export interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
}

export interface AuthResponse {
  user: User;
  tokens: Tokens;
}

/** Legacy storage accepts both values; the management UI always treats members as employees. */
export type BusinessKind = "team" | "family";

/**
 * How employee screens are captured. "privacy" (the default) captures only the
 * frontmost window; "normal" captures every display in full. The backend may
 * still return pre-rename values ("full_screen"/"active_window") — normalize
 * before comparing.
 */
export type ScreenshotMode = "privacy" | "normal";

/** One category of the backend's curated sensitive-app list. */
export interface PrivacyAppCategory {
  key: string;
  apps: string[];
}

export interface Business {
  id: string;
  name: string;
  kind: BusinessKind;
  owner_user_id: string;
  screenshot_retention_days: number | null;
  screenshot_interval_s: number;
  idle_threshold_s: number;
  allow_employee_override: boolean;
  screenshot_mode: string; // normalize to ScreenshotMode before comparing
  screenshot_skip_apps: string[];
  widget_enabled: boolean;
  widget_sections: WidgetSection[];
  notify_new_tasks: boolean;
  /** Minutes without input before the employee is told; 0 = never. */
  idle_alert_minutes: number;
}

/** A part of the desktop widget an owner can show or hide. */
export type WidgetSection = "hours" | "idle" | "task" | "tasks" | "summary" | "attendance" | "messages";

export interface SentMessage {
  id: string;
  body: string;
  created_at: string;
  /** User ids it was sent to. */
  recipients: string[];
  read_count: number;
}

/** What an employee wrote to management from the bubble. */
export interface EmployeeReply {
  id: string;
  body: string;
  created_at: string;
  read: boolean;
  user_id: string;
  name: string;
}

export interface WidgetOverview {
  /** Unread first. Missing from a server older than ticket 179. */
  replies?: EmployeeReply[];
  /** Whether employees' Qodo tasks reach the widget. */
  qodo_linked: boolean;
  messages: SentMessage[];
}

export interface BusinessSettingsPatch {
  widget_enabled?: boolean;
  widget_sections?: WidgetSection[];
  notify_new_tasks?: boolean;
  idle_alert_minutes?: number;
  screenshot_retention_days?: number | null;
  screenshot_interval_s?: number;
  idle_threshold_s?: number;
  allow_employee_override?: boolean;
  screenshot_mode?: ScreenshotMode;
  screenshot_skip_apps?: string[];
}

export interface Employee {
  id: string;
  email: string;
  username?: string;
  display_name: string;
  department_id: string | null;
  department_name: string;
  job_role_id: string | null;
  job_role_name: string;
}

export interface Department {
  id: string;
  business_id: string;
  name: string;
  description: string;
  created_at: string;
  updated_at: string;
}

export interface JobRole extends Department {}

export interface Organization {
  departments: Department[];
  job_roles: JobRole[];
}

export interface OrganizationItemInput {
  business_id: string;
  name: string;
  description: string;
}

export type TaskStatus = "assigned" | "in_progress" | "paused" | "completed" | "cancelled";
export type TaskPriority = "low" | "normal" | "high" | "urgent";

export interface WorkTask {
  id: string;
  business_id: string;
  assignee_user_id: string;
  assignee_name: string;
  title: string;
  description: string;
  work_type: string;
  status: TaskStatus;
  priority: TaskPriority;
  estimated_minutes: number | null;
  due_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
  tracked_seconds: number;
  active_session_id?: string;
}

export interface CreateTaskInput {
  business_id: string;
  assignee_user_id: string;
  title: string;
  description: string;
  work_type?: string;
  priority: TaskPriority;
  estimated_minutes: number | null;
  due_at: string | null;
}

export interface TaskTimelineEvent {
  kind: "app" | "browser";
  ts: number;
  duration_s: number;
  app_name?: string;
  title?: string;
  url?: string;
  recording_id?: string;
  video_offset_ms?: number;
}

export interface TaskTimeline {
  task: WorkTask;
  work_sessions: Array<{ id: string; started_at: string; ended_at?: string; end_reason?: string }>;
  events: TaskTimelineEvent[];
  applications: Array<{ app_name: string; seconds: number }>;
}

export interface TaskInsight {
  code: string;
  tone: "positive" | "neutral" | "watch";
  title: string;
  detail: string;
  evidence: Record<string, unknown>;
}

export interface TaskAnalysis {
  task_id: string;
  generated_at: string;
  tracked_seconds: number;
  observed_active_seconds: number;
  evidence_coverage_pct: number;
  distinct_apps: number;
  baseline_scope: string;
  baseline_samples: number;
  baseline_median_seconds: number | null;
  variance_pct: number | null;
  insights: TaskInsight[];
}

export interface CreateEmployeeResponse {
  employee: Employee;
  business: Business;
}

export interface ReportEmployee {
  id: string;
  email: string;
  username?: string;
  display_name: string;
  role?: "owner" | "employee";
  last_seen: number | null;
  device_id: string | null;
  presence_state: PresenceState;
  current_app: string | null;
  current_window_title: string | null;
  presence_since: number | null;
  presence_seen_at: number | null;
  session_started_at: number | null;
  active_today_s: number;
  active_yesterday_s: number;
  screenshots_today: number;
  screenshots_yesterday: number;
  /** 0–100 share of active time with keyboard input; null when no activity today. */
  focus_pct_today: number | null;
  /** Keystrokes counted in the roster day (counts only). Absent on older backends. */
  keystrokes_today?: number;
  /** Mouse clicks counted in the roster day. Absent on older backends. */
  clicks_today?: number;
  /** Idle seconds in the roster day, from the device-state timeline. Absent on older backends. */
  idle_today_s?: number;
}

export interface ActivitySample {
  ts: number;
  app_name: string;
  window_title: string;
  duration_s: number;
}

export interface AppBreakdown {
  app_name: string;
  duration_s: number;
}

export interface ActivityResponse {
  samples: ActivitySample[];
  breakdown: AppBreakdown[];
}

export type PresenceState = "online" | "active" | "idle" | "offline";

export interface DeviceResourceSnapshot {
  cpu_pct: number;
  memory_used_bytes: number;
  memory_total_bytes: number;
  disk_used_bytes: number;
  disk_total_bytes: number;
  network_rx_bps: number;
  network_tx_bps: number;
  seen_at: number | null;
}

export interface EmployeePresence {
  device_id: string | null;
  state: PresenceState;
  app: string | null;
  window_title: string | null;
  since: number | null;
  seen_at: number | null;
  session_started_at: number | null;
  resources: DeviceResourceSnapshot | null;
}

export type RemoteAssistStatus = "pending" | "active" | "declined" | "ended" | "expired";

export interface RemoteAssistSession {
  id: string;
  device_id: string;
  business_id: string;
  employee_user_id: string;
  owner_user_id: string;
  owner_name: string;
  status: RemoteAssistStatus;
  requested_at: string;
  decided_at: string | null;
  expires_at: string;
  ended_at: string | null;
  end_reason: string | null;
  last_frame_at: string | null;
}

/** One minute of input counts: keys, mouse clicks, scroll events and pointer
 *  travel in screen pixels. The mouse fields are absent on older backends and
 *  on buckets recorded before the agent counted them. */
export interface KeystrokeBucket {
  ts_bucket: number;
  count: number;
  clicks?: number;
  scrolls?: number;
  mouse_px?: number;
}

/** Time spent in one app or site across the business. */
export interface TeamUsage {
  name: string;
  duration_s: number;
  employees: number;
}

/** Business-wide report for the overview (GET /v1/reports/team). */
export interface TeamReport {
  from: number;
  to: number;
  apps: TeamUsage[];
  domains: TeamUsage[];
  input: { keystrokes: number; clicks: number; scrolls: number; mouse_px: number };
  /** Active foreground seconds per hour offset from `from`. Hours with none are omitted. */
  hours: Array<{ hour: number; duration_s: number }>;
}

export interface BrowserVisit {
  device_id?: string;
  ts: number;
  url: string;
  /** Derived by the backend from `url`. Null for the on/off marker rows. */
  domain: string | null;
  page_title: string;
  browser: string;
  duration_s: number;
  /**
   * client_uuid of the screenshot the agent took a few seconds after this page
   * opened ("page shot"). Absent on servers and agents that predate page shots.
   */
  shot_id?: string | null;
}

export interface ScreenshotMeta {
  client_uuid: string;
  /** Device that produced the frame; absent only on older/demo payloads. */
  device_id?: string;
  ts: number;
  /** Server receipt time, used to distinguish a requested live frame. */
  received_at?: number;
  byte_size: number;
  width: number;
  height: number;
  display_id: number;
  /** "page" when taken because a new web page opened; absent means "interval". */
  trigger?: "interval" | "page";
  /** The page a page shot was taken for. */
  page_url?: string | null;
  page_title?: string | null;
}

export interface ScreenshotsResponse {
  screenshots: ScreenshotMeta[];
  limit: number;
  offset: number;
}

/** One employee's day of screenshots built into a video on the server (ADR 0006). */
export interface Timelapse {
  id: string;
  day: string;
  day_start: string;
  day_end: string;
  status: "pending" | "processing" | "ready" | "failed";
  frame_count: number;
  first_shot_at: string | null;
  last_shot_at: string | null;
  duration_ms: number;
  byte_size: number;
  error: string | null;
  built_at: string | null;
  updated_at: string;
  /**
   * Where each screenshot's slide starts in the video, ascending: t_ms is the
   * video offset, ts the unix seconds the screenshot was taken. Null for videos
   * built before the server recorded it.
   */
  timeline?: TimelapseIndexEntry[] | null;
}

export interface TimelapseIndexEntry {
  t_ms: number;
  ts: number;
}

export interface TimelapsesResponse {
  timelapses: Timelapse[];
  /** False when this server cannot build videos (no ffmpeg or screenshots off). */
  enabled: boolean;
  time_zone: string;
}

// Thrown by the client for non-2xx responses so UIs can show inline errors.
export class ApiError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, message: string, body: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

/** One installed agent, as shown in the fleet inventory (F40). Registered as a
 *  side effect of sync; `monitoring_enabled` is managed by the owner. */
export type Device = {
  id: string;
  business_id: string | null;
  user_id: string;
  label: string | null;
  os: string | null;
  agent_version: string | null;
  monitoring_enabled: boolean;
  last_seen_at: string | null;
  disabled_at: string | null;
  deleted_at: string | null;
  user_display_name: string;
  user_login: string;
  recording_state: string | null;
  recording_started_at: string | null;
  /** Whether the bubble is on its screen; null before desktop 1.8.0. */
  widget_state?: "shown" | "shown_setup" | "hidden" | "company_off" | "failed" | "opening" | null;
};

export type MonitoringScopeType = "business" | "department" | "employee" | "device";

export interface MonitoringDetail {
  tracking_key: string;
  tracking_val: unknown;
  days_of_week: number[];
  start_minute: number;
  end_minute: number;
  timezone: string;
  source_profile_id?: string;
  source_profile_name?: string;
}

export interface MonitoringAssignment {
  scope_type: MonitoringScopeType;
  scope_id: string;
}

export interface MonitoringProfile {
  id: string;
  business_id: string;
  name: string;
  description: string;
  parent_id: string | null;
  private: boolean;
  details: MonitoringDetail[];
  assignments: MonitoringAssignment[];
  created_at: string;
  updated_at: string;
}

export type MonitoringProfileInput = Omit<MonitoringProfile, "id" | "created_at" | "updated_at">;

/** One device-state interval, clipped to the requested window. */
export interface OsStateInterval {
  device_id?: string;
  state: "active" | "idle" | "suspended";
  ts: number;
  duration_s: number;
}

export interface DayTaskSession {
  id: string;
  task_id: string;
  title: string;
  device_id?: string;
  start: number;
  end: number;
  end_reason?: "paused" | "completed" | "cancelled" | "switched";
}

export interface DisplayContext {
  device_id: string;
  ts: number;
  duration_s: number;
  display_index: number;
  app_name: string;
  window_title: string | null;
}

export interface BackgroundContext {
  device_id: string;
  ts: number;
  duration_s: number;
  process: string;
}

/**
 * The time budget for a window. The four durations are disjoint and together
 * cover the elapsed part of the window exactly, so they can be shown as a
 * breakdown without any of them being a residual guess.
 *
 * `offline_s` is derived on the backend from gaps in the timeline: a
 * disconnected agent cannot report its own disconnection.
 */
export interface OsStateTotals {
  active_s: number;
  idle_s: number;
  suspended_s: number;
  offline_s: number;
  covered_s: number;
  elapsed_s: number;
}

export interface OsStateReport {
  totals: OsStateTotals;
  first_activity: number | null;
  last_activity: number | null;
  intervals: OsStateInterval[];
}

/* ---------- AI day summary (ticket 158) ---------- */

/**
 * One app or site the AI tied to a task. Older reports carry only source and
 * title; the rest arrived with the layered card (up to 10, most minutes first).
 */
export interface AiEvidence {
  kind?: "app" | "site";
  source: string;
  title: string;
  minutes?: number;
  /** "HH:MM", local to the business's day. */
  first?: string | null;
  last?: string | null;
  /** The page's address for sites; matched to the day's page shots. */
  url?: string | null;
}

export interface AiTask {
  title: string;
  detail: string;
  minutes: number;
  first: string | null;
  last: string | null;
  relation: "core" | "supporting" | "non_work" | "unclear";
  confidence: "high" | "medium" | "low";
  evidence: AiEvidence[];
}

export type AiBehaviorPattern = "deep_focus" | "communicator" | "fragmented" | "steady" | "light_day" | "mixed";

/** How the day was worked, measured by the AI service from the raw activity. */
export interface AiBehaviorMetrics {
  /** "HH:MM" of the first and last activity. */
  start: string | null;
  end: string | null;
  active_min: number;
  idle_pct: number;
  focus_blocks: number;
  longest_focus_min: number;
  deep_work_min: number;
  switches_per_hour: number;
  /** Breaks out of the work (to chat or non-work) per active hour; absent before ticket 167. */
  interruptions_per_hour?: number;
  communication_pct: number;
  production_pct: number;
  non_work_pct: number;
  longest_idle_min: number;
  peak_hour: number | null;
}

export type AiBehaviorMetricKey = keyof AiBehaviorMetrics;

/** A reference day: the same metrics as numbers (start/end may be "HH:MM"). */
export type AiBehaviorReference = { [K in AiBehaviorMetricKey]?: number | string | null };

export interface AiBehavior {
  pattern: AiBehaviorPattern;
  metrics: AiBehaviorMetrics;
  /** The average of peers with the same skill/role. */
  role_norm: (AiBehaviorReference & { skill?: string; peers?: number }) | null;
  /** This employee's own usual day. */
  baseline: (AiBehaviorReference & { days?: number }) | null;
  insights: Array<{ kind: "strength" | "watch" | "neutral"; title: string; detail: string }>;
}

export interface AiHour {
  hour: number;
  active_min: number;
  idle_min: number;
  top_app?: string | null;
  top_site?: string | null;
}

export interface AiDayReport {
  metrics?: { score: number | null; verdict: string };
  analysis: { summary: string; role_fit: string; highlights: string[]; concerns: string[] } | null;
  work: {
    tasks: AiTask[];
    ai_assistant_use: Array<{ tool: string; topics: string[] }>;
    expected_work: string;
    match: "matches" | "partly" | "does_not_match" | "not_enough_data";
    match_reason: string;
  } | null;
  hourly?: AiHour[] | null;
  work_hours?: {
    first_activity: string | null;
    last_activity: string | null;
    span_hours: number;
    on_hours: number;
    active_hours: number;
    idle_hours: number;
    idle_pct: number;
  } | null;
  input?: { keys: number; clicks: number; scrolls: number; mouse_px: number } | null;
  /** Absent on reports built before the layered card. */
  behavior?: AiBehavior | null;
}

export interface AiSummaryResponse {
  summaries: Array<{ day: string; language: string; final: boolean; built_at: string; report: AiDayReport }>;
}

// ---------- departments from Odoo (ticket 159) ----------

export interface OdooDepartmentManager {
  name: string;
  /** The BiBo user the head of department is, when linked. */
  user_id: string | null;
  /** Odoo sets no head: this is the direct manager most of the department reports to. */
  inferred?: boolean;
}

/** An Odoo hr.department of a business the caller owns. `id` is the Odoo id. */
export interface OdooDepartment {
  id: number;
  business_id: string;
  name: string;
  /** Odoo complete_name, e.g. "Board / CEO / Sales". */
  path: string;
  parent_id: number | null;
  manager: OdooDepartmentManager;
  /** Active Odoo employees in this department (not counting sub-departments). */
  employees_total: number;
  /** BiBo users linked to employees in it. */
  tracked_user_ids: string[];
}

export interface OdooDepartmentChild {
  id: number;
  name: string;
  employees_total: number;
}

export interface OdooDepartmentEmployee {
  odoo_id: number;
  name: string;
  name_ar: string;
  job: string;
  email: string;
  /** Direct manager's name from Odoo. */
  manager: string;
  user_id: string | null;
}

export interface OdooDepartmentDetail {
  department: OdooDepartment;
  children: OdooDepartmentChild[];
  employees: OdooDepartmentEmployee[];
}
