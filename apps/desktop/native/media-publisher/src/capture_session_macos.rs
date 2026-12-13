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
//! - With several displays attached, each display gets its own stream and the
//!   pictures are drawn side by side into one frame (`crate::composite`,
//!   ticket 169). ScreenCaptureKit filters cover one display each, so there is
//!   no single multi-display stream to use instead.

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use screencapturekit::cm::SCFrameStatus;
use screencapturekit::cv::CVPixelBufferLockFlags;
use screencapturekit::prelude::*;
use screencapturekit::stream::delegate_trait::SCStreamDelegateTrait;

use crate::capture_options::{CaptureOptions, OsSupport};
use crate::composite::{
    self, capture_order, CompositePump, DisplaySignature, Placement, SourceFrame,
};
use crate::metrics::{CaptureIssue, Metrics};

/// Longest edge sent to the encoder. A 5K display at full size costs a lot of
/// CPU for no gain in a 720p live view; the publisher scales further anyway.
const MAX_LONG_EDGE: u32 = composite::MAX_LONG_EDGE;
/// Frames ScreenCaptureKit may hold while the sink is busy. Small, so a slow
/// encoder drops stale frames instead of building latency.
const QUEUE_DEPTH: u32 = 3;

/// What to capture and how fast.
#[derive(Debug, Clone, Copy)]
pub struct CaptureConfig {
    /// Display index when `all_monitors` is off; 0 is the main display.
    pub monitor: u32,
    /// Every attached display (up to three) side by side in one picture.
    pub all_monitors: bool,
    /// Target frame rate, applied as the stream's minimum frame interval.
    pub fps: u32,
    /// Compatibility field; the OS recording indicator is always shown.
    pub indicator_shown: bool,
}

impl Default for CaptureConfig {
    fn default() -> Self {
        Self {
            monitor: 0,
            all_monitors: true,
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
    fn CGDisplayBounds(display: u32) -> CGRect;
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
    /// False for one display of a composite: the published size is the
    /// composite's, reported when it is emitted.
    report_resolution: bool,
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
        if self.report_resolution {
            self.metrics.set_resolution(width as u32, height as u32);
        }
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

/// One display's stream.
struct DisplayStream {
    stream: Option<SCStream>,
    stop: Arc<AtomicBool>,
    finished: Arc<AtomicBool>,
}

impl DisplayStream {
    fn start(
        display: &SCDisplay,
        (width, height): (u32, u32),
        fps: u32,
        metrics: Arc<Metrics>,
        sink: FrameSink,
        report_resolution: bool,
    ) -> Result<Self, CaptureError> {
        let configuration = SCStreamConfiguration::new()
            .with_width(width)
            .with_height(height)
            .with_pixel_format(PixelFormat::BGRA)
            .with_shows_cursor(true)
            .with_captures_audio(false)
            .with_queue_depth(QUEUE_DEPTH)
            .with_minimum_frame_interval(&CMTime::new(1, fps.max(1) as i32));
        let filter = SCContentFilter::create()
            .with_display(display)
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
                    report_resolution,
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
        })
    }

    fn is_finished(&self) -> bool {
        self.stream.is_none() || self.finished.load(Ordering::Acquire)
    }

    /// Sets the flag first so an in-flight frame callback returns without
    /// delivering.
    fn request_stop(&self) {
        self.stop.store(true, Ordering::Relaxed);
    }

    fn stop(&mut self) {
        self.request_stop();
        if let Some(stream) = self.stream.take() {
            let _ = stream.stop_capture();
        }
    }
}

/// A running capture: one display, or several composed side by side.
/// Dropping it stops the capture.
pub struct CaptureSession {
    streams: Vec<DisplayStream>,
    /// Present only when several displays are composed.
    pump: Option<CompositePump>,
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

        if cfg.all_monitors && displays.len() > 1 {
            return Self::start_composite(&displays, main, cfg.fps, metrics, sink, options);
        }

        // The main display first, so index 0 is always the one with the menu bar.
        displays.sort_by_key(|d| d.display_id() != main);
        let display = displays
            .into_iter()
            .nth(cfg.monitor as usize)
            .ok_or(CaptureError::NoSuchMonitor(cfg.monitor))?;
        let size = output_size(display.width(), display.height());
        let stream =
            DisplayStream::start(&display, size, cfg.fps, Arc::clone(&metrics), sink, true)?;
        metrics.monitor_count.store(1, Ordering::Relaxed);
        Ok(Self {
            streams: vec![stream],
            pump: None,
            options,
        })
    }

    /// One stream per display, each scaled by ScreenCaptureKit to its tile, so
    /// composing is a row copy per display.
    fn start_composite(
        displays: &[SCDisplay],
        main: u32,
        fps: u32,
        metrics: Arc<Metrics>,
        mut sink: FrameSink,
        options: CaptureOptions,
    ) -> Result<Self, CaptureError> {
        let placements: Vec<Placement> = displays
            .iter()
            .map(|d| {
                let frame = d.frame();
                Placement {
                    x: frame.min_x() as i32,
                    y: frame.min_y() as i32,
                    primary: d.display_id() == main,
                }
            })
            .collect();
        let chosen: Vec<&SCDisplay> = capture_order(&placements)
            .into_iter()
            .map(|i| &displays[i])
            .collect();
        // Points, not pixels: a Retina display and a standard one show their
        // content at the same size, as the person sees it.
        let layout = composite::plan(
            &chosen
                .iter()
                .map(|d| (d.width(), d.height()))
                .collect::<Vec<_>>(),
            MAX_LONG_EDGE,
        );
        let tiles = layout.tiles.clone();

        let canvas_metrics = Arc::clone(&metrics);
        let mut pump = CompositePump::start(
            layout,
            fps,
            Box::new(move |width, height, bgra| {
                canvas_metrics.set_resolution(width, height);
                sink(&CapturedFrame {
                    width,
                    height,
                    bgra,
                });
            }),
        )
        .map_err(|e| CaptureError::Start(e.to_string()))?;

        let mut streams = Vec::with_capacity(chosen.len());
        for (index, (display, tile)) in chosen.iter().zip(&tiles).enumerate() {
            let feeder = pump.feeder(index);
            let started = DisplayStream::start(
                display,
                (tile.width.max(2), tile.height.max(2)),
                fps,
                Arc::clone(&metrics),
                Box::new(move |frame| {
                    feeder.feed(&SourceFrame {
                        width: frame.width,
                        height: frame.height,
                        stride: frame.width as usize * 4,
                        bgra: frame.bgra,
                    });
                }),
                false,
            );
            match started {
                Ok(stream) => streams.push(stream),
                Err(error) => {
                    pump.request_stop();
                    for stream in &mut streams {
                        stream.stop();
                    }
                    pump.stop();
                    return Err(error);
                }
            }
        }
        metrics
            .monitor_count
            .store(streams.len() as u32, Ordering::Relaxed);
        Ok(Self {
            streams,
            pump: Some(pump),
            options,
        })
    }

    /// The settings this capture was started with.
    pub fn options(&self) -> CaptureOptions {
        self.options
    }

    /// Displays in the published picture.
    pub fn monitor_count(&self) -> u32 {
        self.streams.len() as u32
    }

    /// True once any stream has stopped, by request or by the system. One
    /// lost display means the layout is stale, so the whole capture is rebuilt.
    pub fn is_finished(&self) -> bool {
        self.streams.is_empty()
            || self.streams.iter().any(DisplayStream::is_finished)
            || self.pump.as_ref().is_some_and(CompositePump::is_finished)
    }

    /// Stops capture. Idempotent, and safe to call from any thread.
    ///
    /// Every flag is set before any stream is torn down, so no display
    /// delivers another frame while the others stop.
    pub fn stop(&mut self) {
        if let Some(pump) = &self.pump {
            pump.request_stop();
        }
        for stream in &self.streams {
            stream.request_stop();
        }
        for stream in &mut self.streams {
            stream.stop();
        }
        if let Some(mut pump) = self.pump.take() {
            pump.stop();
        }
        self.streams.clear();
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

/// Every active display's rectangle, in points. A change (a display added,
/// removed, resized or moved) means the streams may point at a display that no
/// longer exists or a layout that no longer fits, so the supervisor rebuilds.
pub fn display_signature() -> Option<DisplaySignature> {
    let ids = active_displays()?;
    let mut rects: DisplaySignature = ids
        .into_iter()
        .map(|id| {
            let r = unsafe { CGDisplayBounds(id) };
            (
                r.origin.x as i32,
                r.origin.y as i32,
                r.size.width as u32,
                r.size.height as u32,
            )
        })
        .collect();
    rects.sort_unstable();
    (!rects.is_empty()).then_some(rects)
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

    /// Manual: `cargo test -- --ignored two_streams` on a Mac that granted
    /// Screen Recording to the terminal. Composes the main display twice, so the
    /// real per-display streams, the pump and the stop path run on a machine
    /// with one monitor.
    #[test]
    #[ignore = "needs a display and the Screen Recording permission"]
    fn two_streams_compose_into_one_frame_and_stop_promptly() {
        use std::time::{Duration, Instant};

        assert!(
            unsafe { CGPreflightScreenCaptureAccess() },
            "grant Screen Recording first"
        );
        let content = SCShareableContent::get().expect("shareable content");
        let main = content.displays().into_iter().next().expect("a display");
        let displays = vec![main.clone(), main];
        let metrics = Arc::new(Metrics::new());
        let sizes = Arc::new(Mutex::new(Vec::<(u32, u32, usize)>::new()));
        let seen = Arc::clone(&sizes);
        let options = CaptureOptions::choose(
            OsSupport {
                cursor: true,
                border: true,
                min_update_interval: true,
            },
            15,
        );
        let mut session = CaptureSession::start_composite(
            &displays,
            unsafe { CGMainDisplayID() },
            15,
            Arc::clone(&metrics),
            Box::new(move |f| seen.lock().unwrap().push((f.width, f.height, f.bgra.len()))),
            options,
        )
        .expect("composite starts");
        assert_eq!(session.monitor_count(), 2);
        std::thread::sleep(Duration::from_secs(3));
        assert!(!session.is_finished());

        let t0 = Instant::now();
        session.stop();
        let stop_ms = t0.elapsed().as_millis();
        let frames = sizes.lock().unwrap().clone();
        let (w, h, len) = *frames.first().expect("no composite frame in 3 s");
        let one = output_size(displays[0].width(), displays[0].height());
        eprintln!(
            "composite {w}x{h}, {} frames in 3 s, display {}x{} points, stop {stop_ms} ms",
            frames.len(),
            displays[0].width(),
            displays[0].height()
        );
        assert_eq!((w % 2, h % 2), (0, 0));
        assert_eq!(len, (w * h * 4) as usize);
        assert!(
            w <= MAX_LONG_EDGE && w > h,
            "two displays side by side: {w}x{h} vs one {one:?}"
        );
        assert!(frames.len() <= 47, "over the 15 fps cap: {}", frames.len());
        assert_eq!(metrics.snapshot().monitor_count, 2);
        assert_eq!(
            (metrics.snapshot().width, metrics.snapshot().height),
            (w, h)
        );
        assert!(stop_ms < 500, "stop took {stop_ms} ms");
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
