//! The desktop bubble: a small round button over the other windows that shows today's
//! active time, turns red with what waits for the person, and opens into a screen of
//! tabs.
//!
//! It is a second webview window of this app, so both platforms share one
//! implementation. The page says what it draws (`fit`); this file keeps the window
//! that size and in place. It is closed, not hidden, when off, so it costs nothing then.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{
    AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

use crate::settings::{SettingsState, WidgetSettings};

const LABEL: &str = "widget";
/// The closed bubble, a circle.
const BUBBLE: f64 = 56.0;
const MAX_WIDTH: f64 = 400.0;
const MAX_HEIGHT: f64 = 640.0;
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

/// Where the bubble is, and how the window around it lies while it is open.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
struct Place {
    /// Top-left of the closed bubble, in physical pixels.
    bubble: (i32, i32),
    open: bool,
    /// The corner of the bubble that stays put while the window grows.
    right: bool,
    bottom: bool,
    /// Where this file last put the window, and where before that.
    placed: (i32, i32),
    before: (i32, i32),
}

static PLACE: Mutex<Option<Place>> = Mutex::new(None);

impl Place {
    /// The window position for this size. Opening picks the corner that gives the
    /// window the free side of the screen; the corner then holds until it closes.
    fn fit(&mut self, area: &Area, (width, height): (f64, f64), open: bool) -> (i32, i32) {
        self.bubble = area.fit(self.bubble, (BUBBLE, BUBBLE));
        let bubble = area.px(BUBBLE);
        if open && !self.open {
            self.right = self.bubble.0 + bubble / 2 > area.x + area.width / 2;
            self.bottom = self.bubble.1 + bubble / 2 > area.y + area.height / 2;
        }
        self.open = open;
        let x = self.bubble.0
            + if open && self.right {
                bubble - area.px(width)
            } else {
                0
            };
        let y = self.bubble.1
            + if open && self.bottom {
                bubble - area.px(height)
            } else {
                0
            };
        self.before = self.placed;
        self.placed = area.fit((x, y), (width, height));
        self.placed
    }

    /// The window is now at `at`. When the person dragged it there, the bubble goes
    /// along; a move this file made says nothing.
    fn moved(&mut self, at: (i32, i32)) -> bool {
        let near = |p: (i32, i32)| (at.0 - p.0).abs() <= 1 && (at.1 - p.1).abs() <= 1;
        if near(self.placed) || near(self.before) {
            return false;
        }
        self.bubble.0 += at.0 - self.placed.0;
        self.bubble.1 += at.1 - self.placed.1;
        self.placed = at;
        self.before = at;
        true
    }
}

/// Size the window to what its page drew: "bubble", "peek" (an alert beside it) or
/// "panel" (the full screen). Only a panel, which the person opened, may take the
/// keyboard.
pub fn fit(window: &WebviewWindow, width: f64, height: f64, mode: &str) {
    if window.label() != LABEL {
        return;
    }
    let (open, panel) = (mode != "bubble", mode == "panel");
    let size = (
        width.clamp(BUBBLE, MAX_WIDTH),
        height.clamp(BUBBLE, MAX_HEIGHT),
    );
    let target = window.clone();
    // Moves are reported on the main thread too, so none is judged halfway.
    let _ = window.run_on_main_thread(move || {
        let Some(mut place) = *PLACE.lock().unwrap() else {
            return;
        };
        let Some(area) = area_at(&target, place.bubble) else {
            return;
        };
        let bubble = place.bubble;
        let at = place.fit(&area, size, open);
        *PLACE.lock().unwrap() = Some(place);
        let _ = target.set_size(LogicalSize::new(size.0, size.1));
        let _ = target.set_position(PhysicalPosition::new(at.0, at.1));
        if place.bubble != bubble {
            remember_position(target.app_handle(), place.bubble);
        }
        let _ = target.set_focusable(panel);
        if panel && !target.is_focused().unwrap_or(true) {
            let _ = target.set_focus();
        }
    });
}

/// The screen under the middle of the bubble, else the nearest the system names.
fn area_at(window: &WebviewWindow, bubble: (i32, i32)) -> Option<Area> {
    let screens: Vec<Area> = window
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(Area::of)
        .collect();
    screens
        .iter()
        .find(|s| s.can_reach(bubble))
        .copied()
        .or_else(|| {
            let current = window.current_monitor().ok().flatten();
            current.map(|m| Area::of(&m))
        })
        .or(screens.first().copied())
}

/// The last attempt to open the window failed.
static OPEN_FAILED: AtomicBool = AtomicBool::new(false);

/// Whether the bubble may be on screen at all: for anyone signed in, whether or not they
/// finished the setup screens, and for someone using the app alone once past them.
fn may_show(app: &AppHandle) -> bool {
    signed_in(app) || !crate::tray::in_setup()
}

fn signed_in(app: &AppHandle) -> bool {
    app.try_state::<Arc<crate::sync::AuthState>>()
        .is_some_and(|auth| auth.session().is_some())
}

fn wanted(app: &AppHandle, settings: &WidgetSettings) -> bool {
    may_show(app) && (crate::notices::any(app) || (settings.enabled && settings.allowed))
}

/// Put right what no event reports: someone signed in or out, the window failed to open,
/// or its screen was unplugged.
pub fn keep(app: &AppHandle) {
    let window = app.get_webview_window(LABEL);
    if window.is_some() != wanted(app, &current(app)) {
        sync(app);
    }
    if let Some(window) = window {
        let target = window.clone();
        let _ = window.run_on_main_thread(move || rescue(&target));
    }
}

/// Bring the closed bubble back to the main screen when no screen shows it.
fn rescue(window: &WebviewWindow) {
    let Some(place) = *PLACE.lock().unwrap() else {
        return;
    };
    let settings = WidgetSettings {
        position: Some(place.bubble),
        ..Default::default()
    };
    match start_position(window, &settings) {
        Some(at) if !place.open && at != place.bubble => {
            *PLACE.lock().unwrap() = Some(Place {
                bubble: at,
                placed: at,
                before: at,
                ..Place::default()
            });
            let _ = window.set_position(PhysicalPosition::new(at.0, at.1));
        }
        _ => {}
    }
}

/// What the owner sees about the bubble on this device.
pub fn state(app: &AppHandle) -> &'static str {
    let settings = current(app);
    let open = app
        .get_webview_window(LABEL)
        .is_some_and(|w| w.is_visible().unwrap_or(false));
    state_of(
        &settings,
        open,
        crate::tray::in_setup(),
        OPEN_FAILED.load(Ordering::Relaxed),
    )
}

fn state_of(settings: &WidgetSettings, open: bool, in_setup: bool, failed: bool) -> &'static str {
    match () {
        // Either way it still opens for an alert alone, which is not "on screen".
        _ if !settings.allowed => "company_off",
        _ if !settings.enabled => "hidden",
        _ if open && in_setup => "shown_setup",
        _ if open => "shown",
        _ if failed => "failed",
        _ => "opening",
    }
}

/// Open, raise or close the widget to match the settings, who is signed in and the
/// waiting alerts. An alert opens it, showing the alert alone, when the bubble itself
/// is off.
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
        match (app.get_webview_window(LABEL), wanted(&app, &settings)) {
            (None, true) => {
                let opened = open(&app, &settings);
                OPEN_FAILED.store(opened.is_err(), Ordering::Relaxed);
                if let Err(e) = opened {
                    crate::log_warn!("widget", "could not open the widget: {e}");
                }
            }
            (Some(_), true) => {
                let _ = app.emit("feed-changed", ());
            }
            (Some(window), false) => {
                let _ = window.destroy();
            }
            (None, false) => {}
        }
    });
}

fn open(app: &AppHandle, settings: &WidgetSettings) -> tauri::Result<()> {
    let url = WebviewUrl::App("index.html?widget=1".into());
    let card = WebviewWindowBuilder::new(app, LABEL, url)
        .title("Bebo Productivity")
        .inner_size(BUBBLE, BUBBLE)
        // Windows otherwise keeps every window wider than the bubble.
        .min_inner_size(BUBBLE, BUBBLE)
        .always_on_top(true)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .decorations(false)
        .skip_taskbar(true)
        // It must never take the keyboard from what the person is doing. `fit` allows
        // it once they open the panel themselves.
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

    // Every screen can be asleep; `fit` brings it in once one answers.
    let at = start_position(&window, settings).unwrap_or_default();
    *PLACE.lock().unwrap() = Some(Place {
        bubble: at,
        placed: at,
        before: at,
        ..Place::default()
    });
    let _ = window.set_position(PhysicalPosition::new(at.0, at.1));
    #[cfg(target_os = "macos")]
    style_mac_window(&window);

    let handle = app.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::Moved(at) => {
            let mut place = PLACE.lock().unwrap();
            if let Some(place) = place.as_mut() {
                if place.moved((at.x, at.y)) {
                    remember_position(&handle, place.bubble);
                }
            }
        }
        // Cmd+W / Alt+F4: the same as its own close button.
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            set_enabled(&handle, false);
        }
        _ => {}
    });
    window.show()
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

    fn px(&self, logical: f64) -> i32 {
        (logical * self.scale) as i32
    }

    /// Whether the middle of the bubble lands here, so it can be seen and dragged.
    fn can_reach(&self, (x, y): (i32, i32)) -> bool {
        let (grab_x, grab_y) = (x + self.px(BUBBLE / 2.0), y + self.px(BUBBLE / 2.0));
        (self.x..self.x + self.width).contains(&grab_x)
            && (self.y..self.y + self.height).contains(&grab_y)
    }

    /// The nearest corner that keeps a card of this logical size on the screen.
    fn fit(&self, (x, y): (i32, i32), (width, height): (f64, f64)) -> (i32, i32) {
        let right = self.x + self.width - self.px(width);
        let bottom = self.y + self.height - self.px(height);
        (x.min(right).max(self.x), y.min(bottom).max(self.y))
    }

    /// Halfway down the right edge, clear of title bars and notifications.
    fn beside(&self) -> (i32, i32) {
        (
            self.x + self.width - self.px(BUBBLE + MARGIN),
            self.y + (self.height - self.px(BUBBLE)) / 2,
        )
    }
}

/// The saved position while a connected screen still shows it, else the right edge
/// of the main screen.
fn pick_position(
    saved: Option<(i32, i32)>,
    screens: &[Area],
    primary: Option<Area>,
) -> Option<(i32, i32)> {
    saved
        // No screen is reported while they are all asleep; that says nothing about it.
        .filter(|p| screens.is_empty() || screens.iter().any(|s| s.can_reach(*p)))
        .or_else(|| primary.or(screens.first().copied()).map(|s| s.beside()))
}

fn start_position(window: &WebviewWindow, settings: &WidgetSettings) -> Option<(i32, i32)> {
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
    pick_position(settings.position, &screens, primary)
}

/// Keep the position in memory at once and write it when the drag settles: a drag
/// sends an event for every pixel.
fn remember_position(app: &AppHandle, position: (i32, i32)) {
    static SAVE_PENDING: AtomicBool = AtomicBool::new(false);
    let Some(state) = app.try_state::<Arc<SettingsState>>() else {
        return;
    };
    let state = state.inner().clone();
    state.current.lock().unwrap().widget.position = Some(position);
    if !SAVE_PENDING.swap(true, Ordering::AcqRel) {
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(800));
            SAVE_PENDING.store(false, Ordering::Release);
            save(&state);
        });
    }
}

/// Rounded corners, which make the closed bubble a circle, on every Space, and left
/// in place by Show Desktop and Mission Control.
#[cfg(target_os = "macos")]
fn style_mac_window(window: &WebviewWindow) {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};

    const CORNER_RADIUS: f64 = BUBBLE / 2.0;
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

    #[test]
    fn the_owner_is_told_why_the_bubble_is_not_on_screen() {
        let on = WidgetSettings::default();
        let hidden = WidgetSettings {
            enabled: false,
            ..on.clone()
        };
        let off = WidgetSettings {
            allowed: false,
            ..hidden.clone()
        };
        assert_eq!(state_of(&on, true, false, false), "shown");
        assert_eq!(state_of(&on, true, true, false), "shown_setup");
        assert_eq!(state_of(&on, false, false, true), "failed");
        assert_eq!(state_of(&on, false, false, false), "opening");
        // Open for an alert alone.
        assert_eq!(state_of(&hidden, true, false, false), "hidden");
        assert_eq!(state_of(&off, true, false, false), "company_off");
    }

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
            Some((1364, 434))
        );
        assert_eq!(
            pick_position(None, &[SECOND], None),
            Some((1440 + 3840 - 152, 1024))
        );
        assert_eq!(pick_position(None, &[], None), None);
    }

    fn at(bubble: (i32, i32)) -> Place {
        Place {
            bubble,
            placed: bubble,
            before: bubble,
            ..Place::default()
        }
    }

    const PANEL: (f64, f64) = (400.0, 640.0);

    #[test]
    fn it_opens_toward_the_free_side_and_closes_where_it_was() {
        // Right edge, low: grows left and up from the bubble's far corner.
        let mut place = at((1364, 700));
        assert_eq!(
            place.fit(&MAIN, PANEL, true),
            (1364 + 56 - 400, 700 + 56 - 640)
        );
        assert_eq!(place.fit(&MAIN, (56.0, 56.0), false), (1364, 700));
        // Left edge, high: grows right and down.
        let mut place = at((20, 60));
        assert_eq!(place.fit(&MAIN, PANEL, true), (20, 60));
        // The middle of a low screen: kept on it, and the bubble does not drift.
        let mut place = at((1364, 300));
        assert_eq!(place.fit(&MAIN, PANEL, true).1, 260);
        assert_eq!(place.fit(&MAIN, (56.0, 56.0), false), (1364, 300));
        // A retina screen counts in its own pixels.
        let mut place = at((5000, 1900));
        assert_eq!(
            place.fit(&SECOND, PANEL, true),
            (5000 + 112 - 800, 1900 + 112 - 1280)
        );
    }

    #[test]
    fn only_a_drag_moves_the_bubble() {
        let mut place = at((1364, 700));
        let open = place.fit(&MAIN, PANEL, true);
        // What `fit` did, reported late or a pixel off, is not a drag.
        assert!(!place.moved(open));
        assert!(!place.moved((1364, 700)));
        assert!(!place.moved((open.0 + 1, open.1)));
        assert_eq!(place.bubble, (1364, 700));
        // Dragging the open panel takes the bubble along, and it keeps its corner.
        assert!(place.moved((open.0 - 900, open.1 - 50)));
        assert_eq!(place.bubble, (464, 650));
        assert_eq!(place.fit(&MAIN, PANEL, true), (open.0 - 900, open.1 - 50));
        assert_eq!(place.fit(&MAIN, (56.0, 56.0), false), (464, 650));
        // Dragged past the edge, it comes back in.
        assert!(place.moved((-30, 2000)));
        assert_eq!(place.fit(&MAIN, (56.0, 56.0), false), (0, 844));
    }
}
