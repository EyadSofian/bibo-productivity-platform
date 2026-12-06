//! Which optional Windows Graphics Capture settings to request, given what the
//! running Windows build supports.
//!
//! `windows-capture` refuses to start at all when any setting other than
//! `Default` is requested on a build that lacks the matching API. On Windows 10
//! 22H2 (build 19045) that is the case for both settings we used to force:
//!
//! - `IsBorderRequired` arrived with build 20348. On older builds the yellow
//!   capture border cannot be turned off, so `Default` still shows it.
//! - `MinUpdateInterval` arrived with Windows 11 24H2. Without it the frame rate
//!   is capped in software instead, before any frame is copied off the GPU.
//!
//! The capture border is never turned off: this module only ever chooses between
//! "require the border" and "leave the OS default", and on every Windows build
//! that default is a visible border.
//!
//! Kept free of Windows types so the decisions are tested on every platform.

use std::time::{Duration, Instant};

/// What the running Windows build supports, from `ApiInformation` checks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OsSupport {
    /// `GraphicsCaptureSession.IsCursorCaptureEnabled` (Windows 10 2004+).
    pub cursor: bool,
    /// `GraphicsCaptureSession.IsBorderRequired` (build 20348+).
    pub border: bool,
    /// `GraphicsCaptureSession.MinUpdateInterval` (Windows 11 24H2+).
    pub min_update_interval: bool,
}

/// The settings to request. `false` / `None` means "leave the OS default".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CaptureOptions {
    /// Ask for the cursor explicitly. Without the API the OS captures it anyway.
    pub cursor: bool,
    /// Ask for the border explicitly. Without the API the OS always draws it.
    pub border: bool,
    /// Cap the frame rate at the source.
    pub source_interval: Option<Duration>,
    /// Cap the frame rate in our frame callback, when the source cannot.
    pub software_interval: Option<Duration>,
}

impl CaptureOptions {
    /// Never requests a setting the OS lacks, so capture can always start.
    pub fn choose(support: OsSupport, fps: u32) -> Self {
        let interval = Duration::from_micros(1_000_000 / u64::from(fps.max(1)));
        Self {
            cursor: support.cursor,
            border: support.border,
            source_interval: support.min_update_interval.then_some(interval),
            software_interval: (!support.min_update_interval).then_some(interval),
        }
    }

    /// True when this Windows build lacked a setting and the OS default or the
    /// software frame cap is used instead.
    pub fn fell_back(&self) -> bool {
        !self.cursor || !self.border || self.software_interval.is_some()
    }

    /// One log line naming what was requested and what fell back to the OS
    /// default. Settings names only; no window titles or paths.
    pub fn describe(&self) -> String {
        let cursor = if self.cursor {
            "requested"
        } else {
            "os_default"
        };
        let border = if self.border {
            "required"
        } else {
            "os_default"
        };
        let rate = match (self.source_interval, self.software_interval) {
            (Some(d), _) => format!("source {}ms", d.as_millis()),
            (None, Some(d)) => format!("software {}ms", d.as_millis()),
            (None, None) => "unlimited".into(),
        };
        format!("cursor={cursor} border={border} frame_cap={rate}")
    }
}

/// Lets at most one frame through per interval, for builds without
/// `MinUpdateInterval`.
#[derive(Debug)]
pub struct FrameGate {
    interval: Duration,
    next: Option<Instant>,
}

impl FrameGate {
    /// Frames arrive on display refresh ticks (about 16.7 ms at 60 Hz), so a
    /// frame landing a hair before the deadline is still taken. Without this a
    /// 15 fps target would drop to 12 fps on a 60 Hz display.
    const SLACK: Duration = Duration::from_millis(4);

    pub fn new(interval: Duration) -> Self {
        Self {
            interval,
            next: None,
        }
    }

    /// True when the frame arriving at `now` should be delivered.
    pub fn admit(&mut self, now: Instant) -> bool {
        match self.next {
            Some(next) if now + Self::SLACK < next => false,
            _ => {
                self.next = Some(now + self.interval);
                true
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const WIN10_22H2: OsSupport = OsSupport {
        cursor: true,
        border: false,
        min_update_interval: false,
    };
    const WIN11_24H2: OsSupport = OsSupport {
        cursor: true,
        border: true,
        min_update_interval: true,
    };

    #[test]
    fn windows_10_requests_nothing_it_lacks_and_keeps_the_os_border() {
        let o = CaptureOptions::choose(WIN10_22H2, 15);
        assert!(o.cursor);
        assert!(
            !o.border,
            "IsBorderRequired is missing; the OS default border applies"
        );
        assert_eq!(o.source_interval, None);
        assert_eq!(o.software_interval, Some(Duration::from_micros(66_666)));
        assert_eq!(
            o.describe(),
            "cursor=requested border=os_default frame_cap=software 66ms"
        );
        assert!(o.fell_back());
    }

    #[test]
    fn windows_11_requires_the_border_and_caps_at_the_source() {
        let o = CaptureOptions::choose(WIN11_24H2, 15);
        assert!(o.cursor && o.border);
        assert_eq!(o.source_interval, Some(Duration::from_micros(66_666)));
        assert_eq!(o.software_interval, None);
        assert_eq!(
            o.describe(),
            "cursor=requested border=required frame_cap=source 66ms"
        );
        assert!(!o.fell_back());
    }

    #[test]
    fn early_windows_11_requires_the_border_and_caps_in_software() {
        let support = OsSupport {
            min_update_interval: false,
            ..WIN11_24H2
        };
        let o = CaptureOptions::choose(support, 15);
        assert!(o.border);
        assert_eq!(o.source_interval, None);
        assert!(o.software_interval.is_some());
    }

    #[test]
    fn zero_fps_is_treated_as_one() {
        let o = CaptureOptions::choose(WIN10_22H2, 0);
        assert_eq!(o.software_interval, Some(Duration::from_secs(1)));
    }

    #[test]
    fn gate_holds_15_fps_on_a_60_hz_display() {
        let t0 = Instant::now();
        let mut gate = FrameGate::new(Duration::from_micros(66_666));
        // One second of 60 Hz ticks.
        let admitted = (0..60)
            .filter(|i| gate.admit(t0 + Duration::from_micros(16_667 * i)))
            .count();
        assert_eq!(admitted, 15);
    }

    #[test]
    fn gate_takes_the_first_frame_and_one_after_a_quiet_screen() {
        let t0 = Instant::now();
        let mut gate = FrameGate::new(Duration::from_millis(100));
        assert!(gate.admit(t0));
        assert!(!gate.admit(t0 + Duration::from_millis(50)));
        // WGC sends nothing while the screen is still; the next change is shown.
        assert!(gate.admit(t0 + Duration::from_secs(5)));
    }
}
