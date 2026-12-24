//! Persisted user settings (`settings.json` in the app data dir).
//!
//! On startup these are loaded and applied to `TrackerControl` (which the trackers
//! and ingest server read live). The UI reads/writes them via commands.

use std::path::Path;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use crate::trackers::{
    DEFAULT_IDLE_THRESHOLD_S, DEFAULT_RETENTION_DAYS, DEFAULT_SCREENSHOT_INTERVAL_S,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Settings {
    /// "light" | "dark" | "system" — applied by the UI.
    pub theme: String,
    pub idle_threshold_s: u64,
    pub screenshot_interval_s: u64,
    pub screenshot_retention_days: u64,
    /// Store only the site origin for browser visits, not the full URL.
    pub domain_only: bool,
    /// Record browser addresses and active time. On Windows the browser extension
    /// is preferred; a transparent address-bar-only fallback is used when the
    /// extension is absent. Default on and gated by first-run consent on Windows.
    #[serde(default = "default_true")]
    pub capture_browser_urls: bool,
    /// Run as a menu-bar-only app (no Dock icon).
    #[serde(default)]
    pub hide_dock: bool,
    /// Local, one-time opt-in for unattended remote assistance. This is deliberately
    /// device-owned: an organization policy cannot turn it on remotely. Sessions
    /// still show the always-on-top indicator, can be stopped locally, and expire.
    #[serde(default)]
    pub remote_assist_preapproved: bool,
    /// Capture periodic screenshots. User opt-out (Settings). Default on.
    #[serde(default = "default_true")]
    pub capture_screenshots: bool,
    /// The retired still-screenshot pipeline may run at all. Default **off**:
    /// screen monitoring is video (docs/adr/0002-video-first-media-plane.md).
    ///
    /// Not user-editable and not covered by `allow_employee_override` -- only
    /// `GET /v1/policy` can raise it, and only while the platform is migrating.
    /// An existing settings.json with no such key deserializes to false, so an
    /// upgraded device stops capturing without needing to reach the backend.
    #[serde(default)]
    pub still_capture_enabled: bool,
    /// "privacy" (frontmost window only — the default) | "normal" (one shot per
    /// display). Window shots fall back to full screen when the window can't be
    /// captured. Pre-rename values ("full_screen"/"active_window") still parse.
    #[serde(default = "default_screenshot_mode")]
    pub screenshot_mode: String,
    /// App names for which the capture tick is skipped entirely while that app is
    /// frontmost (case-insensitive whole-word match on the active window's app
    /// name). Prefilled with the curated sensitive-app rules; user-editable.
    #[serde(default = "default_skip_apps")]
    pub screenshot_skip_apps: Vec<String>,
    /// Count keystrokes (counts only, never keys). User opt-out (Settings). Default on.
    #[serde(default = "default_true")]
    pub count_keystrokes: bool,
    /// First-run consent acknowledged. Windows gates capture on this (no per-feature
    /// OS prompts there); macOS relies on TCC instead and ignores it. Default off.
    #[serde(default)]
    pub consented: bool,
    /// Personal mode: the user chose "Just me" on the welcome screen and runs fully
    /// local with no backend account. Skips the login screen entirely. Default off.
    #[serde(default)]
    pub local_only: bool,
    /// First-run onboarding flow finished (welcome → toggles → permissions). Default
    /// off so onboarding shows once per install.
    #[serde(default)]
    pub onboarding_completed: bool,
    /// Last successfully fetched organization policy lock. Persisted so a managed
    /// device remains locked after an offline reboot; refreshed by `/v1/policy`.
    /// This is native-owned and ignored from UI settings payloads.
    #[serde(default)]
    pub managed_locked: bool,
    /// Stable per-install device identifier (UUID), created on first run and never
    /// changed. Sent with auth + sync so the backend can attribute rows to a device.
    #[serde(default)]
    pub device_id: String,
    /// Per-device secret (`bds_…`) from managed enrollment. Proves this is an
    /// IT-enrolled machine so the agent can sign the current OS user in without a
    /// password. Empty until the device enrolls. Local credential, same posture
    /// as the session tokens.
    #[serde(default)]
    pub managed_device_secret: String,
    /// UI language code (e.g. "en", "zh", "ja"). Persisted so the native side
    /// (tray, notifications) can localize to match the in-app choice. Default "en".
    #[serde(default = "default_locale")]
    pub locale: String,
    /// The desktop widget. Native-owned (see `widget`), like `locale`.
    #[serde(default)]
    pub widget: WidgetSettings,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct WidgetSettings {
    pub enabled: bool,
    /// Above other windows instead of behind them.
    pub pinned: bool,
    /// Top-left corner in physical pixels; `None` until it is first shown.
    pub position: Option<(i32, i32)>,
    /// The organization lets people have the widget. Set only from the server.
    pub allowed: bool,
    /// Parts of the widget the organization shows. Set only from the server.
    pub sections: Vec<String>,
}

impl Default for WidgetSettings {
    fn default() -> Self {
        WidgetSettings {
            enabled: true,
            pinned: false,
            position: None,
            allowed: true,
            sections: ["hours", "idle", "task", "tasks", "summary", "messages"]
                .map(String::from)
                .to_vec(),
        }
    }
}

fn default_true() -> bool {
    true
}

fn default_locale() -> String {
    "en".into()
}

fn default_screenshot_mode() -> String {
    "privacy".into()
}

fn default_skip_apps() -> Vec<String> {
    crate::trackers::default_privacy_apps_flat()
}

/// Compile-time default backend, chosen by Cargo feature (see Cargo.toml `[features]`).
/// Resolution order: local > staging > production (the default). Not stored in
/// settings (so a stale settings.json can't pin it to the wrong env).
const DEFAULT_BACKEND_URL: &str = if cfg!(feature = "local") {
    "http://localhost:8090"
} else if cfg!(feature = "staging") {
    // Private pre-prod host — set via CTRACKING_BACKEND_URL at runtime, or edit locally.
    "https://staging.example.com"
} else {
    // production (default)
    "https://web-production-25e92.up.railway.app"
};

/// Compile-time environment label (matches the backend-URL feature resolution).
/// Reported to Sentry so events are grouped by deploy environment.
pub fn env_label() -> &'static str {
    if cfg!(feature = "local") {
        "local"
    } else if cfg!(feature = "staging") {
        "staging"
    } else {
        "production"
    }
}

/// Base URL of the sync backend. The compile-time env default ([`DEFAULT_BACKEND_URL`])
/// can be overridden at runtime by `CTRACKING_BACKEND_URL` (used by dev-desktop.sh).
pub fn backend_base_url() -> String {
    std::env::var("CTRACKING_BACKEND_URL")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_BACKEND_URL.to_string())
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            theme: "system".into(),
            idle_threshold_s: DEFAULT_IDLE_THRESHOLD_S,
            screenshot_interval_s: DEFAULT_SCREENSHOT_INTERVAL_S,
            screenshot_retention_days: DEFAULT_RETENTION_DAYS,
            domain_only: false,
            capture_browser_urls: true,
            hide_dock: false,
            remote_assist_preapproved: false,
            capture_screenshots: true,
            still_capture_enabled: false,
            screenshot_mode: default_screenshot_mode(),
            screenshot_skip_apps: default_skip_apps(),
            count_keystrokes: true,
            consented: false,
            local_only: false,
            onboarding_completed: false,
            managed_locked: false,
            device_id: String::new(),
            managed_device_secret: String::new(),
            locale: default_locale(),
            widget: WidgetSettings::default(),
        }
    }
}

/// Load settings from `path`, falling back to defaults if missing/invalid.
pub fn load(path: &Path) -> Settings {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

/// Load settings and guarantee a stable `device_id`. On first run (or an upgrade
/// from a config that predates the field) a fresh UUID is generated and persisted
/// so it stays identical across restarts.
pub fn load_with_device_id(path: &Path) -> Settings {
    let mut s = load(path);
    if s.device_id.is_empty() {
        s.device_id = uuid::Uuid::new_v4().to_string();
        let _ = save(path, &s);
    }
    s
}

/// Persist settings to `path` (pretty JSON).
pub fn save(path: &Path, settings: &Settings) -> std::io::Result<()> {
    let json = serde_json::to_string_pretty(settings).unwrap_or_default();
    std::fs::write(path, json)
}

/// Push settings into the live `TrackerControl` the trackers + server read.
pub fn apply(s: &Settings, control: &crate::trackers::TrackerControl) {
    use std::sync::atomic::Ordering::Relaxed;
    control.idle_threshold_s.store(s.idle_threshold_s, Relaxed);
    control
        .screenshot_interval_s
        .store(s.screenshot_interval_s, Relaxed);
    control
        .screenshot_retention_days
        .store(s.screenshot_retention_days, Relaxed);
    control.domain_only.store(s.domain_only, Relaxed);
    control.screenshot_mode.store(
        crate::trackers::shot_mode_from_str(&s.screenshot_mode),
        Relaxed,
    );
    *control.screenshot_skip_apps.write().unwrap() = s.screenshot_skip_apps.clone();

    // Capture opt-outs. On Windows nothing captures until the user has consented
    // (there are no per-feature OS prompts); macOS relies on TCC and ignores consent.
    let consent_ok = !cfg!(target_os = "windows") || s.consented;
    control
        .capture_screenshots
        .store(s.capture_screenshots && consent_ok, Relaxed);
    // Deliberately not ANDed with consent: this is the platform's retirement
    // switch, not a consent-gated capability. Consent can only ever narrow what
    // is captured, and this is already false by default.
    control
        .still_capture_enabled
        .store(s.still_capture_enabled, Relaxed);
    control
        .count_keystrokes
        .store(s.count_keystrokes && consent_ok, Relaxed);
    control
        .capture_browser_urls
        .store(s.capture_browser_urls && consent_ok, Relaxed);
    control.managed_locked.store(s.managed_locked, Relaxed);
    control.display_context_consented.store(consent_ok, Relaxed);
    control.background_work_consented.store(consent_ok, Relaxed);
}

/// Whether the org controls capture settings for the signed-in employee. Default
/// (unmanaged) lets the user edit freely — used for standalone users and before a
/// policy is fetched.
#[derive(Debug, Clone, Copy, Default, Serialize)]
pub struct CaptureManaged {
    /// The user's org defines a capture policy.
    pub managed: bool,
    /// The org allows employees to override it anyway.
    pub allow_employee_override: bool,
    /// The org is a family (kind = 'family') — the onboarding shows "kid" copy.
    pub family: bool,
}

impl CaptureManaged {
    /// Capture settings are locked (org-managed and override not allowed).
    pub fn locked(&self) -> bool {
        self.managed && !self.allow_employee_override
    }
}

/// Managed state: the on-disk path, current in-memory settings, and the org policy
/// status applied at login.
pub struct SettingsState {
    pub path: std::path::PathBuf,
    pub current: Mutex<Settings>,
    pub managed: Mutex<CaptureManaged>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn load_defaults_when_missing() {
        let s = load(Path::new("/nonexistent/ctracking/settings.json"));
        assert_eq!(s.idle_threshold_s, DEFAULT_IDLE_THRESHOLD_S);
        assert!(!s.domain_only);
        assert!(s.capture_browser_urls);
        assert!(!s.remote_assist_preapproved);
    }

    /// The upgrade path. A settings.json written by any earlier build has no
    /// still_capture_enabled key, and that device must come up with the pipeline
    /// already retired -- before it logs in, fetches a policy, or reaches the
    /// network at all.
    #[test]
    fn settings_from_an_older_build_come_up_retired() {
        let dir =
            std::env::temp_dir().join(format!("ctracking_v02_upgrade_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        // Deliberately a pre-V02 file: capture on, no still_capture_enabled key.
        std::fs::write(
            &path,
            r#"{"theme":"system","idle_threshold_s":300,"screenshot_interval_s":300,
                "screenshot_retention_days":30,"domain_only":false,
                "capture_screenshots":true,"count_keystrokes":true}"#,
        )
        .unwrap();

        let loaded = load(&path);
        assert!(
            loaded.capture_screenshots,
            "the old opt-in should survive the upgrade unchanged"
        );
        assert!(
            loaded.widget.enabled && loaded.widget.position.is_none(),
            "an upgraded device starts with the default widget"
        );
        assert!(
            !loaded.still_capture_enabled,
            "an upgraded device must not capture stills before hearing from the platform"
        );

        // And the value actually reaches the trackers, not just the struct.
        let control = crate::trackers::TrackerControl::new();
        apply(&loaded, &control);
        assert!(!crate::trackers::still_capture_permitted(&control));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn save_then_load_round_trips() {
        let dir = std::env::temp_dir().join(format!("ctracking_settings_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        let s = Settings {
            domain_only: true,
            screenshot_interval_s: 600,
            remote_assist_preapproved: true,
            ..Settings::default()
        };
        save(&path, &s).unwrap();
        let loaded = load(&path);
        assert!(loaded.domain_only);
        assert_eq!(loaded.screenshot_interval_s, 600);
        assert!(loaded.remote_assist_preapproved);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn device_id_is_created_once_and_stable() {
        let dir = std::env::temp_dir().join(format!("ctracking_devid_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");

        let first = load_with_device_id(&path);
        assert!(!first.device_id.is_empty());
        // Second load must return the exact same id (persisted, not regenerated).
        let second = load_with_device_id(&path);
        assert_eq!(first.device_id, second.device_id);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn backend_base_url_uses_compiled_env_default() {
        // No override env set → falls back to the compile-time env default.
        std::env::remove_var("CTRACKING_BACKEND_URL");
        assert_eq!(backend_base_url(), DEFAULT_BACKEND_URL);
        // Sanity: the default build targets production.
        if cfg!(all(
            feature = "production",
            not(feature = "local"),
            not(feature = "staging")
        )) {
            assert_eq!(
                backend_base_url(),
                "https://web-production-25e92.up.railway.app"
            );
        }
    }
}
