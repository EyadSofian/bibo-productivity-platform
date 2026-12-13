//! Metrics and safe structured logging for the sidecar.
//!
//! Two hard rules, enforced here rather than left to callers:
//!
//! 1. **Nothing secret is ever logged.** No publisher token, no signed URL, no
//!    room-join credential. [`redact`] exists so a value that might carry one is
//!    reduced to a shape, never a value.
//! 2. **No screen content is ever logged.** Metrics describe the stream (rate, size,
//!    codec, drops), never what is on it.

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicU8, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

/// Which encoder is actually running.
///
/// This is reported rather than assumed: a machine silently falling back to the
/// software encoder is a support problem we want visible, not a mystery CPU cost.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EncoderKind {
    /// Hardware H.264 (NVENC / Quick Sync / AMF).
    Hardware,
    /// Software H.264. Declared explicitly - see the note above.
    Software,
    /// Not yet negotiated.
    Unknown,
}

impl EncoderKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Hardware => "hardware",
            Self::Software => "software",
            Self::Unknown => "unknown",
        }
    }
}

/// Why the capture last needed recovery (or could not start). A closed, typed
/// vocabulary so the operator sees a real reason instead of a generic timeout,
/// and so nothing free-form (window titles, paths) can leak through telemetry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum CaptureIssue {
    #[default]
    None,
    /// `GraphicsCaptureSession::IsSupported` is false (graphics stack not ready).
    WgcUnsupported,
    /// The requested monitor is not attached.
    NoMonitor,
    /// WGC refused to create the frame pool or session.
    StartFailed,
    /// Capture started but delivered no frame within the first-frame budget.
    NoFirstFrame,
    /// The capture item closed (display reset, GPU removed, session switch).
    CaptureClosed,
    /// Frames stopped arriving for longer than the stall budget.
    CaptureStalled,
    /// The machine was suspended; the capture is rebuilt after resume.
    ResumedFromSleep,
    /// Monitor count or primary resolution changed.
    DisplayChanged,
    /// This Windows build lacks a capture setting that was requested. Not a
    /// sleep or driver problem, and retrying does not help.
    UnsupportedSetting,
    /// macOS: the person has not granted Screen Recording to the app. Retrying
    /// does not help until they do.
    #[serde(rename = "screen_permission_denied")]
    PermissionDenied,
}

impl CaptureIssue {
    pub const ALL: [Self; 11] = [
        Self::None,
        Self::WgcUnsupported,
        Self::NoMonitor,
        Self::StartFailed,
        Self::NoFirstFrame,
        Self::CaptureClosed,
        Self::CaptureStalled,
        Self::ResumedFromSleep,
        Self::DisplayChanged,
        Self::UnsupportedSetting,
        Self::PermissionDenied,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::WgcUnsupported => "wgc_unsupported",
            Self::NoMonitor => "no_monitor",
            Self::StartFailed => "start_failed",
            Self::NoFirstFrame => "no_first_frame",
            Self::CaptureClosed => "capture_closed",
            Self::CaptureStalled => "capture_stalled",
            Self::ResumedFromSleep => "resumed_from_sleep",
            Self::DisplayChanged => "display_changed",
            Self::UnsupportedSetting => "unsupported_setting",
            Self::PermissionDenied => "screen_permission_denied",
        }
    }

    fn from_u8(v: u8) -> Self {
        Self::ALL.get(v as usize).copied().unwrap_or(Self::None)
    }
}

/// Live counters for one publishing session. Cheap enough to update per frame.
#[derive(Debug, Default)]
pub struct Metrics {
    pub frames_captured: AtomicU64,
    pub frames_published: AtomicU64,
    /// Frames dropped because the encoder or transport could not keep up.
    pub frames_dropped: AtomicU64,
    pub capture_errors: AtomicU64,
    pub encoder_errors: AtomicU64,
    pub reconnects: AtomicU32,
    pub width: AtomicU32,
    pub height: AtomicU32,
    /// Millifps (fps * 1000), so the counter stays integral and lock-free.
    pub fps_milli: AtomicU32,
    pub hardware_encoder: AtomicBool,
    pub encoder_resolved: AtomicBool,
    /// Times the capture was torn down and rebuilt after it was running.
    pub capture_restarts: AtomicU32,
    /// Milliseconds from the start command to the first published frame; 0 until then.
    pub first_frame_ms: AtomicU32,
    /// Monitors shown in the published picture: 1, or 2-3 side by side.
    pub monitor_count: AtomicU32,
    capture_issue: AtomicU8,
}

impl Metrics {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_resolution(&self, w: u32, h: u32) {
        self.width.store(w, Ordering::Relaxed);
        self.height.store(h, Ordering::Relaxed);
    }

    pub fn set_fps(&self, fps: f32) {
        self.fps_milli
            .store((fps * 1000.0) as u32, Ordering::Relaxed);
    }

    pub fn set_encoder(&self, kind: EncoderKind) {
        match kind {
            EncoderKind::Unknown => self.encoder_resolved.store(false, Ordering::Relaxed),
            other => {
                self.hardware_encoder
                    .store(other == EncoderKind::Hardware, Ordering::Relaxed);
                self.encoder_resolved.store(true, Ordering::Relaxed);
            }
        }
    }

    pub fn set_capture_issue(&self, issue: CaptureIssue) {
        let index = CaptureIssue::ALL
            .iter()
            .position(|i| *i == issue)
            .unwrap_or(0);
        self.capture_issue.store(index as u8, Ordering::Relaxed);
    }

    pub fn capture_issue(&self) -> CaptureIssue {
        CaptureIssue::from_u8(self.capture_issue.load(Ordering::Relaxed))
    }

    pub fn encoder(&self) -> EncoderKind {
        if !self.encoder_resolved.load(Ordering::Relaxed) {
            EncoderKind::Unknown
        } else if self.hardware_encoder.load(Ordering::Relaxed) {
            EncoderKind::Hardware
        } else {
            EncoderKind::Software
        }
    }

    /// Point-in-time snapshot, safe to send over IPC and to the backend.
    pub fn snapshot(&self) -> MetricsSnapshot {
        MetricsSnapshot {
            frames_captured: self.frames_captured.load(Ordering::Relaxed),
            frames_published: self.frames_published.load(Ordering::Relaxed),
            frames_dropped: self.frames_dropped.load(Ordering::Relaxed),
            capture_errors: self.capture_errors.load(Ordering::Relaxed),
            encoder_errors: self.encoder_errors.load(Ordering::Relaxed),
            reconnects: self.reconnects.load(Ordering::Relaxed),
            width: self.width.load(Ordering::Relaxed),
            height: self.height.load(Ordering::Relaxed),
            fps: self.fps_milli.load(Ordering::Relaxed) as f32 / 1000.0,
            encoder: self.encoder(),
            capture_restarts: self.capture_restarts.load(Ordering::Relaxed),
            first_frame_ms: self.first_frame_ms.load(Ordering::Relaxed),
            capture_issue: self.capture_issue(),
            monitor_count: self.monitor_count.load(Ordering::Relaxed),
        }
    }
}

/// Serialisable metrics. Contains no identifiers, no tokens and no screen content.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct MetricsSnapshot {
    pub frames_captured: u64,
    pub frames_published: u64,
    pub frames_dropped: u64,
    pub capture_errors: u64,
    pub encoder_errors: u64,
    pub reconnects: u32,
    pub width: u32,
    pub height: u32,
    pub fps: f32,
    pub encoder: EncoderKind,
    // Defaulted so an older agent or test fixture without these still parses.
    #[serde(default)]
    pub capture_restarts: u32,
    #[serde(default)]
    pub first_frame_ms: u32,
    #[serde(default)]
    pub capture_issue: CaptureIssue,
    /// Monitors side by side in the video (ticket 169); 0 before capture
    /// starts and from publishers that predate the field.
    #[serde(default)]
    pub monitor_count: u32,
}

/// Reduces a possibly-sensitive string to a non-reversible shape.
///
/// Used for anything that could be a token or signed URL. The output records that a
/// value was present and how long it was - never any of its bytes.
pub fn redact(value: &str) -> String {
    if value.is_empty() {
        return "<empty>".into();
    }
    format!("<redacted:{}chars>", value.len())
}

fn now_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// One structured log line.
#[derive(Serialize)]
struct LogLine<'a> {
    ts_ms: u128,
    level: &'a str,
    event: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    metrics: Option<&'a MetricsSnapshot>,
}

/// Emits one JSON log line to stderr.
///
/// stderr, not stdout: stdout is reserved for the IPC framing when the sidecar is
/// run with a pipe, so logs can never corrupt the protocol.
pub fn log(level: &str, event: &str, detail: Option<&str>, metrics: Option<&MetricsSnapshot>) {
    let line = LogLine {
        ts_ms: now_millis(),
        level,
        event,
        detail,
        metrics,
    };
    if let Ok(s) = serde_json::to_string(&line) {
        eprintln!("{s}");
    }
}

pub fn info(event: &str, detail: Option<&str>) {
    log("info", event, detail, None);
}

pub fn warn(event: &str, detail: Option<&str>) {
    log("warn", event, detail, None);
}

pub fn error(event: &str, detail: Option<&str>) {
    log("error", event, detail, None);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redact_never_reveals_the_value() {
        let token = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secret-part";
        let out = redact(token);
        assert!(
            !out.contains("eyJ"),
            "redact leaked the token prefix: {out}"
        );
        assert!(
            !out.contains("secret"),
            "redact leaked token content: {out}"
        );
        assert_eq!(out, format!("<redacted:{}chars>", token.len()));
    }

    #[test]
    fn redact_handles_empty() {
        assert_eq!(redact(""), "<empty>");
    }

    #[test]
    fn encoder_defaults_to_unknown_until_resolved() {
        let m = Metrics::new();
        assert_eq!(m.encoder(), EncoderKind::Unknown);
        m.set_encoder(EncoderKind::Software);
        assert_eq!(m.encoder(), EncoderKind::Software);
        m.set_encoder(EncoderKind::Hardware);
        assert_eq!(m.encoder(), EncoderKind::Hardware);
    }

    #[test]
    fn software_fallback_is_declared_not_hidden() {
        let m = Metrics::new();
        m.set_encoder(EncoderKind::Software);
        let snap = m.snapshot();
        let json = serde_json::to_string(&snap).unwrap();
        assert!(json.contains("\"encoder\":\"software\""), "got {json}");
    }

    #[test]
    fn snapshot_carries_no_identifiers_or_content() {
        let m = Metrics::new();
        m.set_resolution(1280, 720);
        m.set_fps(15.0);
        m.frames_captured.fetch_add(10, Ordering::Relaxed);
        let json = serde_json::to_string(&m.snapshot()).unwrap();
        for banned in ["token", "url", "room", "device", "user", "session"] {
            assert!(!json.contains(banned), "metrics leaked {banned}: {json}");
        }
    }

    #[test]
    fn capture_issue_is_reported_as_a_closed_slug() {
        let m = Metrics::new();
        assert_eq!(m.snapshot().capture_issue, CaptureIssue::None);
        for issue in CaptureIssue::ALL {
            m.set_capture_issue(issue);
            let json = serde_json::to_string(&m.snapshot()).unwrap();
            assert!(
                json.contains(&format!("\"capture_issue\":\"{}\"", issue.as_str())),
                "got {json}"
            );
        }
    }

    #[test]
    fn snapshots_from_older_publishers_still_parse() {
        let old = r#"{"frames_captured":1,"frames_published":1,"frames_dropped":0,"capture_errors":0,"encoder_errors":0,"reconnects":0,"width":1,"height":1,"fps":1.0,"encoder":"software"}"#;
        let snap: MetricsSnapshot = serde_json::from_str(old).unwrap();
        assert_eq!(snap.capture_restarts, 0);
        assert_eq!(snap.capture_issue, CaptureIssue::None);
        assert_eq!(snap.monitor_count, 0);
    }

    #[test]
    fn monitor_count_is_reported() {
        let m = Metrics::new();
        m.monitor_count.store(2, Ordering::Relaxed);
        let json = serde_json::to_string(&m.snapshot()).unwrap();
        assert!(json.contains("\"monitor_count\":2"), "got {json}");
    }

    #[test]
    fn fps_roundtrips_through_the_integer_counter() {
        let m = Metrics::new();
        m.set_fps(14.6);
        assert!((m.snapshot().fps - 14.6).abs() < 0.01);
    }
}
