//! Background auto-update, owned by Rust.
//!
//! The update check used to run on a timer inside the UI webview. On a managed
//! device the window is hidden (`--background`) and the screen is often locked,
//! so the webview is throttled or suspended and a device could sit on an old
//! version for days with nothing on the server showing why. This task runs on
//! the native side, so it checks on schedule whether or not any window exists.
//!
//! It is the only automatic installer. The Settings "Check for updates" button
//! still uses the UI path for an update the employee asks for.

use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tauri::AppHandle;
use tauri_plugin_updater::UpdaterExt;

/// Let startup finish before the first network call.
const FIRST_CHECK_DELAY: Duration = Duration::from_secs(45);
/// How often the signed manifest is fetched. One small JSON request.
const CHECK_INTERVAL: Duration = Duration::from_secs(5 * 60);
/// After an install fails, leave that same version alone for this long so a
/// broken installer cannot loop (download, fail, download...).
const RETRY_AFTER_FAILED_INSTALL_S: i64 = 60 * 60;

static LAST_CHECK_AT: AtomicI64 = AtomicI64::new(0);
static STATE: Mutex<String> = Mutex::new(String::new());

/// When the last check ran (unix seconds, 0 = not yet) and what it found, as a
/// short slug: `uptodate`, `installing:1.6.8`, `error:check`, ... It carries no
/// URL, path or error text, so it is safe to report to the server.
pub fn status() -> (i64, String) {
    let state = STATE.lock().unwrap_or_else(|p| p.into_inner()).clone();
    (
        LAST_CHECK_AT.load(Ordering::Relaxed),
        if state.is_empty() { "starting".into() } else { state },
    )
}

fn set_state(state: impl Into<String>) {
    *STATE.lock().unwrap_or_else(|p| p.into_inner()) = state.into();
}

/// True while a version that just failed to install should be left alone.
fn failed_recently(failed: &Option<(String, i64)>, version: &str, now: i64) -> bool {
    failed
        .as_ref()
        .is_some_and(|(v, at)| v == version && now - at < RETRY_AFTER_FAILED_INSTALL_S)
}

/// Starts the background updater. Returns immediately.
pub fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        // A developer build must never replace itself with a release.
        if cfg!(debug_assertions) {
            set_state("disabled");
            return;
        }
        tokio::time::sleep(FIRST_CHECK_DELAY).await;
        let mut failed: Option<(String, i64)> = None;
        loop {
            check_once(&app, &mut failed).await;
            tokio::time::sleep(CHECK_INTERVAL).await;
        }
    });
}

async fn check_once(app: &AppHandle, failed: &mut Option<(String, i64)>) {
    let now = crate::now_unix();
    LAST_CHECK_AT.store(now, Ordering::Relaxed);

    let updater = match app.updater() {
        Ok(updater) => updater,
        Err(e) => {
            crate::log_warn!("update", "updater unavailable: {e}");
            set_state("error:config");
            return;
        }
    };
    let update = match updater.check().await {
        Ok(Some(update)) => update,
        Ok(None) => {
            set_state("uptodate");
            return;
        }
        Err(e) => {
            crate::log_warn!("update", "update check failed: {e}");
            set_state("error:check");
            return;
        }
    };

    let version = update.version.clone();
    if failed_recently(failed, &version, now) {
        set_state(format!("error:install:{version}"));
        return;
    }
    crate::log_info!("update", "installing signed update {version}");
    set_state(format!("installing:{version}"));
    // The download is verified against the public key in tauri.conf.json. On
    // Windows the quiet NSIS installer replaces the app and exits this process;
    // on macOS the app is unpacked and restarted below.
    match update.download_and_install(|_, _| {}, || {}).await {
        Ok(()) => app.restart(),
        Err(e) => {
            crate::log_warn!("update", "installing {version} failed: {e}");
            set_state(format!("error:install:{version}"));
            *failed = Some((version, crate::now_unix()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_version_is_left_alone_for_an_hour_then_retried() {
        let failed = Some(("1.6.8".to_string(), 1_000));
        assert!(failed_recently(&failed, "1.6.8", 1_000 + 60));
        assert!(!failed_recently(&failed, "1.6.8", 1_000 + RETRY_AFTER_FAILED_INSTALL_S));
    }

    #[test]
    fn a_newer_version_is_never_blocked_by_an_older_failure() {
        let failed = Some(("1.6.8".to_string(), 1_000));
        assert!(!failed_recently(&failed, "1.6.9", 1_060));
        assert!(!failed_recently(&None, "1.6.8", 1_060));
    }

    #[test]
    fn status_starts_empty_and_reports_the_latest_slug() {
        set_state("uptodate");
        assert_eq!(status().1, "uptodate");
        set_state("installing:1.6.8");
        assert_eq!(status().1, "installing:1.6.8");
    }
}
