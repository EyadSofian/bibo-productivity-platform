//! Read-only check of this user's macOS login session. Capture is allowed only
//! while the session owns the console and the screen is unlocked; an
//! unavailable OS answer denies capture (fail closed), as on Windows.

use core_foundation::base::{CFType, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
use core_foundation::string::CFString;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGSessionCopyCurrentDictionary() -> CFDictionaryRef;
}

fn flag(session: &CFDictionary<CFString, CFType>, key: &str) -> Option<bool> {
    session
        .find(CFString::new(key))
        .and_then(|value| value.downcast::<CFBoolean>())
        .map(bool::from)
}

fn allowed(on_console: Option<bool>, locked: Option<bool>) -> bool {
    // "Screen is locked" is only present while it is; absent means unlocked.
    on_console == Some(true) && locked != Some(true)
}

pub fn capture_allowed() -> bool {
    let raw = unsafe { CGSessionCopyCurrentDictionary() };
    if raw.is_null() {
        // No window-server session (logged out, or running headless).
        return false;
    }
    let session: CFDictionary<CFString, CFType> =
        unsafe { CFDictionary::wrap_under_create_rule(raw) };
    allowed(
        flag(&session, "kCGSSessionOnConsoleKey"),
        flag(&session, "CGSSessionScreenIsLocked"),
    )
}

#[cfg(test)]
mod tests {
    use super::allowed;

    #[test]
    fn capture_needs_an_unlocked_console_session() {
        assert!(allowed(Some(true), None));
        assert!(allowed(Some(true), Some(false)));
        assert!(!allowed(Some(true), Some(true)));
        assert!(!allowed(Some(false), None));
        assert!(!allowed(None, None));
    }
}
