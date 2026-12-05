//! Windows platform backend (see docs/12-windows-support-plan.md §3).
//!
//! Selected by `#[cfg(target_os = "windows")]` in `platform/mod.rs`, which
//! re-exports everything below. Windows has no per-feature OS permission prompts,
//! so the permission API reports `Granted` and the request/open-settings calls are
//! no-ops; first-run consent + Settings opt-outs are handled in the UI (M3).
//!
//! Implemented here: idle detection via `GetLastInputInfo` (M1), keyboard
//! counting via a `WH_KEYBOARD_LL` hook (M2, see `run_keyboard_tap`) — count-only,
//! the keyboard `lparam` is never read — and mouse counting via a `WH_MOUSE_LL`
//! hook on the same thread: clicks, wheel notches and pointer travel, with no
//! position or target window retained. Active window and screenshots are cross-platform
//! (`active-win-pos-rs` / `xcap`) and live elsewhere.
//!
//! Not yet implemented: session events (lock/unlock, sleep/resume, user switching)
//! — see docs/IMPLEMENTATION_TASKS.md F2.

use super::{ActiveWindowInfo, BrowserAddress, CapabilityRow, Permission, PermissionState};
use crate::settings::Settings;

/// Windows capture/consent rows for the data-driven setup screen. There are no
/// per-feature OS prompts, so state is derived from the user's opt-out toggles and
/// whether they've consented; nothing is requestable or has a Settings deep link.
pub fn capability_rows(s: &Settings) -> Vec<CapabilityRow> {
    let state = |enabled: bool| {
        if s.consented && enabled {
            PermissionState::Granted
        } else {
            PermissionState::Denied
        }
    };
    vec![
        CapabilityRow {
            key: "keystrokes".to_string(),
            label: "Activity, keystroke and mouse counts".to_string(),
            description: "Tracks the active app/window and counts keystrokes, mouse clicks and \
                          scrolling (counts only — never which keys are pressed)."
                .to_string(),
            state: state(s.count_keystrokes),
            required: false,
            can_request: false,
            can_open_settings: false,
        },
        CapabilityRow {
            key: "browser_urls".to_string(),
            label: "Browser URLs and time".to_string(),
            description: "Records the active browser address and time spent. The browser extension is preferred; without it, Windows reads only the address bar through UI Automation — never page contents, form values, cookies, or typed keys."
                .to_string(),
            state: state(s.capture_browser_urls),
            required: false,
            can_request: false,
            can_open_settings: false,
        },
        CapabilityRow {
            key: "screenshots".to_string(),
            label: "Screenshots".to_string(),
            description: "Captures periodic screenshots of your screen(s).".to_string(),
            state: state(s.capture_screenshots),
            required: false,
            can_request: false,
            can_open_settings: false,
        },
    ]
}

// ---------- native browser address-bar reader ----------

/// Why an address-bar read produced no URL. Typed so the device health report
/// can say what went wrong without ever carrying a URL or a window title.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowserReadMiss {
    /// The foreground app is not a supported browser.
    NotBrowser,
    /// No foreground window (desktop, lock screen, UAC prompt).
    NoWindow,
    /// UI Automation refused the browser window.
    UiaError,
    /// The browser window exposed no address-bar edit control.
    NoAddressBar,
    /// The address bar holds no web address (new tab, settings, search text).
    NotWebAddress,
}

impl BrowserReadMiss {
    pub fn slug(self) -> &'static str {
        match self {
            Self::NotBrowser => "not_browser",
            Self::NoWindow => "no_window",
            Self::UiaError => "uia_error",
            Self::NoAddressBar => "no_address_bar",
            Self::NotWebAddress => "not_web_address",
        }
    }
}

/// What the cached address bar currently shows.
enum BarValue {
    Url(String),
    /// The employee is typing in the address bar: keep the page that is open.
    Editing,
    NotWeb,
}

/// The address bar found for one browser window, reused until it goes away so
/// a steady read is one property fetch instead of a walk of the whole window.
struct CachedBar {
    hwnd: isize,
    element: windows::Win32::UI::Accessibility::IUIAutomationElement,
    last_url: Option<String>,
}

/// A thread-affine Windows UI Automation client. Construct and use it on the
/// same dedicated tracker thread; `Drop` balances COM initialization there.
///
/// This is the primary URL source on Windows: no browser extension is needed.
/// It reads only the value of the browser's own address bar -- never page
/// contents, form fields, cookies or keystrokes.
pub struct BrowserUrlReader {
    automation: windows::Win32::UI::Accessibility::IUIAutomation,
    walker: Option<windows::Win32::UI::Accessibility::IUIAutomationTreeWalker>,
    cached: Option<CachedBar>,
}

/// Highest point (relative to the window top, physical pixels) at which an
/// unlabelled edit control is still treated as browser chrome. Generous for
/// 250% display scaling; the document-ancestor check is the real guard.
const STRUCTURAL_BAR_MAX_TOP: i32 = 340;
/// Address bars named in any language we recognise must sit in the toolbar.
const LABELLED_BAR_MAX_TOP: i32 = 340;

impl BrowserUrlReader {
    pub fn new() -> Option<Self> {
        use windows::Win32::System::Com::{
            CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
        };
        use windows::Win32::UI::Accessibility::{CUIAutomation, IUIAutomation};

        unsafe {
            if CoInitializeEx(None, COINIT_MULTITHREADED).is_err() {
                return None;
            }
            match CoCreateInstance::<_, IUIAutomation>(&CUIAutomation, None, CLSCTX_INPROC_SERVER) {
                Ok(automation) => {
                    let walker = automation.ControlViewWalker().ok();
                    Some(Self {
                        automation,
                        walker,
                        cached: None,
                    })
                }
                Err(_) => {
                    windows::Win32::System::Com::CoUninitialize();
                    None
                }
            }
        }
    }

    /// Read the URL shown in the foreground browser's address bar.
    pub fn read(&mut self, active: &ActiveWindowInfo) -> Result<BrowserAddress, BrowserReadMiss> {
        use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;

        let browser = browser_name(&active.app_name).ok_or(BrowserReadMiss::NotBrowser)?;
        let hwnd = unsafe { GetForegroundWindow() };
        if hwnd.0.is_null() {
            return Err(BrowserReadMiss::NoWindow);
        }
        let key = hwnd.0 as isize;
        let address = |url: String| BrowserAddress {
            url,
            browser: browser.to_string(),
        };

        // Fast path: the bar found last time for this window.
        if let Some(cached) = self.cached.as_mut().filter(|c| c.hwnd == key) {
            match read_bar(&cached.element) {
                Ok(BarValue::Url(url)) => {
                    cached.last_url = Some(url.clone());
                    return Ok(address(url));
                }
                Ok(BarValue::Editing) => {
                    return cached
                        .last_url
                        .clone()
                        .map(address)
                        .ok_or(BrowserReadMiss::NotWebAddress);
                }
                Ok(BarValue::NotWeb) => return Err(BrowserReadMiss::NotWebAddress),
                // The element went away (tab torn off, window rebuilt): search again.
                Err(()) => self.cached = None,
            }
        }

        let (element, value) = self.find_bar(hwnd)?;
        let mut cached = CachedBar {
            hwnd: key,
            element,
            last_url: None,
        };
        let result = match value {
            BarValue::Url(url) => {
                cached.last_url = Some(url.clone());
                Ok(address(url))
            }
            BarValue::Editing | BarValue::NotWeb => Err(BrowserReadMiss::NotWebAddress),
        };
        self.cached = Some(cached);
        result
    }

    /// Walk the browser window once and pick its address bar.
    ///
    /// A labelled bar (English, Arabic and other UI languages, Chromium's
    /// `OmniboxViewViews` class, Firefox's `urlbar-input`) wins. Otherwise the
    /// first edit control in the toolbar that is NOT inside the web page and
    /// holds a web address is used, so a browser in an unknown UI language still
    /// works without an extension.
    fn find_bar(
        &self,
        hwnd: windows::Win32::Foundation::HWND,
    ) -> Result<(windows::Win32::UI::Accessibility::IUIAutomationElement, BarValue), BrowserReadMiss>
    {
        use windows::core::VARIANT;
        use windows::Win32::UI::Accessibility::{
            TreeScope_Descendants, UIA_ControlTypePropertyId, UIA_EditControlTypeId,
        };

        unsafe {
            let root = self
                .automation
                .ElementFromHandle(hwnd)
                .map_err(|_| BrowserReadMiss::UiaError)?;
            let root_rect = root
                .CurrentBoundingRectangle()
                .map_err(|_| BrowserReadMiss::UiaError)?;
            let control_type = VARIANT::from(UIA_EditControlTypeId.0);
            let condition = self
                .automation
                .CreatePropertyCondition(UIA_ControlTypePropertyId, &control_type)
                .map_err(|_| BrowserReadMiss::UiaError)?;
            let elements = root
                .FindAll(TreeScope_Descendants, &condition)
                .map_err(|_| BrowserReadMiss::UiaError)?;
            let len = elements.Length().unwrap_or(0).clamp(0, 512);

            let mut saw_candidate = false;
            let mut best: Option<(i32, windows::Win32::UI::Accessibility::IUIAutomationElement, BarValue)> =
                None;
            for index in 0..len {
                let Ok(element) = elements.GetElement(index) else {
                    continue;
                };
                if element
                    .CurrentIsPassword()
                    .map(|v| v.as_bool())
                    .unwrap_or(true)
                {
                    continue;
                }
                let text = |v: windows::core::Result<windows::core::BSTR>| {
                    v.map(|b| b.to_string()).unwrap_or_default()
                };
                let name = text(element.CurrentName());
                let automation_id = text(element.CurrentAutomationId());
                let class_name = text(element.CurrentClassName());
                let top = element
                    .CurrentBoundingRectangle()
                    .ok()
                    .map(|r| r.top.saturating_sub(root_rect.top));
                let mut score = address_bar_score(&name, &automation_id, &class_name, top);
                if score <= 0 {
                    if !top.is_some_and(|v| (0..=STRUCTURAL_BAR_MAX_TOP).contains(&v))
                        || self.inside_web_page(&root, &element)
                    {
                        continue;
                    }
                    score = 1;
                }
                saw_candidate = true;
                let Ok(value) = read_bar(&element) else {
                    continue;
                };
                // An unlabelled control only counts when it really shows an address.
                if score == 1 && !matches!(value, BarValue::Url(_)) {
                    continue;
                }
                if best.as_ref().is_none_or(|(old, _, _)| score > *old) {
                    best = Some((score, element, value));
                }
            }
            match best {
                Some((_, element, value)) => Ok((element, value)),
                None if saw_candidate => Err(BrowserReadMiss::NotWebAddress),
                None => Err(BrowserReadMiss::NoAddressBar),
            }
        }
    }

    /// True when `element` sits inside the rendered web page rather than the
    /// browser's own toolbar, so a page's search box is never taken for the URL.
    fn inside_web_page(
        &self,
        root: &windows::Win32::UI::Accessibility::IUIAutomationElement,
        element: &windows::Win32::UI::Accessibility::IUIAutomationElement,
    ) -> bool {
        use windows::Win32::UI::Accessibility::UIA_DocumentControlTypeId;

        let Some(walker) = self.walker.as_ref() else {
            // Without a walker the structure cannot be verified: refuse.
            return true;
        };
        unsafe {
            let mut current = element.clone();
            for _ in 0..32 {
                let Ok(parent) = walker.GetParentElement(&current) else {
                    return false;
                };
                if self
                    .automation
                    .CompareElements(&parent, root)
                    .map(|same| same.as_bool())
                    .unwrap_or(false)
                {
                    return false;
                }
                if parent
                    .CurrentControlType()
                    .is_ok_and(|ct| ct == UIA_DocumentControlTypeId)
                {
                    return true;
                }
                let class = parent
                    .CurrentClassName()
                    .map(|b| b.to_string())
                    .unwrap_or_default();
                if class.contains("RenderWidgetHost") || class.contains("MozillaContentWindow") {
                    return true;
                }
                current = parent;
            }
            // Deeper than any browser toolbar: treat as page content.
            true
        }
    }
}

/// Current value of an address-bar element. `Err` means the element is gone.
fn read_bar(element: &windows::Win32::UI::Accessibility::IUIAutomationElement) -> Result<BarValue, ()> {
    use windows::Win32::UI::Accessibility::{IUIAutomationValuePattern, UIA_ValuePatternId};

    unsafe {
        let pattern = element
            .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
            .map_err(|_| ())?;
        let value = pattern.CurrentValue().map_err(|_| ())?.to_string();
        if let Some(url) = normalize_address_bar_value(&value) {
            return Ok(BarValue::Url(url));
        }
        if element.CurrentHasKeyboardFocus().is_ok_and(|f| f.as_bool()) {
            return Ok(BarValue::Editing);
        }
        Ok(BarValue::NotWeb)
    }
}

impl Drop for BrowserUrlReader {
    fn drop(&mut self) {
        // Release COM objects before the apartment goes away.
        self.cached = None;
        self.walker = None;
        unsafe { windows::Win32::System::Com::CoUninitialize() }
    }
}

fn browser_name(app_name: &str) -> Option<&'static str> {
    let app = app_name.to_ascii_lowercase();
    if app.contains("msedge") || app == "edge" || app.contains("microsoft edge") {
        Some("Edge")
    } else if app.contains("chrome") {
        Some("Chrome")
    } else if app.contains("brave") {
        Some("Brave")
    } else if app.contains("firefox") {
        Some("Firefox")
    } else if app.contains("vivaldi") {
        Some("Vivaldi")
    } else if app.contains("opera") {
        Some("Opera")
    } else if app.contains("yandex") {
        Some("Yandex")
    } else {
        None
    }
}

fn address_bar_score(name: &str, automation_id: &str, class_name: &str, top: Option<i32>) -> i32 {
    // An address bar lives in the browser chrome, not in the document body.
    if top.is_none_or(|v| !(0..=LABELLED_BAR_MAX_TOP).contains(&v)) {
        return 0;
    }
    let metadata = format!("{name} {automation_id} {class_name}").to_lowercase();
    // Most specific first. Class names and automation ids do not change with
    // the browser's UI language; the names below cover the languages in use.
    let strong = [
        "omniboxviewviews",
        "urlbar-input",
        "chrome_omniboxview",
        "address and search bar",
        "address bar",
        "search or enter address",
        "enter address",
        "location bar",
        "omnibox",
        "urlbar",
        // Arabic: "شريط العناوين والبحث" (Chrome/Edge), "شريط العنوان".
        "شريط العناوين",
        "شريط العنوان",
        // French, Spanish, German.
        "barre d'adresse",
        "barra de direcciones",
        "adressleiste",
    ];
    strong
        .iter()
        .position(|marker| metadata.contains(marker))
        .map(|index| 100 - index as i32)
        .unwrap_or(0)
}

fn normalize_address_bar_value(raw: &str) -> Option<String> {
    let value = raw.trim();
    if value.is_empty()
        || value.len() > 4096
        || value.chars().any(char::is_whitespace)
        || value.starts_with("chrome://")
        || value.starts_with("edge://")
        || value.starts_with("brave://")
        || value.starts_with("opera://")
        || value.starts_with("vivaldi://")
        || value.starts_with("about:")
        || value.starts_with("file:")
        || value.starts_with("chrome-extension:")
        || value.starts_with("extension:")
    {
        return None;
    }
    if value.starts_with("https://") || value.starts_with("http://") {
        return Some(value.to_string());
    }
    // Chrome/Edge usually omit the scheme in the exposed address-bar value.
    // Only normalize values that look like a host; search terms stay out.
    let host = value.split(['/', '?', '#']).next().unwrap_or_default();
    let (name, port) = match host.rsplit_once(':') {
        Some((name, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => {
            (name, Some(port))
        }
        _ => (host, None),
    };
    let valid_chars = !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || c == '-' || c == '.' || c == '_');
    if !valid_chars || name.starts_with('.') || name.ends_with('.') {
        return None;
    }
    // A dotted host is a site; a bare name is accepted only with an explicit
    // port or as localhost, so a one-word search is never taken for a URL.
    let looks_like_host = name.contains('.') || name.eq_ignore_ascii_case("localhost") || port.is_some();
    looks_like_host.then(|| format!("https://{value}"))
}

#[cfg(test)]
mod browser_url_tests {
    use super::*;

    #[test]
    fn recognises_supported_browser_process_names() {
        assert_eq!(browser_name("chrome.exe"), Some("Chrome"));
        assert_eq!(browser_name("msedge.exe"), Some("Edge"));
        assert_eq!(browser_name("Brave Browser"), Some("Brave"));
        assert_eq!(browser_name("notepad.exe"), None);
    }

    #[test]
    fn accepts_web_addresses_but_rejects_private_browser_pages_and_search_terms() {
        assert_eq!(
            normalize_address_bar_value("https://example.com/a?q=1"),
            Some("https://example.com/a?q=1".into())
        );
        assert_eq!(
            normalize_address_bar_value("example.com/path"),
            Some("https://example.com/path".into())
        );
        for rejected in [
            "chrome://settings",
            "about:blank",
            "hello world",
            "file:///secret",
        ] {
            assert_eq!(normalize_address_bar_value(rejected), None);
        }
    }

    #[test]
    fn requires_address_bar_metadata_in_the_browser_chrome() {
        assert!(address_bar_score("Address and search bar", "", "", Some(90)) > 0);
        assert_eq!(address_bar_score("Search", "", "", Some(90)), 0);
        assert_eq!(
            address_bar_score("Address and search bar", "", "", Some(600)),
            0
        );
    }

    #[test]
    fn recognises_localized_and_class_named_address_bars() {
        assert!(address_bar_score("شريط العناوين والبحث", "", "", Some(90)) > 0);
        assert!(address_bar_score("", "", "OmniboxViewViews", Some(90)) > 0);
        assert!(address_bar_score("", "urlbar-input", "", Some(90)) > 0);
        assert!(
            address_bar_score("", "", "OmniboxViewViews", Some(90))
                > address_bar_score("Address bar", "", "", Some(90))
        );
    }

    #[test]
    fn accepts_hosts_with_ports_but_not_single_search_words() {
        assert_eq!(
            normalize_address_bar_value("localhost:3000/app"),
            Some("https://localhost:3000/app".into())
        );
        assert_eq!(
            normalize_address_bar_value("intranet:8080"),
            Some("https://intranet:8080".into())
        );
        assert_eq!(
            normalize_address_bar_value("mail.google.com/mail/u/0/#inbox"),
            Some("https://mail.google.com/mail/u/0/#inbox".into())
        );
        for rejected in ["weather", "edge://newtab", "chrome-extension://abc/x.html", "a:b"] {
            assert_eq!(normalize_address_bar_value(rejected), None, "{rejected}");
        }
    }
}

/// No-op on Windows: there is no System Settings pane to grant a per-feature
/// permission. Opt-outs live in the app's own Settings screen.
pub fn open_settings(_p: Permission) {}

/// Windows has no per-feature OS permission model — everything is available
/// unless the user opts out in-app, so report `Granted`.
pub fn permission_status(_p: Permission) -> PermissionState {
    PermissionState::Granted
}

/// No OS prompt to request on Windows; capture works unless opted out in-app.
pub fn request_screen_recording() -> bool {
    true
}

/// No OS prompt to request on Windows.
pub fn request_input_monitoring() -> bool {
    true
}

/// No OS prompt to request on Windows.
pub fn request_accessibility() -> bool {
    true
}

/// Low-level keyboard hook callback. Runs on the thread that installed the hook
/// (see `run_keyboard_tap`). COUNT ONLY — we increment on key-down and never read
/// the key code / scan code from `lparam`, preserving the same privacy guarantee
/// as the macOS event tap.
unsafe extern "system" fn keyboard_hook_proc(
    code: i32,
    wparam: windows::Win32::Foundation::WPARAM,
    lparam: windows::Win32::Foundation::LPARAM,
) -> windows::Win32::Foundation::LRESULT {
    use std::sync::atomic::Ordering;
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, HC_ACTION, HHOOK, WM_KEYDOWN, WM_SYSKEYDOWN,
    };

    // Only act on HC_ACTION; anything < 0 must be passed straight through.
    if code == HC_ACTION as i32 {
        let msg = wparam.0 as u32;
        if msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN {
            super::KEY_PRESS_COUNT.fetch_add(1, Ordering::Relaxed);
        }
    }
    // hhk is ignored by the OS; pass a null handle.
    CallNextHookEx(HHOOK::default(), code, wparam, lparam)
}

/// Last pointer position seen by the mouse hook, packed as `(x << 32) | y`, so a
/// movement can be measured against it. `u64::MAX` means "none yet". Only the
/// distance between two points is kept; the points themselves are overwritten.
static LAST_POINTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(u64::MAX);

fn pack_point(x: i32, y: i32) -> u64 {
    ((x as u32 as u64) << 32) | (y as u32 as u64)
}

fn unpack_point(v: u64) -> (i32, i32) {
    ((v >> 32) as u32 as i32, v as u32 as i32)
}

/// Low-level mouse hook callback. Counts button presses and wheel notches, and
/// adds the length of each pointer hop to the travel total. Runs on the same
/// thread as the keyboard hook.
unsafe extern "system" fn mouse_hook_proc(
    code: i32,
    wparam: windows::Win32::Foundation::WPARAM,
    lparam: windows::Win32::Foundation::LPARAM,
) -> windows::Win32::Foundation::LRESULT {
    use std::sync::atomic::Ordering;
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, HC_ACTION, HHOOK, MSLLHOOKSTRUCT, WM_LBUTTONDOWN, WM_MBUTTONDOWN,
        WM_MOUSEHWHEEL, WM_MOUSEMOVE, WM_MOUSEWHEEL, WM_RBUTTONDOWN, WM_XBUTTONDOWN,
    };

    if code == HC_ACTION as i32 {
        match wparam.0 as u32 {
            WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_XBUTTONDOWN => {
                super::MOUSE_CLICK_COUNT.fetch_add(1, Ordering::Relaxed);
            }
            WM_MOUSEWHEEL | WM_MOUSEHWHEEL => {
                super::SCROLL_COUNT.fetch_add(1, Ordering::Relaxed);
            }
            WM_MOUSEMOVE if lparam.0 != 0 => {
                let info = &*(lparam.0 as *const MSLLHOOKSTRUCT);
                let here = pack_point(info.pt.x, info.pt.y);
                let before = LAST_POINTER.swap(here, Ordering::Relaxed);
                if before != u64::MAX {
                    let (bx, by) = unpack_point(before);
                    let dx = info.pt.x as i64 - bx as i64;
                    let dy = info.pt.y as i64 - by as i64;
                    super::MOUSE_MOVE_PX.fetch_add(super::move_distance(dx, dy), Ordering::Relaxed);
                }
            }
            _ => {}
        }
    }
    CallNextHookEx(HHOOK::default(), code, wparam, lparam)
}

/// Install a `WH_KEYBOARD_LL` low-level keyboard hook (and a `WH_MOUSE_LL` mouse
/// hook alongside it) and pump messages so they fire (low-level hooks are
/// delivered to the installing thread's message queue).
/// Blocks while active; the caller (`trackers::start_keyboard`) runs this on a
/// dedicated thread in a retry loop. Returns `false` immediately if the hook can't
/// be installed, so the caller idles and retries instead of busy-looping.
///
/// Note (see plan §8): a low-level hook cannot observe input routed to a
/// higher-integrity/elevated foreground app — counts simply pause for that window;
/// the app never crashes.
pub fn run_keyboard_tap() -> bool {
    use windows::Win32::Foundation::HINSTANCE;
    use windows::Win32::UI::WindowsAndMessaging::{
        DispatchMessageW, GetMessageW, SetWindowsHookExW, TranslateMessage, UnhookWindowsHookEx,
        MSG, WH_KEYBOARD_LL, WH_MOUSE_LL,
    };

    unsafe {
        // hMod = NULL is permitted for WH_KEYBOARD_LL; the proc lives in-process.
        let hook = match SetWindowsHookExW(
            WH_KEYBOARD_LL,
            Some(keyboard_hook_proc),
            HINSTANCE::default(),
            0,
        ) {
            Ok(h) => h,
            Err(_) => return false,
        };
        // Mouse counting rides on the same message loop. Failing to install it
        // must not cost the keyboard counts, so it is optional.
        let mouse_hook =
            SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook_proc), HINSTANCE::default(), 0).ok();

        // Message loop: GetMessageW blocks and lets the system deliver hook
        // callbacks on this thread. We never post WM_QUIT, so this runs until the
        // process exits; on the unexpected `0`/`-1` return we fall through and
        // unhook so the caller can retry.
        let mut msg = MSG::default();
        loop {
            let r = GetMessageW(&mut msg, None, 0, 0).0;
            if r == 0 || r == -1 {
                break;
            }
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }

        let _ = UnhookWindowsHookEx(hook);
        if let Some(mouse_hook) = mouse_hook {
            let _ = UnhookWindowsHookEx(mouse_hook);
        }
        LAST_POINTER.store(u64::MAX, std::sync::atomic::Ordering::Relaxed);
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pointer_packing_round_trips_negative_coordinates() {
        // Monitors left of or above the primary display have negative coordinates.
        for (x, y) in [(0, 0), (1920, 1080), (-1280, -720), (i32::MIN, i32::MAX)] {
            assert_eq!(unpack_point(pack_point(x, y)), (x, y));
        }
    }
}

/// Seconds since the last user input (keyboard or mouse), via `GetLastInputInfo`.
/// Needs no special permission. Like the macOS path, it grows while the session is
/// locked or the display is asleep, so those states count as idle.
pub fn idle_seconds() -> f64 {
    use windows::Win32::System::SystemInformation::GetTickCount;
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};

    let mut info = LASTINPUTINFO {
        cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    unsafe {
        if GetLastInputInfo(&mut info).as_bool() {
            // Both are 32-bit millisecond tick counts that wrap ~every 49 days;
            // wrapping_sub gives the correct elapsed interval across a wrap.
            let idle_ms = GetTickCount().wrapping_sub(info.dwTime);
            idle_ms as f64 / 1000.0
        } else {
            0.0
        }
    }
}
