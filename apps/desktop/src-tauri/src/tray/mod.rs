//! Menu bar (status bar) item: shows tracking state and offers Start / Stop /
//! Open main UI / Quit. Also the single place pause state is changed, so the tray,
//! the dashboard pill, and the trackers stay in sync.
//!
//! Indicator (glanceable, updated every couple seconds):
//!   🟢 tracking   🟡 idle (present, not counting active time)   🔴 paused

use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager,
};

use crate::settings::SettingsState;
use crate::trackers::TrackerControl;

const TRAY_ID: &str = "main";

/// Handles to the menu items, so we can enable/disable (start/stop) and relabel
/// them (on a language change). Managed in Tauri state.
struct MenuItems {
    open: MenuItem<tauri::Wry>,
    widget: CheckMenuItem<tauri::Wry>,
    start: MenuItem<tauri::Wry>,
    stop: MenuItem<tauri::Wry>,
    version: MenuItem<tauri::Wry>,
    quit: MenuItem<tauri::Wry>,
}

/// True while the user is on the welcome/login/onboarding surfaces (not the
/// dashboard). Start stays disabled there — tracking is resumed by finishing
/// setup, not from the tray. Defaults to true until the UI reports otherwise.
static IN_SETUP: AtomicBool = AtomicBool::new(true);

/// The active UI locale persisted in settings (defaults to "en" if unavailable).
fn current_locale(app: &AppHandle) -> String {
    app.try_state::<Arc<SettingsState>>()
        .map(|s| s.current.lock().unwrap().locale.clone())
        .unwrap_or_else(|| "en".into())
}

/// Localized native (tray) strings. Brand name stays verbatim. Falls back to
/// English for any unknown locale.
fn tr(locale: &str, key: &str) -> String {
    #[allow(clippy::too_many_arguments)]
    let s = |en: &str,
             zh: &str,
             ja: &str,
             vi: &str,
             id: &str,
             fr: &str,
             es: &str,
             ar: &str|
     -> String {
        match locale {
            "zh" => zh,
            "ja" => ja,
            "vi" => vi,
            "id" => id,
            "fr" => fr,
            "es" => es,
            "ar" => ar,
            _ => en,
        }
        .to_string()
    };
    match key {
        "open" => s(
            "Open main UI",
            "打开主界面",
            "メイン画面を開く",
            "Mở giao diện chính",
            "Buka antarmuka utama",
            "Ouvrir l'interface",
            "Abrir la interfaz",
            "فتح الواجهة الرئيسية",
        ),
        "widget" => s(
            "Show desktop widget",
            "显示桌面小组件",
            "デスクトップウィジェットを表示",
            "Hiện tiện ích trên màn hình",
            "Tampilkan widget desktop",
            "Afficher le widget de bureau",
            "Mostrar el widget de escritorio",
            "إظهار الويدجت على سطح المكتب",
        ),
        "start" => s(
            "Start",
            "开始",
            "開始",
            "Bắt đầu",
            "Mulai",
            "Démarrer",
            "Iniciar",
            "بدء",
        ),
        "stop" => s(
            "Stop",
            "停止",
            "停止",
            "Dừng",
            "Hentikan",
            "Arrêter",
            "Detener",
            "إيقاف",
        ),
        "version" => s(
            "Version",
            "版本",
            "バージョン",
            "Phiên bản",
            "Versi",
            "Version",
            "Versión",
            "الإصدار",
        ),
        "quit" => s(
            "Quit Bebo Productivity",
            "退出 Bebo Productivity",
            "Bebo Productivity を終了",
            "Thoát Bebo Productivity",
            "Keluar dari Bebo Productivity",
            "Quitter Bebo Productivity",
            "Salir de Bebo Productivity",
            "إنهاء Bebo Productivity",
        ),
        "tip_signin" => s(
            "sign in again to sync",
            "请重新登录以同步",
            "同期するには再度サインインしてください",
            "đăng nhập lại để đồng bộ",
            "masuk lagi untuk menyinkronkan",
            "reconnectez-vous pour synchroniser",
            "inicia sesión de nuevo para sincronizar",
            "سجّل الدخول مرة أخرى للمزامنة",
        ),
        "tip_tracking" => s(
            "recording activity",
            "正在跟踪",
            "トラッキング中",
            "đang theo dõi",
            "melacak",
            "suivi en cours",
            "en seguimiento",
            "جارٍ تسجيل النشاط",
        ),
        "tip_idle" => s(
            "idle (not counting)",
            "空闲（未计数）",
            "アイドル（カウントなし）",
            "không hoạt động (không tính)",
            "diam (tidak menghitung)",
            "inactif (pas de comptage)",
            "inactivo (sin contar)",
            "خامل (لا يتم الاحتساب)",
        ),
        "tip_paused" => s(
            "paused",
            "已暂停",
            "一時停止中",
            "đã tạm dừng",
            "dijeda",
            "en pause",
            "en pausa",
            "متوقف مؤقتًا",
        ),
        _ => key.to_string(),
    }
}

#[derive(Clone, Copy, PartialEq)]
enum State {
    Tracking,
    Idle,
    Paused,
}

impl State {
    fn code(self) -> u8 {
        match self {
            State::Tracking => 0,
            State::Idle => 1,
            State::Paused => 2,
        }
    }
    fn label(self) -> &'static str {
        match self {
            State::Tracking => "tracking",
            State::Idle => "idle",
            State::Paused => "paused",
        }
    }
}

/// Last broadcast state code, so we only emit on change. 255 = "unset".
static LAST_STATE: AtomicU8 = AtomicU8::new(255);

/// Whether the user was already told that the server ended their session.
static EXPIRY_SHOWN: AtomicBool = AtomicBool::new(false);

fn expired_email(app: &AppHandle) -> Option<String> {
    app.try_state::<Arc<crate::sync::AuthState>>()
        .and_then(|auth| auth.expired_email())
}

/// Open the window on the sign-in form once per lost session: without it the
/// agent looks normal while the owner sees the device as offline (ticket 171).
fn announce_expired_session(app: &AppHandle) {
    match expired_email(app) {
        Some(email) => {
            if !EXPIRY_SHOWN.swap(true, Ordering::Relaxed) {
                let _ = app.emit("session-expired", email);
                show_main(app);
            }
        }
        None => EXPIRY_SHOWN.store(false, Ordering::Relaxed),
    }
}

// State-colored menu-bar glyphs (not template images, so the tint shows).
const ICON_TRACKING: &[u8] = include_bytes!("../../icons/tray/tray-tracking.png");
const ICON_IDLE: &[u8] = include_bytes!("../../icons/tray/tray-idle.png");
const ICON_PAUSED: &[u8] = include_bytes!("../../icons/tray/tray-paused.png");

fn icon_for(state: State) -> tauri::image::Image<'static> {
    let bytes = match state {
        State::Tracking => ICON_TRACKING,
        State::Idle => ICON_IDLE,
        State::Paused => ICON_PAUSED,
    };
    tauri::image::Image::from_bytes(bytes).expect("decode tray icon")
}

/// Build the tray icon + menu and start the status updater. Call once during setup.
pub fn build(app: &AppHandle, control: Arc<TrackerControl>) -> tauri::Result<()> {
    let loc = current_locale(app);
    let open = MenuItem::with_id(app, "open", tr(&loc, "open"), true, None::<&str>)?;
    let widget = CheckMenuItem::with_id(
        app,
        "widget",
        tr(&loc, "widget"),
        true,
        crate::widget::is_enabled(app),
        None::<&str>,
    )?;
    // Start resumes tracking, but only from the dashboard (disabled during
    // welcome/login/onboarding — see IN_SETUP). BRI-22
    let start = MenuItem::with_id(app, "start", tr(&loc, "start"), false, None::<&str>)?;
    let stop = MenuItem::with_id(app, "stop", tr(&loc, "stop"), true, None::<&str>)?;
    let version = MenuItem::with_id(
        app,
        "version",
        version_label(app, &loc),
        false,
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(app, "quit", tr(&loc, "quit"), true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &open,
            &widget,
            &PredefinedMenuItem::separator(app)?,
            &start,
            &stop,
            &PredefinedMenuItem::separator(app)?,
            &version,
            &quit,
        ],
    )?;

    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon_for(State::Tracking))
        .icon_as_template(false) // keep our state tint colors
        .menu(&menu)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "open" => show_main(app),
            "widget" => crate::widget::set_enabled(app, !crate::widget::is_enabled(app)),
            "start" => {
                set_user_paused(app, false);
            }
            "stop" => {
                set_user_paused(app, true);
            }
            "quit" => {
                let managed = app
                    .try_state::<Arc<TrackerControl>>()
                    .is_some_and(|c| c.managed_locked.load(Ordering::Relaxed));
                if !managed {
                    app.exit(0);
                }
            }
            _ => {}
        })
        .build(app)?;

    // Keep handles so refresh() can enable/disable Start vs Stop, and relabel() can
    // re-translate all items when the language changes.
    app.manage(MenuItems {
        open,
        widget,
        start,
        stop,
        version,
        quit,
    });

    refresh(app);
    start_status_updater(app.clone(), control);
    Ok(())
}

/// "Version 1.4.1" — localized word + the app version from tauri.conf.json.
fn version_label(app: &AppHandle, loc: &str) -> String {
    format!("{} {}", tr(loc, "version"), app.package_info().version)
}

/// Record whether the user is still in setup (welcome/login/onboarding) and pause
/// tracking accordingly; on the dashboard tracking resumes and Start becomes usable.
pub fn set_in_setup(app: &AppHandle, in_setup: bool) {
    IN_SETUP.store(in_setup, Ordering::Relaxed);
    let managed = app
        .try_state::<Arc<TrackerControl>>()
        .is_some_and(|c| c.managed_locked.load(Ordering::Relaxed));
    set_paused(app, in_setup && !managed);
    crate::widget::sync(app);
    crate::notices::refresh(app);
}

/// Whether the person is still on the welcome/login/onboarding surfaces.
pub fn in_setup() -> bool {
    IN_SETUP.load(Ordering::Relaxed)
}

/// Mirror whether the widget is on in the tray checkbox, greyed out when the
/// organization turned it off.
pub fn set_widget_checked(app: &AppHandle, checked: bool, allowed: bool) {
    if let Some(items) = app.try_state::<MenuItems>() {
        let _ = items.widget.set_checked(checked && allowed);
        let _ = items.widget.set_enabled(allowed);
    }
}

/// Show + focus the main window (it may be hidden in menu-bar-only mode).
pub fn show_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// The single source of truth for changing pause state: updates the trackers, the
/// tray indicator, and notifies the UI via an event.
pub fn set_paused(app: &AppHandle, paused: bool) {
    if let Some(c) = app.try_state::<Arc<TrackerControl>>() {
        c.paused.store(paused, Ordering::Relaxed);
    }
    refresh(app); // emits the new tracking-state + updates the badge
}

/// Employee-facing pause control. A locked organization policy removes the
/// local stop path; the owner can still stop collection remotely through the
/// per-device monitoring switch.
pub fn set_user_paused(app: &AppHandle, paused: bool) -> bool {
    let managed = app
        .try_state::<Arc<TrackerControl>>()
        .is_some_and(|c| c.managed_locked.load(Ordering::Relaxed));
    if managed && paused {
        refresh(app);
        return false;
    }
    set_paused(app, paused);
    true
}

/// Recompute the current state and update the tray (dispatched to the main thread,
/// since AppKit status-item updates must happen there).
pub fn refresh(app: &AppHandle) {
    let (paused, threshold) = match app.try_state::<Arc<TrackerControl>>() {
        Some(c) => (
            c.is_capture_paused(),
            c.idle_threshold_s.load(Ordering::Relaxed) as f64,
        ),
        None => (false, 60.0),
    };
    let state = if paused {
        State::Paused
    } else if crate::platform::idle_seconds() >= threshold {
        State::Idle
    } else {
        State::Tracking
    };

    // Broadcast to the UI only when the state actually changes.
    if LAST_STATE.swap(state.code(), Ordering::Relaxed) != state.code() {
        let _ = app.emit("tracking-state", state.label());
    }

    announce_expired_session(app);

    let app2 = app.clone();
    let _ = app.run_on_main_thread(move || render(&app2, state));
}

fn render(app: &AppHandle, state: State) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let loc = current_locale(app);
        let word = match state {
            State::Tracking => tr(&loc, "tip_tracking"),
            State::Idle => tr(&loc, "tip_idle"),
            State::Paused => tr(&loc, "tip_paused"),
        };
        let word = if expired_email(app).is_some() {
            tr(&loc, "tip_signin")
        } else {
            word
        };
        let tip = format!("Bebo Productivity — {word}");
        // The glyph's tint conveys the state — no separate dot/badge needed.
        let _ = tray.set_icon(Some(icon_for(state)));
        let _ = tray.set_tooltip(Some(tip));
    }

    // Stop is available only while running (tracking/idle); Start only while
    // paused AND on the dashboard (never from the setup surfaces).
    let paused = state == State::Paused;
    let managed = app
        .try_state::<Arc<TrackerControl>>()
        .is_some_and(|c| c.managed_locked.load(Ordering::Relaxed));
    if let Some(items) = app.try_state::<MenuItems>() {
        let _ = items
            .start
            .set_enabled(!managed && paused && !IN_SETUP.load(Ordering::Relaxed));
        let _ = items.stop.set_enabled(!managed && !paused);
        let _ = items.quit.set_enabled(!managed);
    }
}

/// Re-translate the tray menu items + tooltip to the current locale. Call after a
/// language change.
pub fn relabel(app: &AppHandle) {
    let loc = current_locale(app);
    if let Some(items) = app.try_state::<MenuItems>() {
        let _ = items.open.set_text(tr(&loc, "open"));
        let _ = items.widget.set_text(tr(&loc, "widget"));
        let _ = items.start.set_text(tr(&loc, "start"));
        let _ = items.stop.set_text(tr(&loc, "stop"));
        let _ = items.version.set_text(version_label(app, &loc));
        let _ = items.quit.set_text(tr(&loc, "quit"));
    }
    refresh(app); // re-renders the localized tooltip
}

fn start_status_updater(app: AppHandle, _control: Arc<TrackerControl>) {
    thread::spawn(move || loop {
        thread::sleep(Duration::from_secs(2));
        refresh(&app);
    });
}
