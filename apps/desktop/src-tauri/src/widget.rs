//! Desktop widget: a small always-available card with today's active and idle
//! time, the tracking state and the current task.
//!
//! It is a second webview window of this app, not an OS widget, so both platforms
//! share one implementation. By default it sits behind other windows; pinning puts
//! it above them. It is closed, not hidden, when off, so it costs nothing then.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

use crate::settings::{SettingsState, WidgetSettings};

const LABEL: &str = "widget";
const MAX_HEIGHT: f64 = 860.0;
const WIDTH: f64 = 460.0;
const HEIGHT: f64 = 250.0;
const MIN_WIDTH: f64 = 220.0;
const MIN_HEIGHT: f64 = 56.0;
/// Gap to the screen edges at the default position, in logical pixels.
const MARGIN: f64 = 20.0;

fn current(app: &AppHandle) -> WidgetSettings {
    app.try_state::<Arc<SettingsState>>()
        .map(|s| s.current.lock().unwrap().widget.clone())
        .unwrap_or_default()
}

fn save(state: &SettingsState) {
    let settings = state.current.lock().unwrap();
    if let Err(e) = crate::settings::save(&state.path, &settings) {
        crate::log_warn!("widget", "could not save widget settings: {e}");
    }
}

fn update(app: &AppHandle, change: impl FnOnce(&mut WidgetSettings)) {
    if let Some(state) = app.try_state::<Arc<SettingsState>>() {
        change(&mut state.current.lock().unwrap().widget);
        save(&state);
    }
}

pub fn is_enabled(app: &AppHandle) -> bool {
    current(app).enabled
}

pub fn set_enabled(app: &AppHandle, enabled: bool) {
    update(app, |w| w.enabled = enabled);
    sync(app);
}

pub fn set_pinned(app: &AppHandle, pinned: bool) {
    update(app, |w| w.pinned = pinned);
    if let Some(window) = app.get_webview_window(LABEL) {
        apply_level(&window, pinned || crate::notices::any(app));
    }
}

/// Take the organization's choices from the server and show them at once.
pub fn apply_policy(app: &AppHandle, feed: &crate::sync::client::WidgetFeed) {
    let now = current(app);
    let (allowed, sections) = if feed.managed {
        (feed.settings.enabled, feed.settings.sections.clone())
    } else {
        let own = WidgetSettings::default();
        (own.allowed, own.sections)
    };
    if now.allowed == allowed && now.sections == sections {
        return;
    }
    update(app, |w| {
        w.allowed = allowed;
        w.sections = sections;
    });
    sync(app);
}

/// Size the widget to what its page measured, moving it when it would run past the
/// edge of its screen.
pub fn fit(window: &WebviewWindow, width: f64, height: f64) {
    if window.label() != LABEL {
        return;
    }
    let width = width.clamp(MIN_WIDTH, WIDTH);
    let height = height.clamp(MIN_HEIGHT, MAX_HEIGHT);
    let _ = window.set_size(LogicalSize::new(width, height));
    let (Ok(at), Ok(Some(monitor))) = (window.outer_position(), window.current_monitor()) else {
        return;
    };
    let fitted = Area::of(&monitor).fit((at.x, at.y), (width, height));
    if fitted != (at.x, at.y) {
        let _ = window.set_position(PhysicalPosition::new(fitted.0, fitted.1));
    }
}

/// Open, raise or close the widget to match the settings, the setup state and the
/// waiting alerts. An alert brings it above other windows until it is dealt with,
/// and opens it, showing the alert alone, when the widget itself is off.
///
/// Runs on its own thread: building a webview window inside a synchronous command
/// or menu handler deadlocks on Windows.
pub fn sync(app: &AppHandle) {
    static BUSY: Mutex<()> = Mutex::new(());
    let app = app.clone();
    std::thread::spawn(move || {
        let _one_at_a_time = BUSY.lock().unwrap_or_else(|e| e.into_inner());
        let settings = current(&app);
        crate::tray::set_widget_checked(&app, settings.enabled, settings.allowed);
        let alert = crate::notices::any(&app);
        let wanted = !crate::tray::in_setup() && (alert || (settings.enabled && settings.allowed));
        match (app.get_webview_window(LABEL), wanted) {
            (None, true) => {
                if let Err(e) = open(&app, &settings, alert) {
                    crate::log_warn!("widget", "could not open the widget: {e}");
                }
            }
            (Some(window), true) => {
                apply_level(&window, settings.pinned || alert);
                let _ = app.emit("feed-changed", ());
            }
            (Some(window), false) => {
                let _ = window.destroy();
            }
            (None, false) => {}
        }
    });
}

fn open(app: &AppHandle, settings: &WidgetSettings, alert: bool) -> tauri::Result<()> {
    let url = format!("index.html?widget=1&pinned={}", settings.pinned as u8);
    let card = WebviewWindowBuilder::new(app, LABEL, WebviewUrl::App(url.into()))
        .title("Bebo Productivity")
        .inner_size(WIDTH, HEIGHT)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .decorations(false)
        .skip_taskbar(true)
        // It must never take the keyboard from what the person is doing.
        .focused(false)
        .focusable(false)
        .accept_first_mouse(true)
        .visible(false);
    // macOS rounds the window itself (`style_mac_window`). Elsewhere the page draws
    // the round card, so the window behind it is see-through and has no frame shadow.
    #[cfg(target_os = "macos")]
    let card = card.shadow(true);
    #[cfg(not(target_os = "macos"))]
    let card = card.transparent(true).shadow(false);
    let window = card.build()?;

    if let Some(position) = start_position(&window, settings) {
        let _ = window.set_position(position);
    }
    #[cfg(target_os = "macos")]
    style_mac_window(&window);
    apply_level(&window, settings.pinned || alert);

    let handle = app.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Moved(position) => remember_position(&handle, *position),
        // Cmd+W / Alt+F4: the same as its own close button.
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            set_enabled(&handle, false);
        }
        _ => {}
    });
    window.show()
}

fn apply_level(window: &WebviewWindow, above: bool) {
    // Each call resets the level on macOS, so the one being turned on goes last.
    if above {
        let _ = window.set_always_on_bottom(false);
        let _ = window.set_always_on_top(true);
    } else {
        let _ = window.set_always_on_top(false);
        let _ = window.set_always_on_bottom(true);
    }
}

/// A screen's usable area in physical pixels.
#[derive(Clone, Copy)]
struct Area {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    scale: f64,
}

impl Area {
    fn of(m: &tauri::Monitor) -> Self {
        let work = m.work_area();
        Area {
            x: work.position.x,
            y: work.position.y,
            width: work.size.width as i32,
            height: work.size.height as i32,
            scale: m.scale_factor(),
        }
    }

    /// Whether the middle of the card's top strip lands here, so it can be seen
    /// and dragged.
    fn can_reach(&self, (x, y): (i32, i32)) -> bool {
        let grab_x = x + (MIN_WIDTH / 2.0 * self.scale) as i32;
        let grab_y = y + (MIN_HEIGHT / 2.0 * self.scale) as i32;
        (self.x..self.x + self.width).contains(&grab_x)
            && (self.y..self.y + self.height).contains(&grab_y)
    }

    /// The nearest corner that keeps a card of this logical size on the screen.
    fn fit(&self, (x, y): (i32, i32), (width, height): (f64, f64)) -> (i32, i32) {
        let right = self.x + self.width - (width * self.scale) as i32;
        let bottom = self.y + self.height - (height * self.scale) as i32;
        (x.min(right).max(self.x), y.min(bottom).max(self.y))
    }

    fn top_right(&self, width: f64) -> (i32, i32) {
        (
            self.x + self.width - ((width + MARGIN) * self.scale) as i32,
            self.y + (MARGIN * self.scale) as i32,
        )
    }
}

/// The saved position while a connected screen still shows it, else the top right
/// of the main screen.
fn pick_position(
    saved: Option<(i32, i32)>,
    screens: &[Area],
    primary: Option<Area>,
) -> Option<(i32, i32)> {
    saved
        // No screen is reported while they are all asleep; that says nothing about it.
        .filter(|p| screens.is_empty() || screens.iter().any(|s| s.can_reach(*p)))
        .or_else(|| {
            primary
                .or(screens.first().copied())
                .map(|s| s.top_right(WIDTH))
        })
}

fn start_position(
    window: &WebviewWindow,
    settings: &WidgetSettings,
) -> Option<PhysicalPosition<i32>> {
    let screens: Vec<Area> = window
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(Area::of)
        .collect();
    let primary = window
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| Area::of(&m));
    pick_position(settings.position, &screens, primary).map(|(x, y)| PhysicalPosition::new(x, y))
}

/// Keep the position in memory at once and write it when the drag settles: a drag
/// sends an event for every pixel.
fn remember_position(app: &AppHandle, position: PhysicalPosition<i32>) {
    static SAVE_PENDING: AtomicBool = AtomicBool::new(false);
    let Some(state) = app.try_state::<Arc<SettingsState>>() else {
        return;
    };
    let state = state.inner().clone();
    state.current.lock().unwrap().widget.position = Some((position.x, position.y));
    if !SAVE_PENDING.swap(true, Ordering::AcqRel) {
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(800));
            SAVE_PENDING.store(false, Ordering::Release);
            save(&state);
        });
    }
}

/// Rounded corners (Windows 11 rounds the window itself), on every Space, and left
/// in place by Show Desktop and Mission Control.
#[cfg(target_os = "macos")]
fn style_mac_window(window: &WebviewWindow) {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};

    const CORNER_RADIUS: f64 = 28.0;
    // NSWindowCollectionBehavior: canJoinAllSpaces | stationary | ignoresCycle
    // | fullScreenAuxiliary, so an alert shows over a full-screen app too.
    let behavior: usize = (1 << 0) | (1 << 4) | (1 << 6) | (1 << 8);

    let target = window.clone();
    let _ = window.run_on_main_thread(move || {
        let Ok(ptr) = target.ns_window() else { return };
        // SAFETY: a live NSWindow owned by `target`, used on the main thread.
        unsafe {
            let ns_window = &*(ptr as *const AnyObject);
            let clear: *mut AnyObject = msg_send![class!(NSColor), clearColor];
            let _: () = msg_send![ns_window, setOpaque: false];
            let _: () = msg_send![ns_window, setBackgroundColor: clear];
            let _: () = msg_send![ns_window, setCollectionBehavior: behavior];
            let view: *mut AnyObject = msg_send![ns_window, contentView];
            if view.is_null() {
                return;
            }
            let _: () = msg_send![view, setWantsLayer: true];
            let layer: *mut AnyObject = msg_send![view, layer];
            if !layer.is_null() {
                let _: () = msg_send![layer, setCornerRadius: CORNER_RADIUS];
                let _: () = msg_send![layer, setMasksToBounds: true];
            }
            let _: () = msg_send![ns_window, invalidateShadow];
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const MAIN: Area = Area {
        x: 0,
        y: 25,
        width: 1440,
        height: 875,
        scale: 1.0,
    };
    const SECOND: Area = Area {
        x: 1440,
        y: 0,
        width: 3840,
        height: 2160,
        scale: 2.0,
    };

    #[test]
    fn a_saved_position_is_kept_only_while_a_screen_shows_it() {
        let on_second = Some((3000, 400));
        assert_eq!(
            pick_position(on_second, &[MAIN, SECOND], Some(MAIN)),
            on_second
        );
        // All screens asleep: keep it.
        assert_eq!(pick_position(on_second, &[], Some(MAIN)), on_second);
        // The second screen was unplugged: back to the main one.
        assert_eq!(
            pick_position(on_second, &[MAIN], Some(MAIN)),
            Some((960, 45))
        );
        assert_eq!(
            pick_position(None, &[MAIN, SECOND], Some(MAIN)),
            Some((960, 45))
        );
    }

    #[test]
    fn a_card_that_grows_past_an_edge_moves_back_in() {
        let size = (460.0, 300.0);
        assert_eq!(MAIN.fit((100, 100), size), (100, 100));
        assert_eq!(MAIN.fit((1200, 800), size), (980, 600));
        assert_eq!(MAIN.fit((-50, 0), size), (0, 25));
        assert_eq!(SECOND.fit((5000, 2000), size), (4360, 1560));
        assert_eq!(MAIN.fit((100, 800), (460.0, 2000.0)), (100, 25));
    }

    #[test]
    fn the_default_position_follows_the_screen_scale() {
        assert_eq!(
            pick_position(None, &[SECOND], None),
            Some((1440 + 3840 - 960, 40))
        );
        assert_eq!(pick_position(None, &[], None), None);
    }
}
