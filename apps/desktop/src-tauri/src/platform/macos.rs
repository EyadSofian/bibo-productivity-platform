//! macOS platform backend (see docs/06-macos-compatibility.md).
//!
//! Screen capture / input permission checks, System Settings deep links, the
//! low-level key-down counting tap, and idle detection. Version branches are kept
//! here so they don't leak into the trackers. Selected by `#[cfg(target_os = "macos")]`
//! in `platform/mod.rs`, which re-exports everything below.

use super::{CapabilityRow, Permission, PermissionState};
use crate::settings::Settings;

/// The 3 macOS TCC rows for the data-driven setup screen. Ignores `Settings` —
/// state comes from the OS. All three are requestable + have Settings deep links.
pub fn capability_rows(_s: &Settings) -> Vec<CapabilityRow> {
    let row = |key: &str, label: &str, description: &str, p: Permission| CapabilityRow {
        key: key.to_string(),
        label: label.to_string(),
        description: description.to_string(),
        state: permission_status(p),
        required: true,
        can_request: true,
        can_open_settings: true,
    };
    vec![
        row(
            "accessibility",
            "Accessibility",
            "Lets the app read the active app/window and the address of the web page open in your browser — never page contents.",
            Permission::Accessibility,
        ),
        row(
            "input_monitoring",
            "Input Monitoring",
            "Lets the app count keystrokes, mouse clicks and scrolling (counts only — never which keys).",
            Permission::InputMonitoring,
        ),
        row(
            "screen_recording",
            "Screen Recording",
            "Lets the app capture periodic screenshots and show your screen live when your company opens a live view. macOS shows its recording indicator while it does.",
            Permission::ScreenRecording,
        ),
    ]
}

/// `x-apple.systempreferences:` deep link to the exact Settings pane.
fn settings_url(p: Permission) -> &'static str {
    match p {
        Permission::Accessibility => {
            "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        }
        Permission::InputMonitoring => {
            "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent"
        }
        Permission::ScreenRecording => {
            "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        }
    }
}

/// Open the System Settings pane for `p`. Falls back to the Privacy & Security
/// root if the specific pane id isn't recognized on this macOS version.
pub fn open_settings(p: Permission) {
    let url = settings_url(p);
    if std::process::Command::new("open").arg(url).spawn().is_err() {
        let _ = std::process::Command::new("open")
            .arg("x-apple.systempreferences:com.apple.preference.security")
            .spawn();
    }
}

// ---------- permission status ----------

pub fn permission_status(p: Permission) -> PermissionState {
    // ApplicationServices: AXIsProcessTrusted (non-prompting).
    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> u8;
    }
    // IOKit: IOHIDCheckAccess — 0 granted, 1 denied, 2 unknown.
    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOHIDCheckAccess(request: u32) -> u32;
    }
    // CoreGraphics: preflight screen capture without prompting.
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
    }
    const KIO_HID_REQUEST_TYPE_LISTEN_EVENT: u32 = 1;
    const KIO_HID_ACCESS_TYPE_GRANTED: u32 = 0;

    let granted = match p {
        Permission::Accessibility => unsafe { AXIsProcessTrusted() != 0 },
        Permission::InputMonitoring => unsafe {
            IOHIDCheckAccess(KIO_HID_REQUEST_TYPE_LISTEN_EVENT) == KIO_HID_ACCESS_TYPE_GRANTED
        },
        Permission::ScreenRecording => unsafe { CGPreflightScreenCaptureAccess() },
    };
    if granted {
        PermissionState::Granted
    } else {
        PermissionState::Denied
    }
}

/// Trigger the OS's first-time Screen Recording prompt (only this one can be
/// requested programmatically). Returns whether access is granted afterwards.
pub fn request_screen_recording() -> bool {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGRequestScreenCaptureAccess() -> bool;
    }
    unsafe { CGRequestScreenCaptureAccess() }
}

/// Ask macOS for Input Monitoring. This is what *registers* the app in the
/// Input Monitoring list and shows the first-time prompt. Returns current grant.
pub fn request_input_monitoring() -> bool {
    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOHIDRequestAccess(request: u32) -> bool;
    }
    const KIO_HID_REQUEST_TYPE_LISTEN_EVENT: u32 = 1;
    unsafe { IOHIDRequestAccess(KIO_HID_REQUEST_TYPE_LISTEN_EVENT) }
}

/// Prompt for Accessibility (with the system dialog). Registers the app in the
/// Accessibility list and prompts when not yet trusted. Returns current trust.
pub fn request_accessibility() -> bool {
    use core_foundation::base::TCFType;
    use core_foundation::boolean::CFBoolean;
    use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
    use core_foundation::string::{CFString, CFStringRef};

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        static kAXTrustedCheckOptionPrompt: CFStringRef;
        fn AXIsProcessTrustedWithOptions(options: CFDictionaryRef) -> u8;
    }

    unsafe {
        let key = CFString::wrap_under_get_rule(kAXTrustedCheckOptionPrompt);
        let value = CFBoolean::true_value();
        let options = CFDictionary::from_CFType_pairs(&[(key.as_CFType(), value.as_CFType())]);
        AXIsProcessTrustedWithOptions(options.as_concrete_TypeRef()) != 0
    }
}

// ---------- input counting tap (task 17) ----------
//
// A minimal, listen-only CoreGraphics event tap that ONLY counts input: key-down
// events, mouse button presses, user-driven scroll events, and how far the
// pointer travelled. It never decodes which key was pressed (that decoding — via
// Text Input Source APIs that assert the main thread — is what crashed the `rdev`
// approach when run off the main thread), and it keeps no pointer position or
// target window. Counting-only is also exactly our privacy guarantee.

mod keytap {
    use super::super::{
        move_distance, KEY_PRESS_COUNT, MOUSE_CLICK_COUNT, MOUSE_MOVE_PX, SCROLL_COUNT,
    };
    use std::os::raw::c_void;
    use std::ptr;
    use std::sync::atomic::{AtomicPtr, Ordering};

    type CFMachPortRef = *mut c_void;
    type CFStringRef = *const c_void;
    type CGEventRef = *mut c_void;
    type CGEventTapProxy = *mut c_void;
    type CGEventTapCallBack =
        extern "C" fn(CGEventTapProxy, u32, CGEventRef, *mut c_void) -> CGEventRef;

    static TAP_PORT: AtomicPtr<c_void> = AtomicPtr::new(ptr::null_mut());

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventTapCreate(
            tap: u32,
            place: u32,
            options: u32,
            mask: u64,
            cb: CGEventTapCallBack,
            user: *mut c_void,
        ) -> CFMachPortRef;
        fn CGEventTapEnable(tap: CFMachPortRef, enable: bool);
        fn CGEventGetIntegerValueField(event: CGEventRef, field: u32) -> i64;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFMachPortCreateRunLoopSource(
            alloc: *const c_void,
            port: CFMachPortRef,
            order: i64,
        ) -> *mut c_void;
        fn CFRunLoopGetCurrent() -> *mut c_void;
        fn CFRunLoopAddSource(rl: *mut c_void, source: *mut c_void, mode: CFStringRef);
        fn CFRunLoopRun();
        static kCFRunLoopCommonModes: CFStringRef;
    }

    const KEY_DOWN: u32 = 10; // kCGEventKeyDown
    const LEFT_MOUSE_DOWN: u32 = 1; // kCGEventLeftMouseDown
    const RIGHT_MOUSE_DOWN: u32 = 3; // kCGEventRightMouseDown
    const OTHER_MOUSE_DOWN: u32 = 25; // kCGEventOtherMouseDown
    const MOUSE_MOVED: u32 = 5; // kCGEventMouseMoved
    const LEFT_MOUSE_DRAGGED: u32 = 6; // kCGEventLeftMouseDragged
    const RIGHT_MOUSE_DRAGGED: u32 = 7; // kCGEventRightMouseDragged
    const OTHER_MOUSE_DRAGGED: u32 = 27; // kCGEventOtherMouseDragged
    const SCROLL_WHEEL: u32 = 22; // kCGEventScrollWheel
    const FIELD_MOUSE_DELTA_X: u32 = 4; // kCGMouseEventDeltaX
    const FIELD_MOUSE_DELTA_Y: u32 = 5; // kCGMouseEventDeltaY
    /// kCGScrollWheelEventMomentumPhase: non-zero while a trackpad coasts after
    /// the fingers lift. That motion is the OS, not the person, so it is skipped.
    const FIELD_SCROLL_MOMENTUM_PHASE: u32 = 123;
    const TAP_DISABLED_TIMEOUT: u32 = 0xFFFF_FFFE;
    const TAP_DISABLED_USER_INPUT: u32 = 0xFFFF_FFFF;

    extern "C" fn callback(
        _proxy: CGEventTapProxy,
        etype: u32,
        event: CGEventRef,
        _user: *mut c_void,
    ) -> CGEventRef {
        match etype {
            // COUNT ONLY — the key itself is never read or stored.
            KEY_DOWN => {
                KEY_PRESS_COUNT.fetch_add(1, Ordering::Relaxed);
            }
            LEFT_MOUSE_DOWN | RIGHT_MOUSE_DOWN | OTHER_MOUSE_DOWN => {
                MOUSE_CLICK_COUNT.fetch_add(1, Ordering::Relaxed);
            }
            MOUSE_MOVED | LEFT_MOUSE_DRAGGED | RIGHT_MOUSE_DRAGGED | OTHER_MOUSE_DRAGGED => {
                // Relative deltas only: the absolute position is never read.
                let (dx, dy) = unsafe {
                    (
                        CGEventGetIntegerValueField(event, FIELD_MOUSE_DELTA_X),
                        CGEventGetIntegerValueField(event, FIELD_MOUSE_DELTA_Y),
                    )
                };
                MOUSE_MOVE_PX.fetch_add(move_distance(dx, dy), Ordering::Relaxed);
            }
            SCROLL_WHEEL => {
                let momentum =
                    unsafe { CGEventGetIntegerValueField(event, FIELD_SCROLL_MOMENTUM_PHASE) };
                if momentum == 0 {
                    SCROLL_COUNT.fetch_add(1, Ordering::Relaxed);
                }
            }
            _ => {}
        }
        if etype == TAP_DISABLED_TIMEOUT || etype == TAP_DISABLED_USER_INPUT {
            // macOS can disable a slow tap; re-enable it.
            let p = TAP_PORT.load(Ordering::Relaxed);
            if !p.is_null() {
                unsafe { CGEventTapEnable(p, true) };
            }
        }
        event
    }

    /// Create a listen-only input tap and run its run loop (blocks while
    /// active). Returns `false` immediately if the tap can't be created — i.e.
    /// Input Monitoring isn't granted yet.
    pub fn run() -> bool {
        const HID_TAP: u32 = 0; // kCGHIDEventTap
        const HEAD_INSERT: u32 = 0; // kCGHeadInsertEventTap
        const LISTEN_ONLY: u32 = 1; // kCGEventTapOptionListenOnly
        let mask: u64 = [
            KEY_DOWN,
            LEFT_MOUSE_DOWN,
            RIGHT_MOUSE_DOWN,
            OTHER_MOUSE_DOWN,
            MOUSE_MOVED,
            LEFT_MOUSE_DRAGGED,
            RIGHT_MOUSE_DRAGGED,
            OTHER_MOUSE_DRAGGED,
            SCROLL_WHEEL,
        ]
        .iter()
        .fold(0u64, |m, t| m | (1u64 << t));

        unsafe {
            let tap = CGEventTapCreate(
                HID_TAP,
                HEAD_INSERT,
                LISTEN_ONLY,
                mask,
                callback,
                ptr::null_mut(),
            );
            if tap.is_null() {
                return false;
            }
            TAP_PORT.store(tap, Ordering::Relaxed);
            let source = CFMachPortCreateRunLoopSource(ptr::null(), tap, 0);
            CFRunLoopAddSource(CFRunLoopGetCurrent(), source, kCFRunLoopCommonModes);
            CGEventTapEnable(tap, true);
            CFRunLoopRun(); // blocks while the tap is active
        }
        true
    }
}

/// Run the input-counting tap — keys, clicks, scrolls, pointer travel (blocks
/// while active). Returns false if the tap couldn't be created (permission
/// missing) so the caller can retry.
pub fn run_keyboard_tap() -> bool {
    keytap::run()
}

/// Seconds since the last user input (keyboard or mouse). Drives idle detection;
/// needs no special permission. Grows while the screen is locked or asleep, so
/// those states naturally count as idle.
pub fn idle_seconds() -> f64 {
    // kCGEventSourceStateHIDSystemState = 1, kCGAnyInputEventType = 0xFFFFFFFF.
    const HID_SYSTEM_STATE: u32 = 1;
    const ANY_INPUT_EVENT: u32 = 0xFFFF_FFFF;
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(state: u32, event_type: u32) -> f64;
    }
    unsafe { CGEventSourceSecondsSinceLastEventType(HID_SYSTEM_STATE, ANY_INPUT_EVENT) }
}

// ---------- native browser URL reader ----------

/// Why a browser read produced no URL. Typed so the device health report can
/// say what went wrong without ever carrying a URL or a window title. The
/// slugs match the Windows reader so the server sees one vocabulary.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowserReadMiss {
    /// The foreground app is not a supported browser.
    NotBrowser,
    /// The browser has no focused window (minimized, closing, full-screen space switch).
    NoWindow,
    /// The Accessibility API refused the browser (permission revoked, browser busy).
    AxError,
    /// The window exposed no web page (start page, settings, a tab still loading).
    NoAddressBar,
    /// The page is not a web address (new tab, file://, browser-internal pages).
    NotWebAddress,
}

impl BrowserReadMiss {
    pub fn slug(self) -> &'static str {
        match self {
            Self::NotBrowser => "not_browser",
            Self::NoWindow => "no_window",
            Self::AxError => "ax_error",
            Self::NoAddressBar => "no_address_bar",
            Self::NotWebAddress => "not_web_address",
        }
    }
}

/// Reads the address of the page shown in the foreground browser through the
/// macOS Accessibility API, using the Accessibility permission the app already
/// asks for. No browser extension and no Apple Events (Automation) permission
/// are needed.
///
/// It reads only the `AXURL` attribute of the browser's web-area element, the
/// same value a screen reader announces -- never page contents, form values,
/// cookies or keystrokes.
pub struct BrowserUrlReader {
    /// Chromium builds its accessibility tree only once a client asks for it.
    /// Remember which browser processes were already asked.
    enabled_pids: std::collections::HashMap<i64, std::time::Instant>,
    cached: Option<ax::CachedArea>,
}

impl BrowserUrlReader {
    /// `None` until the Accessibility permission is granted; the caller retries.
    pub fn new() -> Option<Self> {
        if permission_status(Permission::Accessibility) != PermissionState::Granted {
            return None;
        }
        Some(Self {
            enabled_pids: std::collections::HashMap::new(),
            cached: None,
        })
    }

    pub fn read(
        &mut self,
        active: &super::ActiveWindowInfo,
    ) -> Result<super::BrowserAddress, BrowserReadMiss> {
        let (browser, chromium) =
            browser_name(&active.app_name).ok_or(BrowserReadMiss::NotBrowser)?;
        let pid = i32::try_from(active.pid).map_err(|_| BrowserReadMiss::NoWindow)?;
        let app = ax::Element::application(pid).ok_or(BrowserReadMiss::AxError)?;
        if chromium && !self.enabled_pids.contains_key(&active.pid) {
            // Chromium's documented switch for assistive clients. It turns on the
            // browser's own accessibility tree; nothing is changed on the page.
            app.set_bool("AXManualAccessibility", true);
            self.enabled_pids.insert(active.pid, std::time::Instant::now());
        }
        // A browser with every window closed still answers, with itself.
        let window = app
            .element("AXFocusedWindow")
            .or_else(|| app.element("AXMainWindow"))
            .filter(|window| window.role().as_deref() == Some("AXWindow"))
            .ok_or(BrowserReadMiss::NoWindow)?;

        let address = |url: String| super::BrowserAddress {
            url,
            browser: browser.to_string(),
        };

        // Fast path: the page area found last time for this window.
        if let Some(cached) = self
            .cached
            .as_ref()
            .filter(|c| c.pid == pid && c.window == window)
        {
            if let Some(url) = cached.area.url() {
                return normalize_page_url(&url)
                    .map(address)
                    .ok_or(BrowserReadMiss::NotWebAddress);
            }
            self.cached = None;
        }

        let Some(area) = ax::largest_web_area(&window) else {
            // Some Chrome installs never expose the page itself (ticket 162).
            // Ask again now and then, and meanwhile read the address bar.
            if chromium {
                let stale = self
                    .enabled_pids
                    .get(&active.pid)
                    .is_none_or(|at| at.elapsed() >= REASSERT_ACCESSIBILITY);
                if stale {
                    app.set_bool("AXManualAccessibility", true);
                    self.enabled_pids.insert(active.pid, std::time::Instant::now());
                }
            }
            let typed = ax::address_bar_value(&window).ok_or(BrowserReadMiss::NoAddressBar)?;
            return address_bar_url(&typed)
                .map(address)
                .ok_or(BrowserReadMiss::NotWebAddress);
        };
        let url = area.url().ok_or(BrowserReadMiss::NotWebAddress)?;
        self.cached = Some(ax::CachedArea { pid, window, area });
        normalize_page_url(&url)
            .map(address)
            .ok_or(BrowserReadMiss::NotWebAddress)
    }
}

/// Display name for a supported browser, and whether it is Chromium-based.
fn browser_name(app_name: &str) -> Option<(&'static str, bool)> {
    let app = app_name.to_ascii_lowercase();
    if app.contains("edge") {
        Some(("Edge", true))
    } else if app.contains("chrome") || app == "chromium" {
        Some(("Chrome", true))
    } else if app.contains("brave") {
        Some(("Brave", true))
    } else if app == "arc" {
        Some(("Arc", true))
    } else if app.contains("vivaldi") {
        Some(("Vivaldi", true))
    } else if app.contains("opera") {
        Some(("Opera", true))
    } else if app.contains("yandex") {
        Some(("Yandex", true))
    } else if app.contains("firefox") {
        Some(("Firefox", false))
    } else if app.contains("safari") {
        Some(("Safari", false))
    } else {
        None
    }
}

/// Only web pages count as visits. `AXURL` is always a full URL, so there is no
/// scheme guessing here (unlike the Windows address-bar text).
/// How often to ask a Chromium browser again to expose its page tree.
const REASSERT_ACCESSIBILITY: std::time::Duration = std::time::Duration::from_secs(30);

/// The address-bar text as a page URL. Chrome hides `https://`, so a bare
/// host or host/path gets it back; text with spaces is a search being typed,
/// and browser-internal pages (chrome://, about:) are not web addresses.
fn address_bar_url(raw: &str) -> Option<String> {
    let text = raw.trim();
    if text.is_empty() || text.len() > 4096 || text.chars().any(char::is_whitespace) {
        return None;
    }
    if text.starts_with("http://") || text.starts_with("https://") {
        return normalize_page_url(text);
    }
    if text.contains("://") || text.starts_with("about:") || text.starts_with("chrome:") || text.starts_with("edge:") {
        return None;
    }
    let host = text.split(['/', '?', '#']).next().unwrap_or("");
    let plausible_host = host.contains('.')
        && !host.starts_with('.')
        && !host.ends_with('.')
        && host.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':') || !c.is_ascii());
    plausible_host.then(|| format!("https://{text}"))
}

fn normalize_page_url(raw: &str) -> Option<String> {
    let url = raw.trim();
    let web = url.starts_with("https://") || url.starts_with("http://");
    (web && url.len() <= 4096 && !url.chars().any(char::is_whitespace)).then(|| url.to_string())
}

/// Thin, safe wrappers over the few Accessibility calls the reader needs.
mod ax {
    use core_foundation::array::{CFArray, CFArrayRef};
    use core_foundation::base::{CFType, CFTypeRef, TCFType};
    use core_foundation::boolean::CFBoolean;
    use core_foundation::string::{CFString, CFStringRef};
    use core_foundation::url::CFURL;
    use std::os::raw::c_void;

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXUIElementCreateApplication(pid: i32) -> CFTypeRef;
        fn AXUIElementCopyAttributeValue(
            element: CFTypeRef,
            attribute: CFStringRef,
            value: *mut CFTypeRef,
        ) -> i32;
        fn AXUIElementSetAttributeValue(
            element: CFTypeRef,
            attribute: CFStringRef,
            value: CFTypeRef,
        ) -> i32;
        fn AXUIElementSetMessagingTimeout(element: CFTypeRef, seconds: f32) -> i32;
        fn AXValueGetValue(value: CFTypeRef, kind: u32, out: *mut c_void) -> u8;
    }

    const AX_SUCCESS: i32 = 0;
    const AX_VALUE_CG_SIZE: u32 = 2;
    /// A busy browser must not stall the tracker thread.
    const MESSAGING_TIMEOUT_S: f32 = 0.5;
    /// Bounds on the one-off search for the page area. Browser chrome is
    /// shallow; the page itself is never descended into.
    const MAX_DEPTH: usize = 24;
    const MAX_NODES: usize = 1500;

    /// An `AXUIElementRef`, retained for as long as this value lives.
    #[derive(Clone)]
    pub struct Element(CFType);

    impl PartialEq for Element {
        fn eq(&self, other: &Self) -> bool {
            // CFEqual: the same UI element, even through different references.
            self.0 == other.0
        }
    }

    pub struct CachedArea {
        pub pid: i32,
        pub window: Element,
        pub area: Element,
    }

    impl Element {
        pub fn application(pid: i32) -> Option<Self> {
            let raw = unsafe { AXUIElementCreateApplication(pid) };
            if raw.is_null() {
                return None;
            }
            unsafe { AXUIElementSetMessagingTimeout(raw, MESSAGING_TIMEOUT_S) };
            Some(Self(unsafe { CFType::wrap_under_create_rule(raw) }))
        }

        fn copy(&self, attribute: &str) -> Option<CFType> {
            let name = CFString::new(attribute);
            let mut value: CFTypeRef = std::ptr::null();
            let status = unsafe {
                AXUIElementCopyAttributeValue(
                    self.0.as_CFTypeRef(),
                    name.as_concrete_TypeRef(),
                    &mut value,
                )
            };
            if status != AX_SUCCESS || value.is_null() {
                return None;
            }
            Some(unsafe { CFType::wrap_under_create_rule(value) })
        }

        pub fn element(&self, attribute: &str) -> Option<Element> {
            self.copy(attribute).map(Element)
        }

        pub fn set_bool(&self, attribute: &str, value: bool) {
            let name = CFString::new(attribute);
            let flag = if value {
                CFBoolean::true_value()
            } else {
                CFBoolean::false_value()
            };
            unsafe {
                AXUIElementSetAttributeValue(
                    self.0.as_CFTypeRef(),
                    name.as_concrete_TypeRef(),
                    flag.as_CFTypeRef(),
                );
            }
        }

        pub(super) fn role(&self) -> Option<String> {
            self.copy("AXRole")?
                .downcast::<CFString>()
                .map(|s| s.to_string())
        }

        fn children(&self) -> Vec<Element> {
            let Some(value) = self.copy("AXChildren") else {
                return Vec::new();
            };
            if !value.instance_of::<CFArray<CFType>>() {
                return Vec::new();
            }
            // Retained by `value`, which outlives this borrow.
            let array: CFArray<CFType> =
                unsafe { CFArray::wrap_under_get_rule(value.as_CFTypeRef() as CFArrayRef) };
            array.iter().map(|child| Element(child.clone())).collect()
        }

        fn area(&self) -> f64 {
            let Some(value) = self.copy("AXSize") else {
                return 0.0;
            };
            let mut size = [0f64; 2];
            let ok = unsafe {
                AXValueGetValue(
                    value.as_CFTypeRef(),
                    AX_VALUE_CG_SIZE,
                    size.as_mut_ptr().cast(),
                )
            };
            if ok == 0 {
                return 0.0;
            }
            size[0].max(0.0) * size[1].max(0.0)
        }

        fn string(&self, attribute: &str) -> Option<String> {
            self.copy(attribute)?
                .downcast::<CFString>()
                .map(|s| s.to_string())
        }

        /// The page address of a web-area element.
        pub fn url(&self) -> Option<String> {
            let value = self.copy("AXURL")?;
            if let Some(url) = value.downcast::<CFURL>() {
                return Some(url.get_string().to_string());
            }
            value.downcast::<CFString>().map(|s| s.to_string())
        }
    }

    /// Controls whose children never hold a page: tabs, buttons and menus.
    /// Skipping them keeps a window with many tabs inside the node budget.
    fn is_leafy(role: Option<&str>) -> bool {
        matches!(
            role,
            Some("AXRadioButton" | "AXButton" | "AXPopUpButton" | "AXMenuButton" | "AXMenuBar" | "AXImage" | "AXStaticText")
        )
    }

    /// The browser's address bar text: the first text field outside any page
    /// whose description names the address bar, else the first text field
    /// whose value looks like an address.
    pub fn address_bar_value(window: &Element) -> Option<String> {
        let mut queue = std::collections::VecDeque::from([(window.clone(), 0usize)]);
        let mut visited = 0usize;
        let mut fallback: Option<String> = None;
        while let Some((element, depth)) = queue.pop_front() {
            visited += 1;
            if visited > MAX_NODES {
                break;
            }
            let role = element.role();
            match role.as_deref() {
                Some("AXWebArea") => continue,
                Some("AXTextField" | "AXComboBox") => {
                    let value = element.string("AXValue").unwrap_or_default();
                    let label = format!(
                        "{} {}",
                        element.string("AXDescription").unwrap_or_default(),
                        element.string("AXTitle").unwrap_or_default()
                    )
                    .to_lowercase();
                    if !value.is_empty() && (label.contains("address") || label.contains("عنوان") || label.contains("url")) {
                        return Some(value);
                    }
                    if fallback.is_none() && super::address_bar_url(&value).is_some() {
                        fallback = Some(value);
                    }
                    continue;
                }
                _ => {}
            }
            if depth < MAX_DEPTH && !is_leafy(role.as_deref()) {
                queue.extend(element.children().into_iter().map(|child| (child, depth + 1)));
            }
        }
        fallback
    }

    /// The main page of a browser window: the largest `AXWebArea`, so a side
    /// panel or a small embedded view never wins over the tab being looked at.
    pub fn largest_web_area(window: &Element) -> Option<Element> {
        let mut queue = std::collections::VecDeque::from([(window.clone(), 0usize)]);
        let mut visited = 0usize;
        let mut best: Option<(f64, Element)> = None;
        while let Some((element, depth)) = queue.pop_front() {
            visited += 1;
            if visited > MAX_NODES {
                break;
            }
            if element.role().as_deref() == Some("AXWebArea") {
                let area = element.area();
                if best.as_ref().is_none_or(|(size, _)| area > *size) {
                    best = Some((area, element));
                }
                // Never walk into the page itself.
                continue;
            }
            if depth < MAX_DEPTH && !is_leafy(element.role().as_deref()) {
                queue.extend(
                    element
                        .children()
                        .into_iter()
                        .map(|child| (child, depth + 1)),
                );
            }
        }
        best.map(|(_, element)| element)
    }
}

#[cfg(test)]
mod browser_url_tests {
    use super::*;

    #[test]
    fn address_bar_text_becomes_a_page_url() {
        assert_eq!(address_bar_url("engosoft.com/web#id=5").as_deref(), Some("https://engosoft.com/web#id=5"));
        assert_eq!(address_bar_url("https://chat.engosoft.com/app").as_deref(), Some("https://chat.engosoft.com/app"));
        assert_eq!(address_bar_url("localhost:3000/x"), None);
        assert_eq!(address_bar_url("how to use odoo"), None);
        assert_eq!(address_bar_url("chrome://settings"), None);
        assert_eq!(address_bar_url("about:blank"), None);
        assert_eq!(address_bar_url(""), None);
        assert_eq!(address_bar_url("موقع.مصر/صفحة").as_deref(), Some("https://موقع.مصر/صفحة"));
    }

    #[test]
    fn browsers_are_recognised_by_their_macos_app_names() {
        assert_eq!(browser_name("Google Chrome"), Some(("Chrome", true)));
        assert_eq!(browser_name("Microsoft Edge"), Some(("Edge", true)));
        assert_eq!(browser_name("Brave Browser"), Some(("Brave", true)));
        assert_eq!(browser_name("Arc"), Some(("Arc", true)));
        assert_eq!(browser_name("Safari"), Some(("Safari", false)));
        assert_eq!(browser_name("Firefox"), Some(("Firefox", false)));
        assert_eq!(browser_name("Finder"), None);
        assert_eq!(browser_name("Archive Utility"), None);
    }

    /// Manual check against a real browser. Needs the Accessibility
    /// permission for the process running the test:
    /// `BROWSER_PID=<pid> BROWSER_APP="Google Chrome" cargo test --lib reads_a_running_browser -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn reads_a_running_browser() {
        let pid: i64 = std::env::var("BROWSER_PID").unwrap().parse().unwrap();
        let app_name = std::env::var("BROWSER_APP").unwrap();
        let mut reader = BrowserUrlReader::new().expect("Accessibility permission");
        let active = super::super::ActiveWindowInfo {
            app_name,
            title: None,
            pid,
        };
        let first = reader.read(&active);
        println!("first read: {first:?}");
        // Chromium may need a moment to build its tree after being asked.
        std::thread::sleep(std::time::Duration::from_secs(2));
        let second = reader.read(&active);
        println!("second read: {second:?}");
        assert!(second.is_ok());
    }

    /// Manual: BROWSER_PID=<pid> cargo test reads_the_address_bar -- --ignored --nocapture
    #[test]
    #[ignore]
    fn reads_the_address_bar() {
        let pid: i32 = std::env::var("BROWSER_PID").unwrap().parse().unwrap();
        let app = ax::Element::application(pid).expect("app");
        let window = app.element("AXFocusedWindow").or_else(|| app.element("AXMainWindow")).expect("window");
        let text = ax::address_bar_value(&window);
        println!("address bar: {text:?} -> {:?}", text.as_deref().and_then(address_bar_url));
        assert!(text.as_deref().and_then(address_bar_url).is_some());
    }

    #[test]
    fn only_web_pages_are_recorded() {
        assert_eq!(
            normalize_page_url("https://example.com/a?b=1").as_deref(),
            Some("https://example.com/a?b=1")
        );
        assert_eq!(
            normalize_page_url("http://intranet:8080/").as_deref(),
            Some("http://intranet:8080/")
        );
        assert_eq!(normalize_page_url("chrome://newtab/"), None);
        assert_eq!(normalize_page_url("file:///Users/me/notes.txt"), None);
        assert_eq!(normalize_page_url("about:blank"), None);
        assert_eq!(normalize_page_url("favorites://"), None);
    }
}
