//! Display context sampler (ticket 166): what is showing on EACH monitor.
//!
//! `activity_sample` records only the foreground window and only while input is
//! active, so a meeting, a lesson video or an AI agent left running on a second
//! screen is invisible, and the person watching it reads as away. This sampler
//! records, every [`SAMPLE_EVERY`] and at the moment the user goes idle, the
//! topmost visible normal window of every monitor: app name and window title only
//! (no bounds, no pixels).
//!
//! Selection (`topmost_per_monitor`) and the row merge (`merge_decision`) are pure
//! functions over plain structs, unit-tested without any OS call; the xcap glue in
//! `snapshot` only fills those structs.
//!
//! Gates are the activity tracker's (`category_allowed("applications")`: pause,
//! the server's monitoring switch and the schedule) plus first-run consent on
//! Windows and the Screen Recording permission on macOS (without it the window
//! list carries no titles and xcap logs a warning on every call). Titles get the
//! same treatment as `activity_sample` titles: trimmed, empty → NULL.

use std::sync::atomic::Ordering;
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::sync::Arc;
use std::time::Duration;

use super::TrackerControl;
use crate::storage::Db;

/// How often every monitor is sampled.
pub const SAMPLE_EVERY: Duration = Duration::from_secs(60);
/// Seconds one observation stands for: until the next periodic sample.
pub const OBSERVATION_S: i64 = 60;
/// A matching row whose end is at most this far behind `now` is extended.
pub const MERGE_GRACE_S: i64 = 30;
/// A merged row is closed and a new one started past this length, so a synced row
/// is not rewritten forever and a crash loses little.
pub const MAX_ROW_S: i64 = 15 * 60;
/// A window must cover at least this share of its monitor to count.
pub const MIN_COVERAGE: f64 = 0.25;

/// One window as the OS lists it, front to back.
#[derive(Debug, Clone, Default)]
pub struct WinInfo {
    pub pid: u32,
    pub app_name: String,
    pub title: String,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub minimized: bool,
}

/// One monitor's bounds, in the same coordinate space as `WinInfo`.
#[derive(Debug, Clone, Default)]
pub struct MonInfo {
    pub is_primary: bool,
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// What one monitor showed at one moment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DisplayObservation {
    /// 0 = the primary monitor, then the others left to right, top to bottom.
    pub display_index: i64,
    pub is_primary: bool,
    pub app_name: String,
    pub window_title: Option<String>,
}

/// Shell surfaces, docks, menu bars, overlays and the tracker itself: never "what
/// the screen shows". Compared case-insensitively against the whole app name.
const EXCLUDED_APPS: &[&str] = &[
    // macOS system surfaces
    "window server",
    "windowserver",
    "dock",
    "systemuiserver",
    "control center",
    "controlcenter",
    "notification center",
    "notificationcenter",
    "spotlight",
    "windowmanager",
    "wallpaper",
    "screenshot",
    "textinputmenuagent",
    "universal control",
    // Windows shell surfaces
    "shellexperiencehost",
    "windows shell experience host",
    "startmenuexperiencehost",
    "searchhost",
    "search",
    "start",
    "textinputhost",
    "windows input experience",
    "microsoft text input application",
    "nvidia geforce overlay",
    "nvidia share",
    // the tracker
    "employeetrack",
    "bibotracking",
    "bibo tracking",
    "bebo productivity",
];

/// File managers: their untitled windows are the desktop itself (Explorer's
/// WorkerW / Progman, Finder's desktop), titled ones are real windows.
const FILE_MANAGERS: &[&str] = &[
    "finder",
    "windows explorer",
    "explorer",
    "explorer.exe",
    "file explorer",
];
/// Untitled windows of these, or these titles, are the desktop.
const DESKTOP_TITLES: &[&str] = &["program manager", "desktop"];

fn excluded(w: &WinInfo, own_pid: u32) -> bool {
    if w.pid == own_pid || w.minimized || w.width == 0 || w.height == 0 {
        return true;
    }
    let app = w.app_name.trim().to_lowercase();
    if app.is_empty() || EXCLUDED_APPS.contains(&app.as_str()) {
        return true;
    }
    let title = w.title.trim().to_lowercase();
    if FILE_MANAGERS.contains(&app.as_str())
        && (title.is_empty() || DESKTOP_TITLES.contains(&title.as_str()))
    {
        return true;
    }
    DESKTOP_TITLES.contains(&title.as_str()) && FILE_MANAGERS.iter().any(|f| app.contains(f))
}

fn overlap(w: &WinInfo, m: &MonInfo) -> i64 {
    let (wx0, wy0) = (w.x as i64, w.y as i64);
    let (wx1, wy1) = (wx0 + w.width as i64, wy0 + w.height as i64);
    let (mx0, my0) = (m.x as i64, m.y as i64);
    let (mx1, my1) = (mx0 + m.width as i64, my0 + m.height as i64);
    let dx = wx1.min(mx1) - wx0.max(mx0);
    let dy = wy1.min(my1) - wy0.max(my0);
    if dx <= 0 || dy <= 0 {
        0
    } else {
        dx * dy
    }
}

/// Monitors in display-index order: the primary first, then left to right, top to
/// bottom, so index 0 is always the main screen and 1 the usual "second screen".
pub fn order_monitors(mut monitors: Vec<MonInfo>) -> Vec<MonInfo> {
    monitors.sort_by_key(|m| (!m.is_primary, m.x, m.y));
    monitors
}

/// The topmost qualifying window of every monitor.
///
/// `windows` is front to back (as `xcap::Window::all` lists them); `monitors` in
/// display-index order (`order_monitors`). A window belongs to the monitor it
/// overlaps most and counts only when it covers at least `MIN_COVERAGE` of it, so
/// a small palette, a picture-in-picture or a notification does not hide the
/// window under it. Monitors with no qualifying window (only the desktop) are
/// left out.
pub fn topmost_per_monitor(
    windows: &[WinInfo],
    monitors: &[MonInfo],
    own_pid: u32,
) -> Vec<DisplayObservation> {
    let mut picked: Vec<Option<DisplayObservation>> = vec![None; monitors.len()];
    for w in windows {
        if picked.iter().all(Option::is_some) {
            break;
        }
        if excluded(w, own_pid) {
            continue;
        }
        let best = monitors
            .iter()
            .enumerate()
            .map(|(i, m)| (i, overlap(w, m)))
            .max_by_key(|&(i, area)| (area, std::cmp::Reverse(i)));
        let Some((i, area)) = best else { continue };
        let m = &monitors[i];
        let mon_area = m.width as i64 * m.height as i64;
        if area <= 0 || mon_area <= 0 || (area as f64) < MIN_COVERAGE * mon_area as f64 {
            continue;
        }
        if picked[i].is_some() {
            continue; // a window behind this monitor's topmost one
        }
        let title = w.title.trim();
        picked[i] = Some(DisplayObservation {
            display_index: i as i64,
            is_primary: m.is_primary,
            app_name: w.app_name.trim().to_string(),
            window_title: (!title.is_empty()).then(|| title.to_string()),
        });
    }
    picked.into_iter().flatten().collect()
}

/// The newest stored row of one display.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LastRow {
    pub id: i64,
    pub ts: i64,
    pub duration_s: i64,
    pub is_primary: bool,
    pub app_name: String,
    pub window_title: Option<String>,
}

/// What to do with a new observation of one display.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Merge {
    /// Same window still showing: extend that row to `duration_s`.
    Extend { id: i64, duration_s: i64 },
    /// Something else (or a gap): insert a new row lasting `OBSERVATION_S`, after
    /// cutting the previous row of this display back to `trim` = (id, duration)
    /// when it claimed time past `now`.
    Insert { trim: Option<(i64, i64)> },
}

/// Merge consecutive identical samples, as `WindowTracker` does for activity: an
/// observation of the same (display, app, title) within `MERGE_GRACE_S` of the
/// row's end extends it; anything else starts a new row.
pub fn merge_decision(last: Option<&LastRow>, obs: &DisplayObservation, now: i64) -> Merge {
    let Some(last) = last else {
        return Merge::Insert { trim: None };
    };
    let end = last.ts + last.duration_s;
    let same = last.app_name == obs.app_name
        && last.window_title == obs.window_title
        && last.is_primary == obs.is_primary;
    let extended = (now - last.ts + OBSERVATION_S).max(last.duration_s);
    if same && now <= end + MERGE_GRACE_S && extended <= MAX_ROW_S {
        return Merge::Extend {
            id: last.id,
            duration_s: extended,
        };
    }
    Merge::Insert {
        trim: trim_to(last, now),
    }
}

/// Cut a row that claims time past `now` back to `now` (never below one second).
pub fn trim_to(last: &LastRow, now: i64) -> Option<(i64, i64)> {
    (last.ts + last.duration_s > now).then(|| (last.id, (now - last.ts).max(1)))
}

// ---------- OS glue ----------

/// The current windows and monitors through xcap. `None` when either list fails.
///
/// Cost: one `Window::all` plus a few getters per window, front to back, stopping
/// as soon as every monitor has its window. On macOS each xcap getter re-reads the
/// CGWindowList, so the size is read first to drop menu-bar items cheaply.
fn snapshot() -> Option<Vec<DisplayObservation>> {
    let monitors = xcap::Monitor::all().ok()?;
    let mons: Vec<MonInfo> = monitors
        .iter()
        .filter_map(|m| {
            Some(MonInfo {
                is_primary: m.is_primary().unwrap_or(false),
                x: m.x().ok()?,
                y: m.y().ok()?,
                width: m.width().ok()?,
                height: m.height().ok()?,
            })
        })
        .collect();
    if mons.is_empty() {
        return None;
    }
    let mons = order_monitors(mons);
    let min_area = mons
        .iter()
        .map(|m| m.width as f64 * m.height as f64)
        .fold(f64::INFINITY, f64::min)
        * MIN_COVERAGE;
    let own_pid = std::process::id();

    let windows = xcap::Window::all().ok()?;
    let mut infos: Vec<WinInfo> = Vec::new();
    for w in windows.iter() {
        // Picking stops early in `topmost_per_monitor`; mirror that here so the
        // getters are not called for windows deep in the stack.
        if infos.len() >= 64 {
            break;
        }
        let (Ok(width), Ok(height)) = (w.width(), w.height()) else {
            continue;
        };
        if (width as f64) * (height as f64) < min_area {
            continue; // menu-bar items, palettes, tooltips
        }
        // macOS lists on-screen windows only, so a minimized one never appears
        // and xcap's `is_minimized` (which re-reads every monitor) is skipped.
        #[cfg(target_os = "windows")]
        {
            if w.is_minimized().unwrap_or(false) {
                continue;
            }
        }
        let (Ok(x), Ok(y)) = (w.x(), w.y()) else {
            continue;
        };
        let pid = w.pid().unwrap_or(0);
        let app_name = w.app_name().unwrap_or_default();
        let title = w.title().unwrap_or_default();
        infos.push(WinInfo {
            pid,
            app_name,
            title,
            x,
            y,
            width,
            height,
            minimized: false,
        });
        if topmost_per_monitor(&infos, &mons, own_pid).len() == mons.len() {
            break;
        }
    }
    Some(topmost_per_monitor(&infos, &mons, own_pid))
}

fn allowed(control: &TrackerControl) -> bool {
    use crate::platform::{permission_status, Permission, PermissionState};
    control.category_allowed("applications")
        && control.display_context_consented.load(Ordering::Relaxed)
        && permission_status(Permission::ScreenRecording) == PermissionState::Granted
}

/// Spawn the sampler. It samples every `SAMPLE_EVERY`, and at once whenever the
/// activity loop reports that the user just went idle (`wake`).
pub fn start(db: Arc<Db>, control: Arc<TrackerControl>, wake: Receiver<()>) {
    std::thread::spawn(move || loop {
        match wake.recv_timeout(SAMPLE_EVERY) {
            Ok(()) | Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => {
                // The activity loop is gone; keep the periodic samples.
                std::thread::sleep(SAMPLE_EVERY);
            }
        }
        if !allowed(&control) {
            continue;
        }
        let Some(observations) = snapshot() else {
            continue;
        };
        if let Err(e) = db.record_display_samples(&observations, super::now_ts()) {
            crate::log_warn!("displays", "failed to write display_sample: {e}");
            crate::obs::capture_error(&e);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mon(primary: bool, x: i32, w: u32, h: u32) -> MonInfo {
        MonInfo {
            is_primary: primary,
            x,
            y: 0,
            width: w,
            height: h,
        }
    }

    fn win(app: &str, title: &str, x: i32, y: i32, w: u32, h: u32) -> WinInfo {
        WinInfo {
            pid: 100,
            app_name: app.into(),
            title: title.into(),
            x,
            y,
            width: w,
            height: h,
            minimized: false,
        }
    }

    fn two_screens() -> Vec<MonInfo> {
        // Listed secondary first on purpose: ordering puts the primary at 0.
        order_monitors(vec![mon(false, 1920, 2560, 1440), mon(true, 0, 1920, 1080)])
    }

    #[test]
    fn monitors_are_ordered_primary_first_then_left_to_right() {
        let m = order_monitors(vec![
            mon(false, 3000, 100, 100),
            mon(false, -1920, 100, 100),
            mon(true, 0, 100, 100),
        ]);
        assert!(m[0].is_primary);
        assert_eq!((m[1].x, m[2].x), (-1920, 3000));
    }

    #[test]
    fn picks_the_topmost_window_of_each_monitor() {
        let mons = two_screens();
        let windows = vec![
            win("Code", "api.rs", 0, 0, 1920, 1080), // front, primary
            win("zoom.us", "Zoom Meeting", 1920, 0, 2560, 1440), // front, secondary
            win("Google Chrome", "Docs", 0, 0, 1920, 1080), // behind Code
        ];
        let got = topmost_per_monitor(&windows, &mons, 1);
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].display_index, 0);
        assert!(got[0].is_primary);
        assert_eq!(got[0].app_name, "Code");
        assert_eq!(got[1].display_index, 1);
        assert!(!got[1].is_primary);
        assert_eq!(got[1].app_name, "zoom.us");
        assert_eq!(got[1].window_title.as_deref(), Some("Zoom Meeting"));
    }

    #[test]
    fn small_overlays_shells_minimized_and_own_windows_do_not_count() {
        let mons = two_screens();
        let mut minimized = win("Slack", "general", 1920, 0, 2560, 1440);
        minimized.minimized = true;
        let mut own = win("Whatever", "", 0, 0, 1920, 1080);
        own.pid = 42;
        let windows = vec![
            win("Control Center", "", 0, 0, 1920, 1080), // shell surface
            win("Notes", "todo", 1920, 0, 400, 300),     // < 25 % of screen 2
            minimized,
            own,                                              // the tracker's pid
            win("Windows Explorer", "", 1920, 0, 2560, 1440), // the desktop (WorkerW)
            win("Finder", "", 0, 0, 1920, 1080),              // the desktop
            win("Terminal", "", 0, 0, 0, 0),                  // zero size
            win("Terminal", "claude", 0, 0, 1000, 800),       // 38 % of primary
            win("Claude", "Claude", 1920, 0, 1280, 1440),     // 50 % of secondary
        ];
        let got = topmost_per_monitor(&windows, &mons, 42);
        let names: Vec<_> = got
            .iter()
            .map(|o| (o.display_index, o.app_name.as_str()))
            .collect();
        assert_eq!(names, vec![(0, "Terminal"), (1, "Claude")]);
    }

    #[test]
    fn a_window_spanning_two_screens_belongs_to_the_one_it_covers_most() {
        let mons = two_screens();
        // 1700 px on the secondary, 220 px on the primary.
        let windows = vec![win("Code", "x", 1700, 0, 1920, 1080)];
        let got = topmost_per_monitor(&windows, &mons, 1);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].display_index, 1);
    }

    #[test]
    fn titled_file_manager_windows_count_but_empty_titles_are_none() {
        let mons = vec![mon(true, 0, 1000, 1000)];
        let got = topmost_per_monitor(&[win("Finder", "Downloads", 0, 0, 1000, 1000)], &mons, 1);
        assert_eq!(got[0].app_name, "Finder");
        let got = topmost_per_monitor(&[win("VLC", "   ", 0, 0, 1000, 1000)], &mons, 1);
        assert_eq!(got[0].window_title, None);
    }

    #[test]
    fn a_desktop_only_monitor_is_left_out() {
        let got = topmost_per_monitor(&[], &two_screens(), 1);
        assert!(got.is_empty());
    }

    fn obs(app: &str, title: Option<&str>) -> DisplayObservation {
        DisplayObservation {
            display_index: 1,
            is_primary: false,
            app_name: app.into(),
            window_title: title.map(Into::into),
        }
    }

    fn row(ts: i64, dur: i64, app: &str, title: Option<&str>) -> LastRow {
        LastRow {
            id: 7,
            ts,
            duration_s: dur,
            is_primary: false,
            app_name: app.into(),
            window_title: title.map(Into::into),
        }
    }

    #[test]
    fn first_observation_inserts() {
        assert_eq!(
            merge_decision(None, &obs("Zoom", None), 100),
            Merge::Insert { trim: None }
        );
    }

    #[test]
    fn the_same_window_a_minute_later_extends_the_row() {
        let last = row(1000, 60, "Zoom", Some("Meeting"));
        assert_eq!(
            merge_decision(Some(&last), &obs("Zoom", Some("Meeting")), 1060),
            Merge::Extend {
                id: 7,
                duration_s: 120
            }
        );
        // An idle-moment sample in between extends without shrinking the row.
        assert_eq!(
            merge_decision(Some(&last), &obs("Zoom", Some("Meeting")), 1010),
            Merge::Extend {
                id: 7,
                duration_s: 70
            }
        );
    }

    #[test]
    fn a_different_window_inserts_and_trims_the_previous_row() {
        let last = row(1000, 60, "Zoom", Some("Meeting"));
        assert_eq!(
            merge_decision(Some(&last), &obs("Zoom", Some("Other")), 1030),
            Merge::Insert {
                trim: Some((7, 30))
            }
        );
        // The previous row already ended: nothing to trim.
        assert_eq!(
            merge_decision(Some(&last), &obs("Claude", None), 1060),
            Merge::Insert { trim: None }
        );
    }

    #[test]
    fn a_gap_or_a_full_row_starts_a_new_row() {
        let last = row(1000, 60, "Zoom", None);
        // Sampling was gated off for a while: a gap past the grace is not merged.
        assert_eq!(
            merge_decision(
                Some(&last),
                &obs("Zoom", None),
                1000 + 60 + MERGE_GRACE_S + 1
            ),
            Merge::Insert { trim: None }
        );
        let full = row(1000, MAX_ROW_S, "Zoom", None);
        assert!(matches!(
            merge_decision(Some(&full), &obs("Zoom", None), 1000 + MAX_ROW_S - 30),
            Merge::Insert { .. }
        ));
    }
}
