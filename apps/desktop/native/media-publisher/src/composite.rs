//! All of a person's screens in one video frame (ticket 169).
//!
//! When more than one monitor is attached, each monitor is captured by its own
//! OS capture (one Windows Graphics Capture session or one ScreenCaptureKit
//! stream per monitor, so every monitor keeps its own OS indicator), and the
//! latest picture of each is drawn side by side into one BGRA canvas. That
//! canvas is published exactly like a single monitor: one video track, so the
//! SFU, the viewer and the recording path do not change.
//!
//! Layout rules:
//!
//! - Monitors are placed left to right in their desktop x order; on a tie the
//!   primary comes first. At most [`MAX_MONITORS`] are shown, and the primary is
//!   always one of them.
//! - One scale factor for all monitors, chosen so the canvas's long edge is at
//!   most the cap. Shorter monitors are top-aligned; the rest is black.
//! - Both canvas dimensions are even, as I420 requires.
//!
//! Frame rules:
//!
//! - A monitor that sends no new frame keeps its last picture on the canvas.
//! - The first canvas waits for every monitor for [`FIRST_FRAME_GRACE`]; after
//!   that, a monitor that never sent a frame is shown black.
//! - A canvas is emitted only when some monitor sent new content, and at most at
//!   the configured rate. A silent desktop therefore stays silent, as a single
//!   capture does, so the publisher's stall detection keeps working.
//!
//! Nothing here touches the OS: the pure functions are unit-tested on any host,
//! and [`CompositePump`] only needs threads.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// Longest edge of the published picture. A 1080p-class live view; larger
/// costs encoder CPU for no visible gain in the dashboard.
pub const MAX_LONG_EDGE: u32 = 1920;
/// Monitors shown side by side. More would make each one too small to read.
pub const MAX_MONITORS: usize = 3;
/// How long the first canvas waits for a monitor that has not sent a frame yet.
pub const FIRST_FRAME_GRACE: Duration = Duration::from_millis(1000);

/// Where a monitor sits on the desktop, for ordering only.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Placement {
    pub x: i32,
    pub y: i32,
    pub primary: bool,
}

/// Indices into `monitors`, in the order they are drawn left to right.
///
/// Desktop x order, primary first on a tie, then y. When there are more than
/// [`MAX_MONITORS`], the primary is kept and the rest are taken in x order.
pub fn capture_order(monitors: &[Placement]) -> Vec<usize> {
    let mut order: Vec<usize> = (0..monitors.len()).collect();
    let key = |i: &usize| {
        let m = monitors[*i];
        (m.x, !m.primary, m.y, *i)
    };
    order.sort_by_key(key);
    if order.len() > MAX_MONITORS {
        let primary = order.iter().copied().find(|i| monitors[*i].primary);
        let mut kept: Vec<usize> = primary.into_iter().collect();
        for i in order.iter().copied() {
            if kept.len() == MAX_MONITORS {
                break;
            }
            if Some(i) != primary {
                kept.push(i);
            }
        }
        kept.sort_by_key(key);
        order = kept;
    }
    order
}

/// One monitor's rectangle on the canvas.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Tile {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

/// The canvas size and where each monitor goes on it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Layout {
    pub width: u32,
    pub height: u32,
    pub tiles: Vec<Tile>,
}

/// Places monitors of the given sizes side by side, in the given order.
///
/// One scale for all monitors, so relative sizes are kept: a monitor half as
/// tall appears half as tall, top-aligned. The canvas's long edge is at most
/// `max_long_edge` (rounded down to even) and both its dimensions are even.
pub fn plan(sizes: &[(u32, u32)], max_long_edge: u32) -> Layout {
    let cap = (max_long_edge & !1).max(2);
    if sizes.is_empty() {
        return Layout {
            width: 2,
            height: 2,
            tiles: Vec::new(),
        };
    }
    let sizes: Vec<(u32, u32)> = sizes.iter().map(|&(w, h)| (w.max(1), h.max(1))).collect();
    let total_width: u64 = sizes.iter().map(|&(w, _)| u64::from(w)).sum();
    let tallest = u64::from(sizes.iter().map(|&(_, h)| h).max().unwrap_or(1));
    let long = total_width.max(tallest);
    // Integer floor of v * cap / long, so the sum of the tile widths can never
    // pass the cap (floating point would sometimes land one pixel short).
    let scaled = |v: u32| {
        if long > u64::from(cap) {
            ((u64::from(v) * u64::from(cap) / long) as u32).max(1)
        } else {
            v
        }
    };

    let mut tiles = Vec::with_capacity(sizes.len());
    let mut x = 0u32;
    for &(w, h) in &sizes {
        let tile = Tile {
            x,
            y: 0,
            width: scaled(w),
            height: scaled(h),
        };
        x += tile.width;
        tiles.push(tile);
    }
    let height = tiles.iter().map(|t| t.height).max().unwrap_or(1);
    Layout {
        width: even_up(x),
        height: even_up(height),
        tiles,
    }
}

const fn even_up(v: u32) -> u32 {
    let v = if v < 2 { 2 } else { v };
    v + (v & 1)
}

/// A source picture: BGRA8, `stride` bytes per row (at least `width * 4`).
#[derive(Clone, Copy)]
pub struct SourceFrame<'a> {
    pub width: u32,
    pub height: u32,
    pub stride: usize,
    pub bgra: &'a [u8],
}

impl SourceFrame<'_> {
    fn is_valid(&self) -> bool {
        let row = self.width as usize * 4;
        self.width > 0
            && self.height > 0
            && self.stride >= row
            && self.bgra.len() >= self.stride * (self.height as usize - 1) + row
    }
}

/// A finished canvas: tightly packed BGRA8.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Composite {
    pub width: u32,
    pub height: u32,
    pub bgra: Vec<u8>,
}

/// Composes one canvas from one frame per monitor, in drawing order.
///
/// `None` (or an invalid frame) is a monitor without a picture: its tile stays
/// black. The layout is planned from the frames' own sizes; a missing frame
/// takes no width.
pub fn compose(frames: &[Option<SourceFrame<'_>>], max_long_edge: u32) -> Composite {
    let present: Vec<SourceFrame<'_>> = frames
        .iter()
        .flatten()
        .copied()
        .filter(SourceFrame::is_valid)
        .collect();
    let layout = plan(
        &present
            .iter()
            .map(|f| (f.width, f.height))
            .collect::<Vec<_>>(),
        max_long_edge,
    );
    let mut canvas = vec![0u8; layout.width as usize * layout.height as usize * 4];
    for (tile, frame) in layout.tiles.iter().zip(&present) {
        let mut scaler = None;
        draw_tile(&mut canvas, layout.width, *tile, frame, &mut scaler);
    }
    Composite {
        width: layout.width,
        height: layout.height,
        bgra: canvas,
    }
}

/// Column lookup for one tile, kept between frames so steady state allocates
/// nothing.
#[derive(Debug)]
pub struct Scaler {
    src: (u32, u32),
    dst: (u32, u32),
    /// First source column sampled for each destination column.
    columns: Vec<u32>,
}

impl Scaler {
    fn new(src: (u32, u32), dst: (u32, u32)) -> Self {
        let columns = (0..dst.0).map(|x| span_start(x, src.0, dst.0)).collect();
        Self { src, dst, columns }
    }
}

/// The first source index of destination index `i` when `src` maps onto `dst`.
fn span_start(i: u32, src: u32, dst: u32) -> u32 {
    ((u64::from(i) * u64::from(src)) / u64::from(dst.max(1))).min(u64::from(src - 1)) as u32
}

/// Size of `src` scaled to fit inside `tile` with its aspect ratio kept.
fn fit(src: (u32, u32), tile: (u32, u32)) -> (u32, u32) {
    if src == tile {
        return tile;
    }
    let scale = (f64::from(tile.0) / f64::from(src.0)).min(f64::from(tile.1) / f64::from(src.1));
    let w = ((f64::from(src.0) * scale).round() as u32).clamp(1, tile.0);
    let h = ((f64::from(src.1) * scale).round() as u32).clamp(1, tile.1);
    (w, h)
}

/// Draws `src` into `tile` of `canvas` (tightly packed BGRA, `canvas_width`
/// pixels per row). The picture keeps its aspect ratio, top-left aligned; the
/// rest of the tile is black. Returns false, drawing nothing, for a frame whose
/// buffer does not match its geometry.
///
/// Same size: row copies. Otherwise each output pixel averages the 2x2 source
/// block at its position, which keeps text legible at the usual 1.5-4x
/// reductions for a quarter of the cost of a full area filter.
pub fn draw_tile(
    canvas: &mut [u8],
    canvas_width: u32,
    tile: Tile,
    src: &SourceFrame<'_>,
    scaler: &mut Option<Scaler>,
) -> bool {
    if !src.is_valid() || tile.width == 0 || tile.height == 0 {
        return false;
    }
    let pitch = canvas_width as usize * 4;
    let needed = (tile.y + tile.height) as usize * pitch;
    if tile.x + tile.width > canvas_width || canvas.len() < needed {
        return false;
    }
    let (dw, dh) = fit((src.width, src.height), (tile.width, tile.height));
    let x0 = tile.x as usize * 4;

    if (dw, dh) != (tile.width, tile.height) {
        // The picture does not cover the whole tile (its shape changed since
        // the layout was planned): clear the tile so no stale pixels remain.
        for y in 0..tile.height as usize {
            let row = (tile.y as usize + y) * pitch + x0;
            canvas[row..row + tile.width as usize * 4].fill(0);
        }
    }

    if (dw, dh) == (src.width, src.height) {
        let len = dw as usize * 4;
        for y in 0..dh as usize {
            let from = y * src.stride;
            let to = (tile.y as usize + y) * pitch + x0;
            canvas[to..to + len].copy_from_slice(&src.bgra[from..from + len]);
        }
        return true;
    }

    if scaler
        .as_ref()
        .is_none_or(|s| s.src != (src.width, src.height) || s.dst != (dw, dh))
    {
        *scaler = Some(Scaler::new((src.width, src.height), (dw, dh)));
    }
    let Some(scaler) = scaler.as_ref() else {
        return false;
    };
    let last_col = src.width - 1;
    let last_row = src.height - 1;
    for y in 0..dh {
        let sy0 = span_start(y, src.height, dh);
        let sy1 = (sy0 + 1).min(last_row);
        let r0 = &src.bgra[sy0 as usize * src.stride..];
        let r1 = &src.bgra[sy1 as usize * src.stride..];
        let to = (tile.y + y) as usize * pitch + x0;
        let out = &mut canvas[to..to + dw as usize * 4];
        let (pixels, _) = out.as_chunks_mut::<4>();
        for (px, &sx0) in pixels.iter_mut().zip(&scaler.columns) {
            let a = sx0 as usize * 4;
            let b = (sx0 + 1).min(last_col) as usize * 4;
            for c in 0..3 {
                let sum = u16::from(r0[a + c])
                    + u16::from(r0[b + c])
                    + u16::from(r1[a + c])
                    + u16::from(r1[b + c]);
                px[c] = ((sum + 2) >> 2) as u8;
            }
            px[3] = 255;
        }
    }
    true
}

/// The canvas plus what has reached it, guarded by [`CompositePump`].
pub struct Compositor {
    layout: Layout,
    canvas: Vec<u8>,
    scalers: Vec<Option<Scaler>>,
    seen: Vec<bool>,
    dirty: bool,
    started: Instant,
}

impl Compositor {
    pub fn new(layout: Layout, now: Instant) -> Self {
        let n = layout.tiles.len();
        Self {
            canvas: vec![0u8; layout.width as usize * layout.height as usize * 4],
            scalers: (0..n).map(|_| None).collect(),
            seen: vec![false; n],
            dirty: false,
            started: now,
            layout,
        }
    }

    pub fn layout(&self) -> &Layout {
        &self.layout
    }

    /// Draws monitor `index`'s latest frame into its tile.
    pub fn draw(&mut self, index: usize, src: &SourceFrame<'_>) -> bool {
        let Some(tile) = self.layout.tiles.get(index).copied() else {
            return false;
        };
        let drawn = draw_tile(
            &mut self.canvas,
            self.layout.width,
            tile,
            src,
            &mut self.scalers[index],
        );
        if drawn {
            self.seen[index] = true;
            self.dirty = true;
        }
        drawn
    }

    /// When the canvas may be emitted, given new content: at once if every
    /// monitor has sent a picture, otherwise once the grace period is over.
    /// `None` when there is nothing new to show.
    pub fn ready_at(&self) -> Option<Instant> {
        if !self.dirty {
            return None;
        }
        Some(if self.seen.iter().all(|s| *s) {
            self.started
        } else {
            self.started + FIRST_FRAME_GRACE
        })
    }

    /// The canvas, marking its content as sent.
    pub fn take(&mut self) -> (u32, u32, &[u8]) {
        self.dirty = false;
        (self.layout.width, self.layout.height, &self.canvas)
    }
}

/// Receives a finished canvas: width, height, tightly packed BGRA.
pub type CanvasSink = Box<dyn FnMut(u32, u32, &[u8]) + Send + 'static>;

struct Shared {
    state: Mutex<Compositor>,
    wake: Condvar,
    stop: AtomicBool,
}

/// Owns the canvas and the thread that emits it at the configured rate.
///
/// Each monitor's capture callback calls its [`Feeder`]; the pump thread hands
/// the canvas to the sink. The sink runs with the canvas locked, so the capture
/// callbacks wait for at most one publish (a few milliseconds).
pub struct CompositePump {
    shared: Arc<Shared>,
    thread: Option<JoinHandle<()>>,
}

/// Draws one monitor's frames into the shared canvas.
#[derive(Clone)]
pub struct Feeder {
    shared: Arc<Shared>,
    index: usize,
}

impl Feeder {
    pub fn feed(&self, src: &SourceFrame<'_>) {
        if self.shared.stop.load(Ordering::Relaxed) {
            return;
        }
        let drawn = match self.shared.state.lock() {
            Ok(mut state) => state.draw(self.index, src),
            Err(_) => false,
        };
        if drawn {
            self.shared.wake.notify_one();
        }
    }
}

impl CompositePump {
    /// Starts the emitting thread. `fps` caps how often a canvas is emitted.
    pub fn start(layout: Layout, fps: u32, mut sink: CanvasSink) -> std::io::Result<Self> {
        let shared = Arc::new(Shared {
            state: Mutex::new(Compositor::new(layout, Instant::now())),
            wake: Condvar::new(),
            stop: AtomicBool::new(false),
        });
        let interval = Duration::from_secs(1) / fps.max(1);
        let pump = Arc::clone(&shared);
        let thread = std::thread::Builder::new()
            .name("composite-pump".into())
            .spawn(move || {
                let mut last_emit: Option<Instant> = None;
                let Ok(mut state) = pump.state.lock() else {
                    return;
                };
                loop {
                    if pump.stop.load(Ordering::Acquire) {
                        return;
                    }
                    let now = Instant::now();
                    let wait = match state.ready_at() {
                        None => Duration::from_millis(100),
                        Some(ready) => {
                            let due = last_emit.map_or(ready, |t| (t + interval).max(ready));
                            if now >= due {
                                let (w, h, bgra) = state.take();
                                sink(w, h, bgra);
                                last_emit = Some(Instant::now());
                                continue;
                            }
                            due - now
                        }
                    };
                    state = match pump.wake.wait_timeout(state, wait) {
                        Ok((guard, _)) => guard,
                        Err(_) => return,
                    };
                }
            })?;
        Ok(Self {
            shared,
            thread: Some(thread),
        })
    }

    /// The drawing handle for monitor `index` (its position in the layout).
    pub fn feeder(&self, index: usize) -> Feeder {
        Feeder {
            shared: Arc::clone(&self.shared),
            index,
        }
    }

    /// Stops emitting at once; frames that arrive afterwards are ignored.
    pub fn request_stop(&self) {
        self.shared.stop.store(true, Ordering::Release);
        self.shared.wake.notify_all();
    }

    /// Stops and waits for the emitting thread (at most one publish).
    pub fn stop(&mut self) {
        self.request_stop();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }

    pub fn is_finished(&self) -> bool {
        self.thread.as_ref().is_none_or(JoinHandle::is_finished)
    }
}

impl Drop for CompositePump {
    fn drop(&mut self) {
        self.stop();
    }
}

/// Everything about the attached monitors that the capture depends on: each
/// monitor's desktop rectangle, sorted. Any change (a monitor added, removed,
/// resized or moved) means the capture is rebuilt.
pub type DisplaySignature = Vec<(i32, i32, u32, u32)>;

#[cfg(test)]
mod tests {
    use super::*;

    fn solid(w: u32, h: u32, bgra: [u8; 4]) -> Vec<u8> {
        bgra.repeat((w * h) as usize)
    }

    fn pixel(c: &Composite, x: u32, y: u32) -> [u8; 4] {
        let i = ((y * c.width + x) * 4) as usize;
        [c.bgra[i], c.bgra[i + 1], c.bgra[i + 2], c.bgra[i + 3]]
    }

    fn frame(w: u32, h: u32, bytes: &[u8]) -> SourceFrame<'_> {
        SourceFrame {
            width: w,
            height: h,
            stride: w as usize * 4,
            bgra: bytes,
        }
    }

    const RED: [u8; 4] = [0, 0, 255, 255];
    const BLUE: [u8; 4] = [255, 0, 0, 255];
    const GREEN: [u8; 4] = [0, 255, 0, 255];
    const BLACK: [u8; 4] = [0, 0, 0, 0];

    #[test]
    fn one_monitor_under_the_cap_is_unscaled() {
        let l = plan(&[(1512, 982)], MAX_LONG_EDGE);
        assert_eq!((l.width, l.height), (1512, 982));
        assert_eq!(
            l.tiles,
            vec![Tile {
                x: 0,
                y: 0,
                width: 1512,
                height: 982
            }]
        );
    }

    #[test]
    fn one_large_monitor_is_scaled_to_the_cap() {
        let l = plan(&[(3840, 2160)], MAX_LONG_EDGE);
        assert_eq!((l.width, l.height), (1920, 1080));
    }

    #[test]
    fn two_equal_monitors_sit_side_by_side() {
        let l = plan(&[(1920, 1080), (1920, 1080)], MAX_LONG_EDGE);
        assert_eq!((l.width, l.height), (1920, 540));
        assert_eq!(
            l.tiles,
            vec![
                Tile {
                    x: 0,
                    y: 0,
                    width: 960,
                    height: 540
                },
                Tile {
                    x: 960,
                    y: 0,
                    width: 960,
                    height: 540
                },
            ]
        );
    }

    #[test]
    fn three_monitors_fit_under_the_cap() {
        let l = plan(&[(1920, 1080); 3], MAX_LONG_EDGE);
        assert_eq!((l.width, l.height), (1920, 360));
        assert_eq!(
            l.tiles.iter().map(|t| (t.x, t.width)).collect::<Vec<_>>(),
            vec![(0, 640), (640, 640), (1280, 640)]
        );
    }

    #[test]
    fn mixed_resolutions_keep_relative_size_and_are_top_aligned() {
        // A 4K panel next to a 1080p one: one scale, so the 1080p tile is
        // half as tall, aligned to the top.
        let l = plan(&[(3840, 2160), (1920, 1080)], MAX_LONG_EDGE);
        assert_eq!(
            l.tiles,
            vec![
                Tile {
                    x: 0,
                    y: 0,
                    width: 1280,
                    height: 720
                },
                Tile {
                    x: 1280,
                    y: 0,
                    width: 640,
                    height: 360
                },
            ]
        );
        assert_eq!((l.width, l.height), (1920, 720));
    }

    #[test]
    fn a_portrait_monitor_sets_the_canvas_height() {
        let l = plan(&[(1920, 1080), (1080, 1920)], MAX_LONG_EDGE);
        // 3000 wide x 1920 tall: the width is the long edge.
        assert_eq!(l.width, 1920);
        assert_eq!(l.tiles[1].height, l.height);
        assert!(l.tiles[0].height < l.tiles[1].height);
        assert!(l.tiles.iter().map(|t| t.width).sum::<u32>() <= l.width);
    }

    #[test]
    fn canvas_dimensions_are_always_even_and_within_the_cap() {
        let cases: &[&[(u32, u32)]] = &[
            &[(1511, 981)],
            &[(1366, 768), (1280, 1024)],
            &[(1366, 768), (1366, 768), (1366, 768)],
            &[(2560, 1440), (1920, 1200), (1600, 900)],
            &[(1512, 982), (2560, 1440)],
            &[(1, 1)],
            &[(7, 3), (5, 9)],
            &[(5120, 2880), (800, 600)],
        ];
        for sizes in cases {
            for cap in [MAX_LONG_EDGE, 1281, 640] {
                let l = plan(sizes, cap);
                assert_eq!(l.width % 2, 0, "{sizes:?} cap={cap} -> {l:?}");
                assert_eq!(l.height % 2, 0, "{sizes:?} cap={cap} -> {l:?}");
                assert!(
                    l.width.max(l.height) <= (cap & !1).max(2),
                    "{sizes:?} cap={cap} -> {l:?}"
                );
                let right = l.tiles.iter().map(|t| t.x + t.width).max().unwrap();
                assert!(right <= l.width);
                // Tiles do not overlap and are laid out left to right.
                for pair in l.tiles.windows(2) {
                    assert_eq!(pair[0].x + pair[0].width, pair[1].x);
                }
            }
        }
    }

    #[test]
    fn monitors_are_ordered_by_x_with_the_primary_first_on_a_tie() {
        let m = [
            Placement {
                x: 1920,
                y: 0,
                primary: false,
            },
            Placement {
                x: -2560,
                y: 0,
                primary: false,
            },
            Placement {
                x: 0,
                y: 0,
                primary: true,
            },
        ];
        assert_eq!(capture_order(&m), vec![1, 2, 0]);

        // Two monitors stacked at the same x: the primary goes first.
        let stacked = [
            Placement {
                x: 0,
                y: -1080,
                primary: false,
            },
            Placement {
                x: 0,
                y: 0,
                primary: true,
            },
        ];
        assert_eq!(capture_order(&stacked), vec![1, 0]);
    }

    #[test]
    fn more_than_three_monitors_keep_the_primary() {
        let m = [
            Placement {
                x: 0,
                y: 0,
                primary: false,
            },
            Placement {
                x: 1000,
                y: 0,
                primary: false,
            },
            Placement {
                x: 2000,
                y: 0,
                primary: false,
            },
            Placement {
                x: 3000,
                y: 0,
                primary: true,
            },
        ];
        assert_eq!(capture_order(&m), vec![0, 1, 3]);
        assert_eq!(capture_order(&m[..3]), vec![0, 1, 2]);
    }

    #[test]
    fn compose_places_each_picture_in_its_tile() {
        let a = solid(4, 2, RED);
        let b = solid(4, 2, BLUE);
        let c = compose(
            &[Some(frame(4, 2, &a)), Some(frame(4, 2, &b))],
            MAX_LONG_EDGE,
        );
        assert_eq!((c.width, c.height), (8, 2));
        assert_eq!(pixel(&c, 0, 0), RED);
        assert_eq!(pixel(&c, 3, 1), RED);
        assert_eq!(pixel(&c, 4, 0), BLUE);
        assert_eq!(pixel(&c, 7, 1), BLUE);
    }

    #[test]
    fn a_shorter_monitor_is_letterboxed_in_black_below() {
        let a = solid(4, 4, RED);
        let b = solid(4, 2, GREEN);
        let c = compose(
            &[Some(frame(4, 4, &a)), Some(frame(4, 2, &b))],
            MAX_LONG_EDGE,
        );
        assert_eq!((c.width, c.height), (8, 4));
        assert_eq!(pixel(&c, 4, 0), GREEN);
        assert_eq!(pixel(&c, 7, 1), GREEN);
        assert_eq!(pixel(&c, 4, 2), BLACK);
        assert_eq!(pixel(&c, 7, 3), BLACK);
    }

    #[test]
    fn odd_sizes_are_padded_to_even_with_black() {
        let a = solid(3, 3, RED);
        let c = compose(&[Some(frame(3, 3, &a))], MAX_LONG_EDGE);
        assert_eq!((c.width, c.height), (4, 4));
        assert_eq!(pixel(&c, 2, 2), RED);
        assert_eq!(pixel(&c, 3, 0), BLACK);
        assert_eq!(pixel(&c, 0, 3), BLACK);
    }

    #[test]
    fn row_padding_in_the_source_is_skipped() {
        // Stride 24 bytes for a 4-pixel-wide frame: 8 bytes of padding per row.
        let mut bytes = Vec::new();
        for _ in 0..2 {
            bytes.extend(RED.repeat(4));
            bytes.extend([9u8; 8]);
        }
        let f = SourceFrame {
            width: 4,
            height: 2,
            stride: 24,
            bgra: &bytes,
        };
        let c = compose(&[Some(f)], MAX_LONG_EDGE);
        assert!(c.bgra.chunks(4).all(|p| p == RED));
    }

    #[test]
    fn downscaling_averages_neighbouring_pixels() {
        // Alternating black/white columns average to mid grey at half size.
        let (w, h) = (3840u32, 4u32);
        let mut bytes = Vec::with_capacity((w * h * 4) as usize);
        for _ in 0..h {
            for x in 0..w {
                let v = if x % 2 == 0 { 0 } else { 254 };
                bytes.extend([v, v, v, 255]);
            }
        }
        let c = compose(&[Some(frame(w, h, &bytes))], MAX_LONG_EDGE);
        assert_eq!((c.width, c.height), (1920, 2));
        assert_eq!(pixel(&c, 100, 1), [127, 127, 127, 255]);
    }

    #[test]
    fn a_missing_or_broken_frame_draws_nothing() {
        let a = solid(4, 2, RED);
        let short = vec![0u8; 3];
        let c = compose(
            &[Some(frame(4, 2, &a)), None, Some(frame(4, 2, &short))],
            MAX_LONG_EDGE,
        );
        assert_eq!((c.width, c.height), (4, 2));
        assert!(c.bgra.chunks(4).all(|p| p == RED));
    }

    #[test]
    fn a_frame_of_another_shape_is_fitted_into_its_tile() {
        let layout = plan(&[(8, 4)], MAX_LONG_EDGE);
        let mut comp = Compositor::new(layout, Instant::now());
        let full = solid(8, 4, RED);
        assert!(comp.draw(0, &frame(8, 4, &full)));
        // The monitor turned square: the picture is fitted, the rest cleared.
        let square = solid(4, 4, BLUE);
        assert!(comp.draw(0, &frame(4, 4, &square)));
        let (w, h, bgra) = comp.take();
        let c = Composite {
            width: w,
            height: h,
            bgra: bgra.to_vec(),
        };
        assert_eq!(pixel(&c, 0, 0), BLUE);
        assert_eq!(pixel(&c, 3, 3), BLUE);
        assert_eq!(pixel(&c, 4, 0), BLACK);
        assert_eq!(pixel(&c, 7, 3), BLACK);
    }

    #[test]
    fn the_first_canvas_waits_for_every_monitor_until_the_grace_ends() {
        let t0 = Instant::now();
        let mut comp = Compositor::new(plan(&[(4, 2), (4, 2)], MAX_LONG_EDGE), t0);
        assert_eq!(comp.ready_at(), None, "nothing to show yet");
        let a = solid(4, 2, RED);
        comp.draw(0, &frame(4, 2, &a));
        assert_eq!(comp.ready_at(), Some(t0 + FIRST_FRAME_GRACE));
        comp.draw(1, &frame(4, 2, &a));
        assert_eq!(comp.ready_at(), Some(t0));
        let _ = comp.take();
        assert_eq!(comp.ready_at(), None, "sent content is not sent again");
    }

    #[test]
    fn a_monitor_without_new_frames_keeps_its_last_picture() {
        let mut comp = Compositor::new(plan(&[(4, 2), (4, 2)], MAX_LONG_EDGE), Instant::now());
        let red = solid(4, 2, RED);
        let blue = solid(4, 2, BLUE);
        let green = solid(4, 2, GREEN);
        comp.draw(0, &frame(4, 2, &red));
        comp.draw(1, &frame(4, 2, &blue));
        let _ = comp.take();
        comp.draw(0, &frame(4, 2, &green));
        let (w, h, bgra) = comp.take();
        let c = Composite {
            width: w,
            height: h,
            bgra: bgra.to_vec(),
        };
        assert_eq!(pixel(&c, 0, 0), GREEN);
        assert_eq!(pixel(&c, 4, 0), BLUE);
    }

    #[test]
    fn the_pump_emits_at_most_at_the_frame_rate_and_stops_promptly() {
        let emitted = Arc::new(Mutex::new(Vec::<(u32, u32, [u8; 4], [u8; 4])>::new()));
        let seen = Arc::clone(&emitted);
        let mut pump = CompositePump::start(
            plan(&[(4, 2), (4, 2)], MAX_LONG_EDGE),
            10,
            Box::new(move |w, h, bgra| {
                let left = [bgra[0], bgra[1], bgra[2], bgra[3]];
                let r = 4 * 4;
                let right = [bgra[r], bgra[r + 1], bgra[r + 2], bgra[r + 3]];
                seen.lock().unwrap().push((w, h, left, right));
            }),
        )
        .unwrap();
        let left = pump.feeder(0);
        let right = pump.feeder(1);
        let red = solid(4, 2, RED);
        let blue = solid(4, 2, BLUE);

        // Only one monitor so far: nothing is emitted inside the grace.
        left.feed(&frame(4, 2, &red));
        std::thread::sleep(Duration::from_millis(200));
        assert!(emitted.lock().unwrap().is_empty());

        // The second monitor arrives: the canvas goes out with both.
        right.feed(&frame(4, 2, &blue));
        std::thread::sleep(Duration::from_millis(100));
        assert_eq!(emitted.lock().unwrap().as_slice(), &[(8, 2, RED, BLUE)]);

        // A burst of 20 frames at a 10 fps cap. Sleeps overrun on a busy CI
        // runner, so the bound follows the time the burst really took: never
        // more than one canvas per 100 ms (plus the first and a trailing one).
        let burst = Instant::now();
        for _ in 0..20 {
            left.feed(&frame(4, 2, &red));
            std::thread::sleep(Duration::from_millis(10));
        }
        std::thread::sleep(Duration::from_millis(150));
        let window_ms = burst.elapsed().as_millis() as usize;
        let count = emitted.lock().unwrap().len();
        let most = 2 + window_ms.div_ceil(100);
        assert!(count >= 2 && count <= most, "emitted {count} canvases in {window_ms} ms (max {most})");
        assert!(count < 1 + 20, "the cap must drop most of the 20 frames");

        let t0 = Instant::now();
        pump.stop();
        assert!(t0.elapsed() < Duration::from_millis(1000));
        assert!(pump.is_finished());
        left.feed(&frame(4, 2, &red));
        std::thread::sleep(Duration::from_millis(150));
        assert_eq!(emitted.lock().unwrap().len(), count, "emitted after stop");
    }

    /// Manual cost check: `cargo test --release -- --ignored draw_cost --nocapture`.
    #[test]
    #[ignore = "timing, run by hand in release"]
    fn draw_cost() {
        for (src, monitors) in [
            ((3840u32, 2160u32), 2usize),
            ((2560, 1440), 2),
            ((1920, 1080), 2),
            ((1920, 1080), 3),
        ] {
            let layout = plan(&vec![src; monitors], MAX_LONG_EDGE);
            let tile = layout.tiles[0];
            let bytes = vec![128u8; (src.0 * src.1 * 4) as usize];
            let mut comp = Compositor::new(layout.clone(), Instant::now());
            let f = frame(src.0, src.1, &bytes);
            let runs = 30;
            let t0 = Instant::now();
            for _ in 0..runs {
                comp.draw(0, &f);
            }
            let scaled = t0.elapsed() / runs;
            let small = vec![128u8; (tile.width * tile.height * 4) as usize];
            let g = frame(tile.width, tile.height, &small);
            let t1 = Instant::now();
            for _ in 0..runs {
                comp.draw(0, &g);
            }
            let copied = t1.elapsed() / runs;
            eprintln!(
                "{monitors}x {}x{} -> canvas {}x{}, tile {}x{}: scaled draw {:?}, same-size copy {:?}",
                src.0, src.1, layout.width, layout.height, tile.width, tile.height, scaled, copied
            );
        }
    }

    #[test]
    fn the_pump_shows_a_silent_monitor_black_after_the_grace() {
        let emitted = Arc::new(Mutex::new(Vec::<[u8; 4]>::new()));
        let seen = Arc::clone(&emitted);
        let mut pump = CompositePump::start(
            plan(&[(4, 2), (4, 2)], MAX_LONG_EDGE),
            15,
            Box::new(move |_, _, bgra| {
                let r = 4 * 4;
                seen.lock()
                    .unwrap()
                    .push([bgra[r], bgra[r + 1], bgra[r + 2], bgra[r + 3]]);
            }),
        )
        .unwrap();
        let red = solid(4, 2, RED);
        pump.feeder(0).feed(&frame(4, 2, &red));
        std::thread::sleep(FIRST_FRAME_GRACE + Duration::from_millis(300));
        assert_eq!(emitted.lock().unwrap().as_slice(), &[BLACK]);
        pump.stop();
    }
}
