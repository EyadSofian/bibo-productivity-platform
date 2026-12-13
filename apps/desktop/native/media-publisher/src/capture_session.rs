//! Screen capture via Windows Graphics Capture.
//!
//! Backend choice and the measurements behind it: `docs/adr/0003-windows-media-publisher.md`.
//!
//! Properties this module guarantees:
//!
//! - Runs in the **interactive user session**. There is no service mode and no hidden
//!   capture path (ADR 0002, invariant 6).
//! - The **cursor is captured**, because the operator must see what the person sees.
//! - The frame rate is capped **at the source**, so frames we would discard are never
//!   produced - this is where WGC's CPU advantage over DXGI comes from.
//! - **Nothing is ever written to disk.** Frames are handed to a sink and dropped.
//! - `stop()` takes effect immediately, which is what session end, policy stop and
//!   emergency stop all require.
//! - With several monitors attached, each monitor gets its own WGC session (so
//!   each keeps its own OS capture border) and the pictures are drawn side by
//!   side into one frame (`crate::composite`, ticket 169).

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::Arc;
use std::time::Instant;

use windows_capture::capture::{CaptureControl, Context, GraphicsCaptureApiHandler};
use windows_capture::frame::Frame;
use windows_capture::graphics_capture_api::{GraphicsCaptureApi, InternalCaptureControl};
use windows_capture::monitor::Monitor;
use windows_capture::settings::{
    ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
    MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
};

use crate::capture_options::{CaptureOptions, FrameGate, OsSupport};
use crate::composite::{
    self, capture_order, CompositePump, DisplaySignature, Placement, SourceFrame,
};
use crate::metrics::{CaptureIssue, Metrics};

/// What to capture and how fast.
#[derive(Debug, Clone, Copy)]
pub struct CaptureConfig {
    /// Monitor index when `all_monitors` is off; 0 is primary.
    pub monitor: u32,
    /// Every attached monitor (up to three) side by side in one picture.
    pub all_monitors: bool,
    /// Target frame rate, applied as a source-side minimum update interval.
    pub fps: u32,
    /// Compatibility field; the OS capture border is always enabled.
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
///
/// Borrowed rather than owned so the common path copies nothing: a sink that only
/// needs to hand the bytes to an encoder never allocates.
pub struct CapturedFrame<'a> {
    pub width: u32,
    pub height: u32,
    /// Tightly packed BGRA8, row pitch == width * 4.
    pub bgra: &'a [u8],
}

/// Receives frames. Called on the capture thread, so it must not block for long:
/// WGC delivers the next frame on the same thread.
pub type FrameSink = Box<dyn FnMut(&CapturedFrame<'_>) + Send + 'static>;

#[derive(Debug)]
pub enum CaptureError {
    NoSuchMonitor(u32),
    Unsupported(String),
    /// The OS lacks an optional capture setting that was requested. Distinct
    /// from `Unsupported`, which means the graphics stack is not ready (often
    /// right after sleep) and is worth retrying.
    UnsupportedSetting(String),
    Start(String),
}

impl std::fmt::Display for CaptureError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoSuchMonitor(i) => write!(f, "monitor {i} not found"),
            Self::Unsupported(e) => write!(f, "Windows Graphics Capture is unavailable: {e}"),
            Self::UnsupportedSetting(e) => {
                write!(f, "this Windows build does not support capture setting {e}")
            }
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
            Self::Unsupported(_) => CaptureIssue::WgcUnsupported,
            Self::UnsupportedSetting(_) => CaptureIssue::UnsupportedSetting,
            Self::Start(_) => CaptureIssue::StartFailed,
        }
    }
}

struct Flags {
    sink: FrameSink,
    metrics: Arc<Metrics>,
    stop: Arc<AtomicBool>,
    /// Reused between frames so the un-padded copy allocates once, not per frame.
    scratch: Vec<u8>,
    /// Frame-rate cap for builds that cannot cap at the source.
    gate: Option<FrameGate>,
    /// False for one monitor of a composite: the published size is the
    /// composite's, reported when it is emitted.
    report_resolution: bool,
}

struct Handler {
    flags: Flags,
}

impl GraphicsCaptureApiHandler for Handler {
    type Flags = Flags;
    type Error = Box<dyn std::error::Error + Send + Sync>;

    fn new(ctx: Context<Self::Flags>) -> Result<Self, Self::Error> {
        Ok(Self { flags: ctx.flags })
    }

    fn on_frame_arrived(
        &mut self,
        frame: &mut Frame,
        capture_control: InternalCaptureControl,
    ) -> Result<(), Self::Error> {
        // Checked first so a stop request is honoured even under a frame backlog.
        if self.flags.stop.load(Ordering::Relaxed) {
            capture_control.stop();
            return Ok(());
        }

        // Dropped before the GPU-to-CPU copy, so a capped frame costs nothing.
        if let Some(gate) = self.flags.gate.as_mut() {
            if !gate.admit(Instant::now()) {
                return Ok(());
            }
        }

        let (w, h) = (frame.width(), frame.height());
        let buffer = match frame.buffer() {
            Ok(b) => b,
            Err(_) => {
                self.flags
                    .metrics
                    .capture_errors
                    .fetch_add(1, Ordering::Relaxed);
                return Ok(());
            }
        };

        // GPU textures are row-padded; encoders want tight rows. as_nopadding_buffer
        // reuses our scratch buffer when a copy is needed and borrows when it is not.
        let scratch = std::mem::take(&mut self.flags.scratch);
        let mut scratch = scratch;
        let bgra = buffer.as_nopadding_buffer(&mut scratch);

        if self.flags.report_resolution {
            self.flags.metrics.set_resolution(w, h);
        }
        self.flags
            .metrics
            .frames_captured
            .fetch_add(1, Ordering::Relaxed);
        (self.flags.sink)(&CapturedFrame {
            width: w,
            height: h,
            bgra,
        });

        self.flags.scratch = scratch;
        Ok(())
    }

    fn on_closed(&mut self) -> Result<(), Self::Error> {
        // The capture item went away (monitor unplugged, session switch). The
        // supervisor decides whether to restart; we only record it.
        self.flags
            .metrics
            .capture_errors
            .fetch_add(1, Ordering::Relaxed);
        Ok(())
    }
}

/// One monitor's WGC session.
struct MonitorCapture {
    control: Option<CaptureControl<Handler, Box<dyn std::error::Error + Send + Sync>>>,
    stop: Arc<AtomicBool>,
}

impl MonitorCapture {
    fn start(
        monitor: Monitor,
        options: CaptureOptions,
        metrics: Arc<Metrics>,
        sink: FrameSink,
        report_resolution: bool,
    ) -> Result<Self, CaptureError> {
        let stop = Arc::new(AtomicBool::new(false));
        let settings = Settings::new(
            monitor,
            // The operator sees what the person sees. Builds without the setting
            // capture the cursor by default.
            if options.cursor {
                CursorCaptureSettings::WithCursor
            } else {
                CursorCaptureSettings::Default
            },
            // Never turned off. Builds without `IsBorderRequired` always draw it.
            if options.border {
                DrawBorderSettings::WithBorder
            } else {
                DrawBorderSettings::Default
            },
            SecondaryWindowSettings::Default,
            match options.source_interval {
                Some(interval) => MinimumUpdateIntervalSettings::Custom(interval),
                None => MinimumUpdateIntervalSettings::Default,
            },
            DirtyRegionSettings::Default,
            ColorFormat::Bgra8,
            Flags {
                sink,
                metrics,
                stop: Arc::clone(&stop),
                scratch: Vec::new(),
                gate: options.software_interval.map(FrameGate::new),
                report_resolution,
            },
        );

        let control = Handler::start_free_threaded(settings).map_err(|e| {
            let detail = format!("{e:?}");
            match unsupported_setting(&detail) {
                Some(name) => CaptureError::UnsupportedSetting(name.into()),
                None => CaptureError::Start(detail),
            }
        })?;

        Ok(Self {
            control: Some(control),
            stop,
        })
    }

    fn is_finished(&self) -> bool {
        self.control
            .as_ref()
            .is_none_or(CaptureControl::is_finished)
    }

    /// Sets the flag so an in-flight frame callback returns without delivering.
    fn request_stop(&self) {
        self.stop.store(true, Ordering::Relaxed);
    }

    fn stop(&mut self) {
        self.request_stop();
        if let Some(control) = self.control.take() {
            let _ = control.stop();
        }
    }
}

/// A running capture: one monitor, or several composed side by side.
/// Dropping it stops the capture.
pub struct CaptureSession {
    monitors: Vec<MonitorCapture>,
    /// Present only when several monitors are composed.
    pump: Option<CompositePump>,
    options: CaptureOptions,
}

impl CaptureSession {
    /// Starts capturing on background threads.
    ///
    /// Returns once capture has been handed to its own threads, so the caller
    /// keeps control and can stop at any time.
    pub fn start(
        cfg: CaptureConfig,
        metrics: Arc<Metrics>,
        sink: FrameSink,
    ) -> Result<Self, CaptureError> {
        // `IsSupported` is the authoritative OS check.  A display can be present
        // while its graphics stack is still recovering from sleep, in which case
        // attempting to create a frame pool only produces an opaque Direct3D error.
        match GraphicsCaptureApi::is_supported() {
            Ok(true) => {}
            Ok(false) => {
                return Err(CaptureError::Unsupported(
                    "IsSupported returned false".into(),
                ))
            }
            Err(error) => return Err(CaptureError::Unsupported(error.to_string())),
        }
        let options = CaptureOptions::choose(os_support()?, cfg.fps);

        if cfg.all_monitors {
            let monitors = Monitor::enumerate().map_err(|e| CaptureError::Start(e.to_string()))?;
            if monitors.len() > 1 {
                return Self::start_composite(&monitors, cfg.fps, options, metrics, sink);
            }
        }

        let monitor = if cfg.monitor == 0 {
            Monitor::primary().map_err(|_| CaptureError::NoSuchMonitor(0))?
        } else {
            // from_index is 1-based in windows-capture; our config is 0-based.
            Monitor::from_index(cfg.monitor as usize + 1)
                .map_err(|_| CaptureError::NoSuchMonitor(cfg.monitor))?
        };
        let capture = MonitorCapture::start(monitor, options, Arc::clone(&metrics), sink, true)?;
        metrics.monitor_count.store(1, Ordering::Relaxed);
        Ok(Self {
            monitors: vec![capture],
            pump: None,
            options,
        })
    }

    /// One WGC session per monitor; each frame is scaled into its tile.
    fn start_composite(
        monitors: &[Monitor],
        fps: u32,
        options: CaptureOptions,
        metrics: Arc<Metrics>,
        mut sink: FrameSink,
    ) -> Result<Self, CaptureError> {
        let mut placements = Vec::with_capacity(monitors.len());
        let mut sizes = Vec::with_capacity(monitors.len());
        for monitor in monitors {
            // A monitor that cannot be described means the display stack is
            // mid-change; the supervisor retries.
            let (placement, _) = describe(monitor)
                .ok_or_else(|| CaptureError::Start("monitor info unavailable".into()))?;
            // The mode size is in physical pixels, which is what WGC delivers,
            // whatever DPI awareness this process has at this moment.
            let size = monitor
                .width()
                .and_then(|w| monitor.height().map(|h| (w, h)))
                .map_err(|e| CaptureError::Start(e.to_string()))?;
            placements.push(placement);
            sizes.push(size);
        }
        let order = capture_order(&placements);
        let layout = composite::plan(
            &order.iter().map(|&i| sizes[i]).collect::<Vec<_>>(),
            composite::MAX_LONG_EDGE,
        );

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

        let mut captures = Vec::with_capacity(order.len());
        for (index, &monitor_index) in order.iter().enumerate() {
            let feeder = pump.feeder(index);
            let started = MonitorCapture::start(
                monitors[monitor_index],
                options,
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
                Ok(capture) => captures.push(capture),
                Err(error) => {
                    pump.request_stop();
                    for capture in &mut captures {
                        capture.stop();
                    }
                    pump.stop();
                    return Err(error);
                }
            }
        }
        metrics
            .monitor_count
            .store(captures.len() as u32, Ordering::Relaxed);
        Ok(Self {
            monitors: captures,
            pump: Some(pump),
            options,
        })
    }

    /// The settings this capture was started with, after OS fallbacks.
    pub fn options(&self) -> CaptureOptions {
        self.options
    }

    /// Monitors in the published picture.
    pub fn monitor_count(&self) -> u32 {
        self.monitors.len() as u32
    }

    /// True once any capture thread has finished. One lost monitor means the
    /// layout is stale, so the whole capture is rebuilt.
    pub fn is_finished(&self) -> bool {
        self.monitors.is_empty()
            || self.monitors.iter().any(MonitorCapture::is_finished)
            || self.pump.as_ref().is_some_and(CompositePump::is_finished)
    }

    /// Stops capture. Idempotent, and safe to call from any thread.
    ///
    /// Every flag is set first so no in-flight frame callback delivers, which is
    /// what emergency stop needs; then each session is torn down.
    pub fn stop(&mut self) {
        if let Some(pump) = &self.pump {
            pump.request_stop();
        }
        for capture in &self.monitors {
            capture.request_stop();
        }
        for capture in &mut self.monitors {
            capture.stop();
        }
        if let Some(mut pump) = self.pump.take() {
            pump.stop();
        }
        self.monitors.clear();
    }
}

impl Drop for CaptureSession {
    fn drop(&mut self) {
        self.stop();
    }
}

/// A monitor's desktop position and whether it is the primary, plus its
/// rectangle for the display signature. `None` if Windows cannot describe it.
fn describe(monitor: &Monitor) -> Option<(Placement, (i32, i32, u32, u32))> {
    use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, HMONITOR, MONITORINFO};

    /// `MONITORINFOF_PRIMARY`, fixed at 1 in `winuser.h` (see input_injector).
    const MONITORINFOF_PRIMARY: u32 = 1;

    let mut info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    if !unsafe { GetMonitorInfoW(HMONITOR(monitor.as_raw_hmonitor()), &mut info) }.as_bool() {
        return None;
    }
    let r = info.rcMonitor;
    Some((
        Placement {
            x: r.left,
            y: r.top,
            primary: info.dwFlags & MONITORINFOF_PRIMARY != 0,
        },
        (r.left, r.top, monitor.width().ok()?, monitor.height().ok()?),
    ))
}

/// What the capture was built against: every monitor's position and mode size.
/// A change (a monitor added, removed, resized or moved) means a capture item
/// may point at a display that no longer exists or a layout that no longer
/// fits, so the supervisor rebuilds rather than waiting for frames that will
/// never come. `None` when the display stack cannot be queried (mid-reset).
pub fn display_signature() -> Option<DisplaySignature> {
    let mut rects = Monitor::enumerate()
        .ok()?
        .iter()
        .map(|m| describe(m).map(|(_, rect)| rect))
        .collect::<Option<DisplaySignature>>()?;
    rects.sort_unstable();
    (!rects.is_empty()).then_some(rects)
}

/// Asks Windows which optional capture settings this build has.
fn os_support() -> Result<OsSupport, CaptureError> {
    let check = |r: Result<bool, windows_capture::graphics_capture_api::Error>| {
        r.map_err(|e| CaptureError::Unsupported(e.to_string()))
    };
    Ok(OsSupport {
        cursor: check(GraphicsCaptureApi::is_cursor_settings_supported())?,
        border: check(GraphicsCaptureApi::is_border_settings_supported())?,
        min_update_interval: check(GraphicsCaptureApi::is_minimum_update_interval_supported())?,
    })
}

/// Names the setting when a start failure is `windows-capture` refusing an
/// option this build lacks. Matched on the debug text because the variant sits
/// behind two generic error wrappers.
fn unsupported_setting(detail: &str) -> Option<&'static str> {
    [
        ("CursorConfigUnsupported", "cursor"),
        ("BorderConfigUnsupported", "border"),
        ("SecondaryWindowsUnsupported", "secondary_windows"),
        (
            "MinimumUpdateIntervalUnsupported",
            "minimum_update_interval",
        ),
        ("DirtyRegionUnsupported", "dirty_region"),
    ]
    .into_iter()
    .find(|(variant, _)| detail.contains(variant))
    .map(|(_, name)| name)
}

/// Number of monitors currently attached, for multi-monitor planning.
pub fn monitor_count() -> u32 {
    Monitor::enumerate().map(|m| m.len() as u32).unwrap_or(0)
}

/// Shared frame counter used by tests and by the supervisor's health check.
pub type FrameCounter = Arc<AtomicU32>;

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn a_refused_setting_is_told_apart_from_a_start_failure() {
        assert_eq!(
            unsupported_setting("GraphicsCaptureApiError(BorderConfigUnsupported)"),
            Some("border")
        );
        assert_eq!(
            unsupported_setting("GraphicsCaptureApiError(MinimumUpdateIntervalUnsupported)"),
            Some("minimum_update_interval")
        );
        assert_eq!(
            unsupported_setting("GraphicsCaptureApiError(WindowsError(0x887A0005))"),
            None
        );
        assert_eq!(
            CaptureError::UnsupportedSetting("border".into()).issue(),
            CaptureIssue::UnsupportedSetting
        );
    }

    #[test]
    fn default_config_is_the_shipping_profile() {
        let c = CaptureConfig::default();
        assert_eq!((c.monitor, c.fps), (0, 15));
    }

    #[test]
    fn monitor_count_is_at_least_one_on_a_real_desktop() {
        // The build machine always has a display; a zero here means enumeration
        // broke rather than that the machine is headless.
        assert!(monitor_count() >= 1, "expected at least one monitor");
    }

    /// Capture must actually produce frames with the cursor setting we ship.
    #[test]
    fn capture_delivers_frames_and_stops_promptly() {
        use std::sync::atomic::AtomicU32;

        let metrics = Arc::new(Metrics::new());
        let count: FrameCounter = Arc::new(AtomicU32::new(0));
        let seen = Arc::clone(&count);
        let dims = Arc::new(std::sync::Mutex::new((0u32, 0u32)));
        let dims_sink = Arc::clone(&dims);

        let mut session = CaptureSession::start(
            CaptureConfig {
                monitor: 0,
                all_monitors: false,
                fps: 15,
                indicator_shown: false,
            },
            Arc::clone(&metrics),
            Box::new(move |f| {
                seen.fetch_add(1, Ordering::Relaxed);
                if let Ok(mut d) = dims_sink.lock() {
                    *d = (f.width, f.height);
                }
                // A frame must be a full BGRA image, not a partial row.
                assert_eq!(f.bgra.len(), (f.width * f.height * 4) as usize);
            }),
        )
        .expect("capture should start on a machine with a display");

        // Give WGC time to deliver a few frames at 15fps.
        std::thread::sleep(Duration::from_millis(1500));

        let before = count.load(Ordering::Relaxed);
        assert!(before > 0, "no frames captured in 1.5s");

        let t0 = std::time::Instant::now();
        session.stop();
        let stop_ms = t0.elapsed().as_millis();

        // Emergency stop has a 500ms budget (V07); capture teardown must fit inside it.
        assert!(
            stop_ms < 500,
            "stop took {stop_ms}ms, over the 500ms budget"
        );

        std::thread::sleep(Duration::from_millis(300));
        let after = count.load(Ordering::Relaxed);
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(
            after,
            count.load(Ordering::Relaxed),
            "frames still arriving after stop()"
        );

        assert!(metrics.snapshot().frames_captured > 0);
    }
}
