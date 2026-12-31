//! Tauri commands — the bridge the web UI calls into.
//!
//! Queries over stored data (activity, screenshots, browser visits), permission
//! status, settings, pause/resume, and export. Filled in across later tasks.

use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use serde::Serialize;
use tauri::{Emitter, State};

use crate::platform::{self, CapabilityRow, Permission};
use crate::storage::Db;
use crate::trackers::TrackerControl;

/// Temporary smoke-test command kept from the scaffold; remove once real
/// commands exist (task 9+).
#[tauri::command]
pub fn ping() -> String {
    "ctracking: ok".to_string()
}

#[tauri::command]
pub fn remote_assist_status(
    state: State<Arc<crate::sync::remote_assist::RemoteAssistState>>,
) -> Option<crate::sync::remote_assist::RemoteAssistStatus> {
    state.status()
}

#[tauri::command]
pub fn stop_remote_assist(
    state: State<Arc<crate::sync::remote_assist::RemoteAssistState>>,
) -> Result<(), String> {
    if state.request_stop() {
        Ok(())
    } else {
        Err("no active remote assistance session".to_string())
    }
}

/// Pause or resume all tracking. Routed through the tray helper so the menu bar
/// indicator and the dashboard pill stay in sync.
#[tauri::command]
pub fn set_paused(paused: bool, app: tauri::AppHandle) -> Result<(), String> {
    if crate::tray::set_user_paused(&app, paused) {
        Ok(())
    } else {
        Err("tracking is managed by your organization".to_string())
    }
}

/// UI reports whether the user is still on the setup surfaces (welcome/login/
/// onboarding). Pauses tracking there and gates the tray Start item.
#[tauri::command]
pub fn set_in_setup(in_setup: bool, app: tauri::AppHandle) {
    crate::tray::set_in_setup(&app, in_setup);
}

/// Product analytics from the web UI (e.g. `app_active`, `ui_click`). Reuses the same
/// Aptabase pipeline as `app_started` — per-launch session, batching, offline
/// queue. Fire-and-forget: never fails the caller. `props` carry event-specific fields.
#[tauri::command]
pub fn track_event(
    name: String,
    props: Option<serde_json::Value>,
    app: tauri::AppHandle,
    settings: State<Arc<crate::settings::SettingsState>>,
    session: State<crate::analytics::AnalyticsSession>,
) {
    use tauri::Manager;
    let locale = settings.current.lock().unwrap().locale.clone();
    let Ok(data_dir) = app.path().app_data_dir() else {
        return;
    };
    crate::analytics::track_event(
        name,
        locale,
        session.0.clone(),
        data_dir.join("analytics-queue"),
        props,
    );
}

#[tauri::command]
pub fn is_paused(control: State<Arc<TrackerControl>>) -> bool {
    control.is_capture_paused()
}

/// Current tracking state for the UI: "tracking" | "idle" | "paused".
#[tauri::command]
pub fn tracking_state(control: State<Arc<TrackerControl>>) -> String {
    if control.is_capture_paused() {
        "paused"
    } else if platform::idle_seconds() >= control.idle_threshold_s.load(Ordering::Relaxed) as f64 {
        "idle"
    } else {
        "tracking"
    }
    .to_string()
}

// ---------- permissions ----------

/// The setup/consent rows for the current OS (see docs/12 §2). macOS returns the 3
/// TCC rows with live grant/deny state; Windows returns capture/consent rows derived
/// from the user's opt-out settings. The React screen renders whatever it's given.
/// Cheap; the UI polls it.
#[tauri::command]
pub fn permissions_status(
    settings: State<Arc<crate::settings::SettingsState>>,
) -> Vec<CapabilityRow> {
    let s = settings.current.lock().unwrap().clone();
    platform::capability_rows(&s)
}

/// Open the System Settings pane for the given permission key
/// (`accessibility` | `input_monitoring` | `screen_recording`).
#[tauri::command]
pub fn open_permission_settings(which: String) -> Result<(), String> {
    let p = Permission::from_key(&which).ok_or_else(|| format!("unknown permission: {which}"))?;
    platform::open_settings(p);
    Ok(())
}

/// Trigger the first-time Screen Recording prompt (the only one requestable in-app).
#[tauri::command]
pub fn request_screen_recording() -> bool {
    platform::request_screen_recording()
}

/// Request Input Monitoring — registers the app in the list and prompts.
#[tauri::command]
pub fn request_input_monitoring() -> bool {
    platform::request_input_monitoring()
}

/// Request Accessibility — registers the app in the list and prompts.
#[tauri::command]
pub fn request_accessibility() -> bool {
    platform::request_accessibility()
}

// ---------- settings ----------

#[tauri::command]
pub fn get_settings(
    state: State<Arc<crate::settings::SettingsState>>,
) -> crate::settings::Settings {
    state.current.lock().unwrap().clone()
}

/// Persist the chosen UI locale and re-translate the native tray to match. Called
/// by the in-app language switcher so the menu-bar item follows the app's language.
#[tauri::command]
pub fn set_locale(
    locale: String,
    app: tauri::AppHandle,
    state: State<Arc<crate::settings::SettingsState>>,
) -> Result<(), String> {
    {
        let mut cur = state.current.lock().unwrap();
        cur.locale = locale.clone();
        crate::settings::save(&state.path, &cur).map_err(err)?;
    }
    crate::tray::relabel(&app);
    let _ = app.emit("locale-changed", locale);
    crate::notices::refresh(&app);
    Ok(())
}

/// Persist new settings and apply them live to the trackers + ingest server.
#[tauri::command]
pub fn set_settings(
    mut value: crate::settings::Settings,
    app: tauri::AppHandle,
    state: State<Arc<crate::settings::SettingsState>>,
    control: State<Arc<TrackerControl>>,
) -> Result<(), String> {
    // The UI's settings payload doesn't carry `locale` (it's owned by `set_locale`),
    // so preserve the persisted value instead of letting serde's default reset it.
    let persisted = state.current.lock().unwrap().clone();
    value.locale = persisted.locale.clone();
    // Same for the widget: it saves its own position and switches.
    value.widget = persisted.widget.clone();
    value.managed_locked = persisted.managed_locked;
    // The still-capture retirement is not a user setting. Only apply_org_policy
    // may change it, so a settings payload -- however it was constructed -- can
    // never bring the stored-screenshot pipeline back (docs/adr/0002).
    value.still_capture_enabled = persisted.still_capture_enabled;
    // When the org controls capture settings, ignore changes to those fields —
    // the rest (theme, dock, etc.) still apply.
    if state.managed.lock().unwrap().locked() {
        let cur = state.current.lock().unwrap().clone();
        value.screenshot_interval_s = cur.screenshot_interval_s;
        value.idle_threshold_s = cur.idle_threshold_s;
        value.screenshot_retention_days = cur.screenshot_retention_days;
        value.screenshot_mode = cur.screenshot_mode;
        value.screenshot_skip_apps = cur.screenshot_skip_apps;
        value.capture_screenshots = cur.capture_screenshots;
        value.count_keystrokes = cur.count_keystrokes;
        value.capture_browser_urls = cur.capture_browser_urls;
        value.domain_only = cur.domain_only;
    }
    crate::settings::apply(&value, &control);
    crate::apply_dock_policy(&app, value.hide_dock);
    crate::settings::save(&state.path, &value).map_err(err)?;
    *state.current.lock().unwrap() = value;
    Ok(())
}

/// Fetch the org capture policy and, if it's locked (managed and override not
/// allowed), apply it to the live settings + trackers. Returns the managed status so
/// the UI can lock the corresponding controls. Standalone users keep local defaults.
#[tauri::command]
pub async fn apply_org_policy(
    settings: State<'_, Arc<crate::settings::SettingsState>>,
    auth: State<'_, Arc<AuthState>>,
    control: State<'_, Arc<TrackerControl>>,
) -> Result<crate::settings::CaptureManaged, String> {
    let client = BackendClient::new(backend_url(), auth.inner().clone());
    let policy = client.fetch_policy().await?;

    let status = crate::settings::CaptureManaged {
        managed: policy.managed,
        allow_employee_override: policy.allow_employee_override,
        family: policy.kind.as_deref() == Some("family"),
    };
    *settings.managed.lock().unwrap() = status;
    control
        .managed_locked
        .store(status.locked(), Ordering::Relaxed);

    // Persist the lock itself even when the policy was just unlocked. It must
    // survive offline restarts, and a stale lock must clear after an admin change.
    //
    // The still-capture retirement rides along here, OUTSIDE the `locked` branch
    // below, because it is a platform decision rather than an org preference:
    // allow_employee_override must not be able to bring stored screenshots back.
    // A backend that omits the field is read as "still retired" (None -> false),
    // so an older server can never re-enable capture by silence.
    {
        let mut s = settings.current.lock().unwrap();
        s.managed_locked = status.locked();
        s.still_capture_enabled = policy.managed && policy.still_capture_enabled.unwrap_or(false);
        crate::settings::apply(&s, &control);
        let _ = crate::settings::save(&settings.path, &s);
    }

    if status.locked() {
        let mut s = settings.current.lock().unwrap().clone();
        if let Some(v) = policy.screenshot_interval_s {
            s.screenshot_interval_s = v;
        }
        if let Some(v) = policy.idle_threshold_s {
            s.idle_threshold_s = v;
        }
        // None retention = "keep forever" on the backend; leave the local value.
        if let Some(v) = policy.screenshot_retention_days {
            s.screenshot_retention_days = v;
        }
        if let Some(v) = policy.screenshot_mode {
            s.screenshot_mode = v;
        }
        if let Some(v) = policy.screenshot_skip_apps {
            s.screenshot_skip_apps = v;
        }
        crate::settings::apply(&s, &control);
        let _ = crate::settings::save(&settings.path, &s);
        *settings.current.lock().unwrap() = s;
    }
    Ok(status)
}

/// Current org capture-policy status for the UI (to lock/unlock the controls).
#[tauri::command]
pub fn capture_policy(
    settings: State<Arc<crate::settings::SettingsState>>,
) -> crate::settings::CaptureManaged {
    *settings.managed.lock().unwrap()
}

/// The curated sensitive-app list for the Settings UI (grouped by category):
/// skip-list suggestions and the privacy-mode prefill. Fetched from the backend
/// so the rules stay server-controlled; falls back to the baked-in copy offline.
#[tauri::command]
pub async fn privacy_apps() -> Result<Vec<crate::sync::client::PrivacyAppCategory>, String> {
    Ok(crate::fetch_privacy_apps_or_baked().await)
}

/// Browser ingest link info for Settings (active port + whether a token exists).
#[derive(Serialize)]
pub struct BrowserLinkInfo {
    pub port: Option<u16>,
    pub token_active: bool,
}

#[tauri::command]
pub fn browser_link(link: State<crate::server::BrowserLink>) -> BrowserLinkInfo {
    BrowserLinkInfo {
        port: link.port,
        token_active: !link.token.is_empty(),
    }
}

/// Capture a screenshot of every display right now. Returns how many were saved.
#[tauri::command]
pub fn capture_now(
    app: tauri::AppHandle,
    db: State<Arc<Db>>,
    control: State<Arc<TrackerControl>>,
) -> Result<usize, String> {
    use tauri::Manager;
    let dir = app.path().app_data_dir().map_err(err)?.join("screenshots");
    Ok(crate::trackers::capture_once(&db, &dir, &control))
}

// ---------- dashboard ----------

#[derive(Serialize)]
pub struct AppTotal {
    pub app_name: String,
    pub total_s: i64,
}

#[derive(Serialize)]
pub struct Seg {
    pub ts: i64,
    pub app_name: String,
    pub duration_s: i64,
}

#[derive(Serialize)]
pub struct DashboardData {
    pub total_active_s: i64,
    /// From the device-state timeline, the source the owner's dashboard uses.
    pub idle_s: i64,
    pub top_app: Option<String>,
    pub by_app: Vec<AppTotal>,
    pub timeline: Vec<Seg>,
    pub keypresses: i64,
    pub screenshots: i64,
}

/// Aggregated activity for the half-open window `[from_ts, to_ts)`.
#[tauri::command]
pub fn dashboard_data(
    from_ts: i64,
    to_ts: i64,
    db: State<Arc<Db>>,
    control: State<Arc<TrackerControl>>,
) -> Result<DashboardData, String> {
    let samples = db.activity_between(from_ts, to_ts).map_err(err)?;

    let mut by_app_map: HashMap<String, i64> = HashMap::new();
    let mut total_active_s = 0i64;
    let mut timeline = Vec::with_capacity(samples.len());
    for s in &samples {
        *by_app_map.entry(s.app_name.clone()).or_insert(0) += s.duration_s;
        total_active_s += s.duration_s;
        timeline.push(Seg {
            ts: s.ts,
            app_name: s.app_name.clone(),
            duration_s: s.duration_s,
        });
    }

    let mut by_app: Vec<AppTotal> = by_app_map
        .into_iter()
        .map(|(app_name, total_s)| AppTotal { app_name, total_s })
        .collect();
    by_app.sort_by_key(|app| std::cmp::Reverse(app.total_s));
    let top_app = by_app.first().map(|a| a.app_name.clone());

    // The timeline's active time once it has any, app time until then. The
    // interval still open is included, so this matches the desktop widget.
    let open = *control.open_state.read().unwrap();
    let (active_s, idle_s) = db.os_state_totals(from_ts, to_ts, open).map_err(err)?;
    if active_s > 0 {
        total_active_s = active_s;
    }

    let keypresses = db
        .keystrokes_between(from_ts, to_ts)
        .map_err(err)?
        .iter()
        .map(|(_, c)| *c)
        .sum();
    let screenshots = db.screenshots_between(from_ts, to_ts).map_err(err)?.len() as i64;

    Ok(DashboardData {
        total_active_s,
        idle_s,
        top_app,
        by_app,
        timeline,
        keypresses,
        screenshots,
    })
}

/// Screenshots captured in `[from_ts, to_ts)` (newest first), for the gallery.
#[tauri::command]
pub fn screenshot_list(
    from_ts: i64,
    to_ts: i64,
    db: State<Arc<Db>>,
) -> Result<Vec<crate::storage::Screenshot>, String> {
    let mut rows = db.screenshots_between(from_ts, to_ts).map_err(err)?;
    rows.reverse(); // newest first
    Ok(rows)
}

/// Browser visits in `[from_ts, to_ts)` (newest first).
#[tauri::command]
pub fn browser_visits(
    from_ts: i64,
    to_ts: i64,
    db: State<Arc<Db>>,
) -> Result<Vec<crate::storage::BrowserVisit>, String> {
    let mut rows = db.browser_visits_between(from_ts, to_ts).map_err(err)?;
    rows.reverse();
    Ok(rows)
}

/// Per-minute keystroke buckets `[ts_bucket, count]` in `[from_ts, to_ts)`.
#[tauri::command]
pub fn keystroke_buckets(
    from_ts: i64,
    to_ts: i64,
    db: State<Arc<Db>>,
) -> Result<Vec<(i64, i64)>, String> {
    db.keystrokes_between(from_ts, to_ts).map_err(err)
}

#[derive(Serialize)]
struct KeystrokeRow {
    ts_bucket: i64,
    count: i64,
}

/// Export all tables to a single JSON document under `dir`, limited to
/// `[from_ts, to_ts)`. User-triggered only.
#[tauri::command]
pub fn export_json(
    dir: String,
    from_ts: i64,
    to_ts: i64,
    db: State<Arc<Db>>,
) -> Result<ExportSummary, String> {
    export_json_to_dir(&db, &dir, from_ts, to_ts)
}

/// Testable core of [`export_json`].
pub fn export_json_to_dir(
    db: &Db,
    dir: &str,
    from_ts: i64,
    to_ts: i64,
) -> Result<ExportSummary, String> {
    use std::path::Path;
    let activity = db.activity_between(from_ts, to_ts).map_err(err)?;
    let keystrokes: Vec<KeystrokeRow> = db
        .keystrokes_between(from_ts, to_ts)
        .map_err(err)?
        .into_iter()
        .map(|(ts_bucket, count)| KeystrokeRow { ts_bucket, count })
        .collect();
    let screenshots = db.screenshots_between(from_ts, to_ts).map_err(err)?;
    let visits = db.browser_visits_between(from_ts, to_ts).map_err(err)?;

    let rows = activity.len() + keystrokes.len() + screenshots.len() + visits.len();
    let doc = serde_json::json!({
        "activity_sample": serde_json::to_value(&activity).map_err(err)?,
        "keystroke_bucket": serde_json::to_value(&keystrokes).map_err(err)?,
        "screenshot": serde_json::to_value(&screenshots).map_err(err)?,
        "browser_visit": serde_json::to_value(&visits).map_err(err)?,
    });

    let path = Path::new(dir).join("employeetrack_export.json");
    std::fs::write(&path, serde_json::to_string_pretty(&doc).map_err(err)?).map_err(err)?;

    Ok(ExportSummary {
        dir: dir.to_string(),
        files: vec![FileResult {
            name: "employeetrack_export.json".into(),
            rows,
        }],
    })
}

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

// ---------- auth / session (task 51) ----------

use crate::sync::auth::{AuthState, Session};
use crate::sync::client::{BackendClient, EmployeeTask, MyWork, PublicBusiness};

/// The backend base URL (compile-time default; env override for dev).
fn backend_url() -> String {
    crate::settings::backend_base_url()
}

/// The web signup wizard URL, opened in the system browser from the desktop
/// welcome/login screens. The web admin is served under `/admin` on the backend.
#[tauri::command]
pub fn signup_url() -> String {
    format!("{}/admin/signup", backend_url().trim_end_matches('/'))
}

/// `GET /v1/public/businesses` — the login picker's list of companies/owners.
#[tauri::command]
pub async fn list_businesses(
    auth: State<'_, Arc<AuthState>>,
) -> Result<Vec<PublicBusiness>, String> {
    let client = BackendClient::new(backend_url(), auth.inner().clone());
    client.list_businesses().await
}

/// Log in and persist the session to disk. Wrong credentials surface a clear error
/// and store nothing.
#[tauri::command]
pub async fn login(
    email: String,
    password: String,
    business_id: Option<String>,
    app: tauri::AppHandle,
    auth: State<'_, Arc<AuthState>>,
) -> Result<Session, String> {
    let config = managed_config();
    let business_id = config.local_organization().or(business_id.as_deref());
    let client = BackendClient::new(backend_url(), auth.inner().clone());
    let session = client.login(&email, &password, business_id).await?;
    auth.store(session.clone())?;
    // The bubble comes with the sign-in, not with the end of the setup.
    crate::notices::refresh(&app);
    Ok(session)
}

/// Clear the stored session and revoke it on the server.
#[tauri::command]
pub async fn logout(
    app: tauri::AppHandle,
    auth: State<'_, Arc<AuthState>>,
    control: State<'_, Arc<TrackerControl>>,
) -> Result<(), String> {
    if control.managed_locked.load(Ordering::Relaxed) {
        return Err("sign out is disabled by your organization".to_string());
    }
    BackendClient::new(backend_url(), auth.inner().clone())
        .logout_remote()
        .await;
    let cleared = auth.clear();
    crate::notices::refresh(&app);
    cleared
}

/// Sign in with the organization's LDAP directory credentials.
#[tauri::command]
pub async fn ldap_login(
    business_id: String,
    username: String,
    password: String,
    app: tauri::AppHandle,
    auth: State<'_, Arc<AuthState>>,
) -> Result<Session, String> {
    if managed_config().local_organization().is_some() {
        return Err("This installation uses your Bebo Productivity account.".into());
    }
    let client = BackendClient::new(backend_url(), auth.inner().clone());
    let session = client
        .ldap_login(business_id.trim(), username.trim(), &password, &os_user(), "", "")
        .await?;
    auth.store(session.clone())?;
    // The bubble comes with the sign-in, not with the end of the setup.
    crate::notices::refresh(&app);
    Ok(session)
}

/// Sign the current OS user in automatically on an enrolled, IT-managed device,
/// with no password and no interaction. Returns `None` whenever automatic
/// sign-in does not apply (no managed company, org hasn't enabled it, the device
/// cannot be enrolled, or the directory declines), so the caller falls back to
/// the normal sign-in screen. Never surfaces an error to the user.
#[tauri::command]
pub async fn managed_auto_login(
    app: tauri::AppHandle,
    auth: State<'_, Arc<AuthState>>,
    settings: State<'_, Arc<crate::settings::SettingsState>>,
) -> Result<Option<Session>, String> {
    let cfg = managed_config();
    if cfg.local_organization().is_some() {
        return Ok(None);
    }
    let Some(org) = cfg.organization_id.filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let client = BackendClient::new(backend_url(), auth.inner().clone());
    // Only proceed when the organization has turned on managed passwordless and
    // LDAP is actually ready (both reported by auth-options).
    match client.auth_options(org.trim()).await {
        Ok(opts) if opts.passwordless && opts.ldap_available => {}
        _ => return Ok(None),
    }

    let (device_id, mut device_secret) = {
        let s = settings.current.lock().unwrap();
        (s.device_id.clone(), s.managed_device_secret.clone())
    };
    if device_id.is_empty() {
        return Ok(None);
    }

    // Enroll on first contact if IT shipped a one-time enrollment token.
    if device_secret.is_empty() {
        let Some(token) = cfg.enrollment_token.filter(|s| !s.is_empty()) else {
            return Ok(None);
        };
        match client
            .enroll_device(token.trim(), &device_id, &host_name(), os_name(), agent_version())
            .await
        {
            Ok(secret) => {
                device_secret = secret;
                let mut s = settings.current.lock().unwrap();
                s.managed_device_secret = device_secret.clone();
                let _ = crate::settings::save(&settings.path, &s);
            }
            Err(_) => return Ok(None),
        }
    }
    if device_secret.is_empty() {
        return Ok(None);
    }

    match client
        .ldap_login(org.trim(), &os_user(), "", &os_user(), &device_id, &device_secret)
        .await
    {
        Ok(session) => {
            auth.store(session.clone())?;
            // The bubble comes with the sign-in, not with the end of the setup.
            crate::notices::refresh(&app);
            Ok(Some(session))
        }
        // Any refusal (ineligible, disabled, directory down) falls back to the
        // normal sign-in screen rather than blocking the employee.
        Err(_) => Ok(None),
    }
}

/// Which sign-in methods a company offers.
#[tauri::command]
pub async fn auth_options(
    business_id: String,
    auth: State<'_, Arc<AuthState>>,
) -> Result<crate::sync::client::AuthOptions, String> {
    BackendClient::new(backend_url(), auth.inner().clone())
        .auth_options(business_id.trim())
        .await
}

/// Organization preset by IT, so employees don't pick their company:
/// `CTRACKING_ORG_ID`, else `managed.json` (`{"organization_id": "..."}`) in
/// `%ProgramData%\BiBoTracking` (Windows) or
/// `/Library/Application Support/BiBoTracking` (macOS). Only non-secret data.
#[derive(serde::Serialize, Default)]
pub struct ManagedConfig {
    pub organization_id: Option<String>,
    pub auth_provider: Option<String>,
    /// One-time enrollment token (`bet_…`) IT places in managed.json so the
    /// device can enroll itself for passwordless sign-in. Not returned to the UI
    /// for display — used only by the auto-login flow. Consumed on first run.
    #[serde(skip)]
    pub enrollment_token: Option<String>,
}

impl ManagedConfig {
    pub(crate) fn local_organization(&self) -> Option<&str> {
        if self.auth_provider.as_deref() == Some("local") {
            return self.organization_id.as_deref();
        }
        None
    }
}

#[tauri::command]
pub fn managed_config() -> ManagedConfig {
    let env_token = std::env::var("CTRACKING_ENROLLMENT_TOKEN")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let Ok(id) = std::env::var("CTRACKING_ORG_ID") {
        if !id.trim().is_empty() {
            return ManagedConfig {
                organization_id: Some(id.trim().to_string()),
                auth_provider: Some("ldap".into()),
                enrollment_token: env_token,
            };
        }
    }
    #[cfg(target_os = "windows")]
    let dir = std::env::var("ProgramData")
        .map(|p| std::path::PathBuf::from(p).join("BiBoTracking"))
        .ok();
    #[cfg(target_os = "macos")]
    let dir = Some(std::path::PathBuf::from(
        "/Library/Application Support/BiBoTracking",
    ));
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    let dir: Option<std::path::PathBuf> = None;
    let Some(path) = dir.map(|d| d.join("managed.json")) else {
        return ManagedConfig::default();
    };
    let Ok(text) = std::fs::read_to_string(path) else {
        return ManagedConfig::default();
    };
    let v: serde_json::Value = serde_json::from_str(&text).unwrap_or_default();
    let get = |k: &str| {
        v.get(k)
            .and_then(|x| x.as_str())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };
    ManagedConfig {
        organization_id: get("organization_id"),
        auth_provider: get("auth_provider"),
        enrollment_token: env_token.or_else(|| get("enrollment_token")),
    }
}

/// The signed-in OS account, recorded on the server session for support and
/// audit. On a managed passwordless sign-in it also names the directory user the
/// enrolled device is asserting. On Windows `USERNAME` is the sAMAccountName,
/// which matches the directory's username attribute.
fn os_user() -> String {
    std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_default()
}

/// Best-effort machine hostname, recorded on enrollment for the admin device list.
fn host_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_default()
}

fn os_name() -> &'static str {
    std::env::consts::OS
}

fn agent_version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

/// The current session, or `None` when logged out. Drives the login UI.
#[tauri::command]
pub fn current_session(auth: State<Arc<AuthState>>) -> Option<Session> {
    auth.session()
}

/// Email of a session the server ended, or `None`. The UI shows the sign-in form.
#[tauri::command]
pub fn expired_session(auth: State<Arc<AuthState>>) -> Option<String> {
    auth.expired_email()
}

#[tauri::command]
pub async fn tasks_mine(auth: State<'_, Arc<AuthState>>) -> Result<Vec<EmployeeTask>, String> {
    BackendClient::new(backend_url(), auth.inner().clone())
        .tasks_mine()
        .await
}

/// What the signed-in person worked on, from the server's analysis of their day.
#[tauri::command]
pub async fn my_work(
    from_ts: i64,
    to_ts: i64,
    lang: String,
    auth: State<'_, Arc<AuthState>>,
) -> Result<MyWork, String> {
    BackendClient::new(backend_url(), auth.inner().clone())
        .my_work(from_ts, to_ts, &lang)
        .await
}

#[tauri::command]
pub async fn task_action(
    task_id: String,
    action: String,
    app: tauri::AppHandle,
    auth: State<'_, Arc<AuthState>>,
    settings: State<'_, Arc<crate::settings::SettingsState>>,
    media: State<'_, Arc<crate::media::MediaStatus>>,
) -> Result<EmployeeTask, String> {
    if action != "start" && action != "pause" && action != "complete" {
        return Err("unknown task action".to_string());
    }
    let device_id = settings.current.lock().unwrap().device_id.clone();
    let task = BackendClient::new(backend_url(), auth.inner().clone())
        .task_action(&task_id, &action, &device_id)
        .await?;
    if action == "start" {
        crate::tray::set_paused(&app, false);
        media
            .stop_requested
            .store(false, std::sync::atomic::Ordering::Release);
    }
    let _ = app.emit("tasks-changed", ());
    crate::notices::refresh(&app);
    Ok(task)
}

// ---------- desktop widget ----------

#[derive(Serialize)]
pub struct WidgetTotals {
    pub active_s: i64,
    pub idle_s: i64,
    /// Active seconds in each hour since `from_ts`.
    pub hours: Vec<i64>,
}

/// Active and idle seconds in `[from_ts, to_ts)`, up to this moment.
#[tauri::command]
pub fn widget_totals(
    from_ts: i64,
    to_ts: i64,
    db: State<Arc<Db>>,
    control: State<Arc<TrackerControl>>,
) -> Result<WidgetTotals, String> {
    let open = *control.open_state.read().unwrap();
    let (active_s, idle_s) = db.os_state_totals(from_ts, to_ts, open).map_err(err)?;
    let hours = db.active_by_hour(from_ts, to_ts, open).map_err(err)?;
    Ok(WidgetTotals {
        active_s,
        idle_s,
        hours,
    })
}

#[tauri::command]
pub fn hide_widget(app: tauri::AppHandle) {
    crate::widget::set_enabled(&app, false);
}

/// What the widget shows from the server, limited to what the owner allows.
#[tauri::command]
pub fn widget_feed(
    settings: State<Arc<crate::settings::SettingsState>>,
    notices: State<Arc<crate::notices::NoticeState>>,
) -> crate::notices::WidgetView {
    crate::notices::view(&settings, &notices)
}

/// `notice` is "idle", "tasks" or a message id.
#[tauri::command]
pub fn dismiss_notice(
    notice: String,
    app: tauri::AppHandle,
    state: State<Arc<crate::notices::NoticeState>>,
) {
    state.dismiss(&app, &notice);
}

/// Open a task where it lives: in Qodo, or in this app. The page names the task;
/// the address comes from the server's own answer.
#[tauri::command]
pub fn open_task(
    task: String,
    app: tauri::AppHandle,
    state: State<Arc<crate::notices::NoticeState>>,
) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    match state.task_url(&task) {
        Some(url) => app.opener().open_url(url, None::<&str>).map_err(err),
        None => {
            crate::tray::show_main(&app);
            Ok(())
        }
    }
}

/// Size the bubble's window to what it draws: "bubble", "peek" or "panel".
#[tauri::command]
pub async fn fit_bubble(width: f64, height: f64, mode: String, window: tauri::WebviewWindow) {
    crate::widget::fit(&window, width, height, &mode);
}

/// Ask the lead distribution system for leads: "fresh" or "old". An error is one of
/// the server's words ("no_fresh", "too_many") or "failed".
#[tauri::command]
pub async fn request_leads(
    kind: String,
    auth: State<'_, Arc<AuthState>>,
    notices: State<'_, Arc<crate::notices::NoticeState>>,
) -> Result<(), String> {
    BackendClient::new(backend_url(), auth.inner().clone())
        .request_leads(&kind)
        .await?;
    notices.read_now().await;
    Ok(())
}

/// Write to management. An error is "too_many" or "failed".
#[tauri::command]
pub async fn send_message(
    body: String,
    auth: State<'_, Arc<AuthState>>,
    notices: State<'_, Arc<crate::notices::NoticeState>>,
) -> Result<(), String> {
    BackendClient::new(backend_url(), auth.inner().clone())
        .send_message(&body)
        .await?;
    notices.read_now().await;
    Ok(())
}

#[tauri::command]
pub async fn cancel_lead_request(
    id: String,
    auth: State<'_, Arc<AuthState>>,
    notices: State<'_, Arc<crate::notices::NoticeState>>,
) -> Result<(), String> {
    BackendClient::new(backend_url(), auth.inner().clone())
        .cancel_lead_request(&id)
        .await?;
    notices.read_now().await;
    Ok(())
}

#[tauri::command]
pub fn open_main(app: tauri::AppHandle) {
    crate::tray::show_main(&app);
}

// ---------- sync status (task 53) ----------

#[derive(Serialize)]
pub struct SyncStatusView {
    pub last_sync_ts: i64,
    pub pending: u64,
    pub last_error: String,
}

/// Last sync time, pending count, and last error for the UI / menu bar.
#[tauri::command]
pub fn sync_status(status: State<Arc<crate::sync::worker::SyncStatus>>) -> SyncStatusView {
    use std::sync::atomic::Ordering;
    SyncStatusView {
        last_sync_ts: status.last_sync_ts.load(Ordering::Relaxed),
        pending: status.pending.load(Ordering::Relaxed),
        last_error: status.last_error.lock().unwrap().clone(),
    }
}

// ---------- export ----------

#[derive(Serialize)]
pub struct FileResult {
    pub name: String,
    pub rows: usize,
}

#[derive(Serialize)]
pub struct ExportSummary {
    pub dir: String,
    pub files: Vec<FileResult>,
}

fn opt_i(v: Option<i64>) -> String {
    v.map(|n| n.to_string()).unwrap_or_default()
}

/// Export every table to one CSV each under `dir`, limited to `[from_ts, to_ts)`.
/// User-triggered only — the sole path by which data leaves the machine.
#[tauri::command]
pub fn export_csv(
    dir: String,
    from_ts: i64,
    to_ts: i64,
    db: State<Arc<Db>>,
) -> Result<ExportSummary, String> {
    export_to_dir(&db, &dir, from_ts, to_ts)
}

/// Testable core of [`export_csv`] — no Tauri state, just a DB + destination.
pub fn export_to_dir(
    db: &Db,
    dir: &str,
    from_ts: i64,
    to_ts: i64,
) -> Result<ExportSummary, String> {
    use std::path::Path;
    let base = Path::new(dir);
    let mut files = Vec::new();

    // activity_sample
    {
        let rows = db.activity_between(from_ts, to_ts).map_err(err)?;
        let mut w = csv::Writer::from_path(base.join("activity_sample.csv")).map_err(err)?;
        w.write_record(["ts", "app_name", "window_title", "pid", "duration_s"])
            .map_err(err)?;
        for r in &rows {
            w.write_record([
                r.ts.to_string(),
                r.app_name.clone(),
                r.window_title.clone().unwrap_or_default(),
                opt_i(r.pid),
                r.duration_s.to_string(),
            ])
            .map_err(err)?;
        }
        w.flush().map_err(err)?;
        files.push(FileResult {
            name: "activity_sample.csv".into(),
            rows: rows.len(),
        });
    }

    // keystroke_bucket
    {
        let rows = db.keystrokes_between(from_ts, to_ts).map_err(err)?;
        let mut w = csv::Writer::from_path(base.join("keystroke_bucket.csv")).map_err(err)?;
        w.write_record(["ts_bucket", "count"]).map_err(err)?;
        for (ts_bucket, count) in &rows {
            w.write_record([ts_bucket.to_string(), count.to_string()])
                .map_err(err)?;
        }
        w.flush().map_err(err)?;
        files.push(FileResult {
            name: "keystroke_bucket.csv".into(),
            rows: rows.len(),
        });
    }

    // screenshot
    {
        let rows = db.screenshots_between(from_ts, to_ts).map_err(err)?;
        let mut w = csv::Writer::from_path(base.join("screenshot.csv")).map_err(err)?;
        w.write_record(["ts", "file_path", "display_id", "width", "height"])
            .map_err(err)?;
        for r in &rows {
            w.write_record([
                r.ts.to_string(),
                r.file_path.clone(),
                opt_i(r.display_id),
                opt_i(r.width),
                opt_i(r.height),
            ])
            .map_err(err)?;
        }
        w.flush().map_err(err)?;
        files.push(FileResult {
            name: "screenshot.csv".into(),
            rows: rows.len(),
        });
    }

    // browser_visit
    {
        let rows = db.browser_visits_between(from_ts, to_ts).map_err(err)?;
        let mut w = csv::Writer::from_path(base.join("browser_visit.csv")).map_err(err)?;
        w.write_record(["ts", "url", "page_title", "browser", "duration_s"])
            .map_err(err)?;
        for r in &rows {
            w.write_record([
                r.ts.to_string(),
                r.url.clone(),
                r.page_title.clone().unwrap_or_default(),
                r.browser.clone().unwrap_or_default(),
                r.duration_s.to_string(),
            ])
            .map_err(err)?;
        }
        w.flush().map_err(err)?;
        files.push(FileResult {
            name: "browser_visit.csv".into(),
            rows: rows.len(),
        });
    }

    Ok(ExportSummary {
        dir: dir.to_string(),
        files,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::ActivitySample;

    #[test]
    fn export_quotes_tricky_fields() {
        let db = Db::open_in_memory().unwrap();
        // A window title with comma, quote, newline, and emoji.
        let nasty = "a, \"b\"\nc 🚀";
        db.insert_activity_sample(&ActivitySample {
            ts: 100,
            app_name: "Code".into(),
            window_title: Some(nasty.into()),
            pid: Some(7),
            duration_s: 12,
        })
        .unwrap();

        let dir =
            std::env::temp_dir().join(format!("ctracking_export_test_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let summary = export_to_dir(&db, dir.to_str().unwrap(), 0, i64::MAX).unwrap();
        assert_eq!(summary.files.len(), 4);

        // Read activity_sample.csv back with a CSV parser — escaping must round-trip.
        let mut rdr = csv::Reader::from_path(dir.join("activity_sample.csv")).unwrap();
        let rec = rdr.records().next().unwrap().unwrap();
        assert_eq!(&rec[1], "Code");
        assert_eq!(&rec[2], nasty); // exact field preserved through quoting
        assert_eq!(&rec[4], "12");

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn json_export_is_valid_and_complete() {
        let db = Db::open_in_memory().unwrap();
        db.insert_activity_sample(&ActivitySample {
            ts: 100,
            app_name: "Code".into(),
            window_title: None,
            pid: None,
            duration_s: 5,
        })
        .unwrap();
        db.add_keystrokes(60, 9).unwrap();

        let dir = std::env::temp_dir().join(format!("ctracking_json_test_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        export_json_to_dir(&db, dir.to_str().unwrap(), 0, i64::MAX).unwrap();

        let text = std::fs::read_to_string(dir.join("employeetrack_export.json")).unwrap();
        let v: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(v["activity_sample"][0]["app_name"], "Code");
        assert_eq!(v["keystroke_bucket"][0]["count"], 9);
        assert!(v["screenshot"].is_array() && v["browser_visit"].is_array());

        std::fs::remove_dir_all(&dir).ok();
    }
}

#[tauri::command]
pub fn media_status(status: State<Arc<crate::media::MediaStatus>>) -> serde_json::Value {
    use std::sync::atomic::Ordering;
    serde_json::json!({"active": status.active.load(Ordering::Acquire), "paused": status.stop_requested.load(Ordering::Acquire), "state": *status.state.lock().unwrap(), "error": *status.last_error.lock().unwrap()})
}
#[tauri::command]
pub fn set_video_paused(status: State<Arc<crate::media::MediaStatus>>, paused: bool) {
    status
        .stop_requested
        .store(paused, std::sync::atomic::Ordering::Release);
}
