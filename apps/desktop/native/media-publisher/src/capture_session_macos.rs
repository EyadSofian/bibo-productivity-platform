//! Screen capture via ScreenCaptureKit (macOS 12.3+).
//!
//! Same interface and guarantees as the Windows Graphics Capture module, so the
//! publisher loop is shared:
//!
//! - Runs in the **logged-in user's session**, as a child of the visible agent.
//!   There is no service mode and no hidden capture path (ADR 0002, invariant 6).
//! - macOS shows its own screen-recording indicator for every ScreenCaptureKit
//!   stream. The app cannot hide it, and nothing here tries to.
//! - Capture needs the Screen Recording permission the person granted to the
//!   app. Without it the session refuses to start; it never prompts by itself.
//! - The **cursor is captured**, because the operator must see what the person sees.
//! - The frame rate is capped **at the source** (`minimumFrameInterval`).
//! - **Nothing is ever written to disk.** Frames are handed to a sink and dropped.
//! - `stop()` takes effect immediately.

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use screencapturekit::cm::SCFrameStatus;
use screencapturekit::cv::CVPixelBufferLockFlags;
use screencapturekit::prelude::*;
use screencapturekit::stream::delegate_trait::SCStreamDelegateTrait;

use crate::capture_options::{CaptureOptions, OsSupport};
use crate::metrics::{CaptureIssue, Metrics};

/// Longest edge sent to the encoder. A 5K display at full size costs a lot of
/// CPU for no gain in a 720p live view; the publisher scales further anyway.
const MAX_LONG_EDGE: u32 = 1920;
/// Frames ScreenCaptureKit may hold while the sink is busy. Small, so a slow
/// encoder drops stale frames instead of building latency.
const QUEUE_DEPTH: u32 = 3;

/// What to capture and how fast.
#[derive(Debug, Clone, Copy)]
pub struct CaptureConfig {
    /// Display index; 0 is the main display.
    pub monitor: u32,
    /// Target frame rate, applied as the stream's minimum frame interval.
    pub fps: u32,
    /// Compatibility field; the OS recording indicator is always shown.
    pub indicator_shown: bool,
}

impl Default for CaptureConfig {
    fn default() -> Self {
        Self {
            monitor: 0,
            fps: 15,
            indicator_shown: false,
        }
    }
}

/// One captured frame, borrowed for the duration of the sink call.
pub struct CapturedFrame<'a> {
    pub width: u32,
    pub height: u32,
    /// Tightly packed BGRA8, row pitch == width * 4.
    pub bgra: &'a [u8],
}

pub type FrameSink = Box<dyn FnMut(&CapturedFrame<'_>) + Send + 'static>;

#[derive(Debug)]
pub enum CaptureError {
    NoSuchMonitor(u32),
    /// The person has not granted Screen Recording to the app. Retrying cannot
    /// help until they do.
    PermissionDenied,
    Unsupported(String),
    Start(String),
}

impl std::fmt::Display for CaptureError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoSuchMonitor(i) => write!(f, "display {i} not found"),
            Self::PermissionDenied => write!(f, "Screen Recording permission is not granted"),
            Self::Unsupported(e) => write!(f, "ScreenCaptureKit is unavailable: {e}"),
            Self::Start(e) => write!(f, "capture failed to start: {e}"),
        }
    }
}

impl std::error::Error for CaptureError {}

impl CaptureError {
    /// The typed reason reported to the operator.
    pub fn issue(&self) -> CaptureIssue {
        match self {
            Self::NoSuchMonitor(_) => CaptureIssue::NoMonitor,
            Self::PermissionDenied => CaptureIssue::PermissionDenied,
            Self::Unsupported(_) => CaptureIssue::WgcUnsupported,
            Self::Start(_) => CaptureIssue::StartFailed,
        }
    }
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGMainDisplayID() -> u32;
    fn CGGetActiveDisplayList(max: u32, displays: *mut u32, count: *mut u32) -> i32;
    fn CGDisplayPixelsWide(display: u32) -> usize;
    fn CGDisplayPixelsHigh(display: u32) -> usize;
}

/// Mutable state touched only from ScreenCaptureKit's output queue.
struct SinkState {
    sink: FrameSink,
    scratch: Vec<u8>,
}

struct Output {
    state: Mutex<SinkState>,
    stop: Arc<AtomicBool>,
    metrics: Arc<Metrics>,
}

impl SCStreamOutputTrait for Output {
    fn did_output_sample_buffer(&self, sample: CMSampleBuffer, kind: SCStreamOutputType) {
        if !matches!(kind, SCStreamOutputType::Screen) || self.stop.load(Ordering::Relaxed) {
            return;
        }
        // Idle and blank frames carry no new picture.
        if sample.frame_status() != Some(SCFrameStatus::Complete) {
            return;
        }
        let Some(pixels) = sample.pixel_buffer() else {
            return;
        };
        let Ok(guard) = pixels.lock(CVPixelBufferLockFlags::READ_ONLY) else {
            self.metrics.capture_errors.fetch_add(1, Ordering::Relaxed);
            return;
        };
        let (width, height, pitch) = (guard.width(), guard.height(), guard.bytes_per_row());
        let Some(bytes) = (unsafe { guard.as_slice() }) else {
            self.metrics.capture_errors.fetch_add(1, Ordering::Relaxed);
            return;
        };
        let row = width * 4;
        if width == 0 || height == 0 || pitch < row || bytes.len() < pitch * (height - 1) + row {
            self.metrics.capture_errors.fetch_add(1, Ordering::Relaxed);
            return;
        }
        // Never block the capture queue on a slow sink: skip the frame instead.
        let Ok(mut state) = self.state.try_lock() else {
            self.metrics.frames_dropped.fetch_add(1, Ordering::Relaxed);
            return;
        };
        let state = &mut *state;
        // Pixel buffers are row-padded; the encoder wants tight rows.
        let bgra: &[u8] = if pitch == row {
            &bytes[..row * height]
        } else {
            state.scratch.clear();
            state.scratch.reserve(row * height);
            for y in 0..height {
                let start = y * pitch;
                state.scratch.extend_from_slice(&bytes[start..start + row]);
            }
            &state.scratch
        };
        self.metrics.set_resolution(width as u32, height as u32);
        self.metrics.frames_captured.fetch_add(1, Ordering::Relaxed);
        let frame = CapturedFrame {
            width: width as u32,
            height: height as u32,
            bgra,
        };
        (state.sink)(&frame);
    }
}

/// Records an unexpected stop: display gone, permission revoked, system teardown.
struct StopWatch {
    finished: Arc<AtomicBool>,
    metrics: Arc<Metrics>,
}

impl SCStreamDelegateTrait for StopWatch {
    fn did_stop_with_error(&self, _error: SCError) {
        self.metrics.capture_errors.fetch_add(1, Ordering::Relaxed);
        self.finished.store(true, Ordering::Release);
    }
}

/// A running capture. Dropping it stops the capture.
pub struct CaptureSession {
    stream: Option<SCStream>,
    stop: Arc<AtomicBool>,
    finished: Arc<AtomicBool>,
    options: CaptureOptions,
}

impl CaptureSession {
    /// Starts capturing on ScreenCaptureKit's own queue and returns at once.
    pub fn start(
        cfg: CaptureConfig,
        metrics: Arc<Metrics>,
        sink: FrameSink,
    ) -> Result<Self, CaptureError> {
        // Checked without prompting: the permission request belongs to the
        // agent's visible setup screen, never to a background stream.
        if !unsafe { CGPreflightScreenCaptureAccess() } {
            return Err(CaptureError::PermissionDenied);
        }
        let content =
            SCShareableContent::get().map_err(|e| CaptureError::Unsupported(e.to_string()))?;
        let mut displays = content.displays();
        let main = unsafe { CGMainDisplayID() };
        // The main display first, so index 0 is always the one with the menu bar.
        displays.sort_by_key(|d| d.display_id() != main);
        let display = displays
            .into_iter()
            .nth(cfg.monitor as usize)
            .ok_or(CaptureError::NoSuchMonitor(cfg.monitor))?;

        let (width, height) = output_size(display.width(), display.height());
        // The OS always shows its recording indicator and the cursor is always
        // requested, so nothing here falls back.
        let options = CaptureOptions::choose(
            OsSupport {
                cursor: true,
                border: true,
                min_update_interval: true,
            },
            cfg.fps,
        );
        let configuration = SCStreamConfiguration::new()
            .with_width(width)
            .with_height(height)
            .with_pixel_format(PixelFormat::BGRA)
            .with_shows_cursor(true)
            .with_captures_audio(false)
            .with_queue_depth(QUEUE_DEPTH)
            .with_minimum_frame_interval(&CMTime::new(1, cfg.fps.max(1) as i32));
        let filter = SCContentFilter::create()
            .with_display(&display)
            .with_excluding_windows(&[])
            .build()
            .map_err(|e| CaptureError::Start(e.to_string()))?;

        let stop = Arc::new(AtomicBool::new(false));
        let finished = Arc::new(AtomicBool::new(false));
        let mut stream = SCStream::new_with_delegate(
            &filter,
            &configuration,
            StopWatch {
                finished: Arc::clone(&finished),
                metrics: Arc::clone(&metrics),
            },
        )
        .map_err(|e| CaptureError::Start(e.to_string()))?;
        stream
            .add_output_handler(
                Output {
                    state: Mutex::new(SinkState {
                        sink,
                        scratch: Vec::new(),
                    }),
                    stop: Arc::clone(&stop),
                    metrics,
                },
                SCStreamOutputType::Screen,
            )
            .map_err(|e| CaptureError::Start(e.to_string()))?;
        stream.start_capture().map_err(|e| {
            if unsafe { CGPreflightScreenCaptureAccess() } {
                CaptureError::Start(e.to_string())
            } else {
                CaptureError::PermissionDenied
            }
        })?;

        Ok(Self {
            stream: Some(stream),
            stop,
            finished,
            options,
        })
    }

    /// The settings this capture was started with.
    pub fn options(&self) -> CaptureOptions {
        self.options
    }

    /// True once the stream has stopped, by request or by the system.
    pub fn is_finished(&self) -> bool {
        self.stream.is_none() || self.finished.load(Ordering::Acquire)
    }

    /// Stops capture. Idempotent, and safe to call from any thread.
    ///
    /// The flag is set first so an in-flight frame callback returns without
    /// delivering, which is what emergency stop needs.
    pub fn stop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(stream) = self.stream.take() {
            let _ = stream.stop_capture();
        }
    }
}

impl Drop for CaptureSession {
    fn drop(&mut self) {
        self.stop();
    }
}

/// The capture size for a display of `width`x`height` points: never larger than
/// `MAX_LONG_EDGE`, and even on both axes as I420 requires.
fn output_size(width: u32, height: u32) -> (u32, u32) {
    let (width, height) = (width.max(2), height.max(2));
    let long = width.max(height);
    let (w, h) = if long > MAX_LONG_EDGE {
        let scale = f64::from(MAX_LONG_EDGE) / f64::from(long);
        (
            (f64::from(width) * scale).round() as u32,
            (f64::from(height) * scale).round() as u32,
        )
    } else {
        (width, height)
    };
    (w.max(2) & !1, h.max(2) & !1)
}

fn active_displays() -> Option<Vec<u32>> {
    let mut ids = [0u32; 16];
    let mut count = 0u32;
    let status = unsafe { CGGetActiveDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) };
    (status == 0).then(|| ids[..count as usize].to_vec())
}

/// Display count and the main display's size. A change means the stream may
/// point at a display that no longer exists, so the supervisor rebuilds.
pub fn display_signature() -> Option<(u32, u32, u32)> {
    let count = active_displays()?.len() as u32;
    let main = unsafe { CGMainDisplayID() };
    let (w, h) = unsafe { (CGDisplayPixelsWide(main), CGDisplayPixelsHigh(main)) };
    (count > 0).then_some((count, w as u32, h as u32))
}

pub fn monitor_count() -> u32 {
    active_displays().map_or(0, |d| d.len() as u32)
}

/// Counts frames in tests and the self-test.
pub type FrameCounter = Arc<AtomicU32>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn large_displays_are_scaled_to_an_even_size() {
        assert_eq!(output_size(1512, 982), (1512, 982));
        assert_eq!(output_size(1511, 981), (1510, 980));
        assert_eq!(output_size(2560, 1440), (1920, 1080));
        assert_eq!(output_size(5120, 2880), (1920, 1080));
        assert_eq!(output_size(1080, 1920), (1080, 1920));
        assert_eq!(output_size(1440, 2560), (1080, 1920));
    }

    #[test]
    fn the_os_indicator_is_never_reported_as_a_fallback() {
        let options = CaptureOptions::choose(
            OsSupport {
                cursor: true,
                border: true,
                min_update_interval: true,
            },
            15,
        );
        assert!(!options.fell_back());
        assert!(options.software_interval.is_none());
    }
}
