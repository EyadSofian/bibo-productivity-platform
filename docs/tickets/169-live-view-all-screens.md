# 169 — Live view shows all of an employee's screens together

Status: **Implemented** (not deployed, not committed, no version bump). macOS verified on a
one-display Mac; Windows type-checked, not run. The dashboard badge also needs a one-line
backend change (below), which is not part of this ticket's diff.
Code in `apps/desktop/native/media-publisher` and `apps/web-admin`.

## Why
The owner: "when I open live, it can show both screens together". Live view captured only
the primary monitor (Windows) or the main display (macOS). Someone working with a second
screen had half their work out of view.

## Approach: one composed picture, one track
Every attached monitor (up to three) is captured by its own OS capture, and the latest
picture of each is drawn side by side into one BGRA frame. That frame is published exactly
like a single monitor today: one LiveKit video track (`screen`, `screen_share` source). The
SFU, tokens, the viewer's subscribe path and the agent are unchanged.

Separate tracks per monitor (the old README row "Multi-monitor as separate tracks") were not
used: they would need viewer, token and layout changes, and N encoders on the agent's CPU.

### `src/composite.rs` (new, platform-neutral, unit-tested)
- `capture_order(placements)`: left to right by desktop x; on a tie the primary first, then
  y. More than `MAX_MONITORS` (3): the primary is kept, the rest taken in x order.
- `plan(sizes, max_long_edge)`: one scale for all monitors (integer floor of
  `v * cap / long`), so relative sizes are kept and the canvas's long edge is ≤ 1920
  (`MAX_LONG_EDGE`, the existing macOS cap). Shorter monitors are top-aligned; the rest is
  black. Canvas width and height are rounded up to even (padding is black), which never
  passes the cap because the cap is even and the tiles were floored.
- `compose(frames, cap)`: the pure function from `(width, height, stride, bgra)` inputs to
  one frame. `draw_tile` copies rows when the picture is already tile-sized, otherwise it
  averages the 2x2 source block under each output pixel (cached column table per tile).
  A picture whose shape no longer matches its tile is fitted inside it (aspect kept) and
  the rest of the tile is cleared.
- `Compositor` + `CompositePump`: each monitor's capture callback draws into its tile under
  a mutex (`Feeder::feed`); a pump thread emits the canvas to the publisher sink.
  - A monitor with no new frame keeps its last picture.
  - The first canvas waits `FIRST_FRAME_GRACE` (1 s) for every monitor; after that a monitor
    that never sent a frame is shown black.
  - A canvas goes out only when some monitor sent new content, at most at the configured
    fps (15). A silent desktop stays silent, as a single WGC capture does, so the
    publisher's stall probe (`publisher_main.rs`) still works. Re-sending an unchanged
    canvas at a fixed 15 fps would hide a dead capture and cost a conversion per tick.
  - `request_stop()` stops emitting at once; `stop()` joins the thread (at most one
    publish).
- `DisplaySignature`: every monitor's rectangle, sorted.

### macOS (`capture_session_macos.rs`)
- `SCContentFilter` covers one display (`with_display`; `screencapturekit` 12.0.1 has no
  multi-display filter), so there is one `SCStream` per display.
- Each stream is configured to its tile size in points, so ScreenCaptureKit scales on the
  GPU and composing is a row copy (measured below). Points, not pixels: a Retina display
  and a standard one show content at the same size.
- Each stream keeps the cursor, the 15 fps source cap and the OS recording indicator.
  Permission check and `screen_permission_denied` are unchanged. Lock-screen gating stays in
  the agent (`media/macos_privacy.rs`), which stops the whole session as before.
- `display_signature()` now lists every active display's `CGDisplayBounds` instead of
  "count + main display size", so a display that is moved or resized also rebuilds.

### Windows (`capture_session.rs`)
- One WGC session per monitor, each built exactly like today's single session
  (`MonitorCapture`: same `Settings`, cursor/border/min-interval fallbacks, software
  `FrameGate`, free-threaded handler). Every monitor keeps its own yellow capture border.
  The border policy is unchanged.
- Order and primary come from `GetMonitorInfoW` (`rcMonitor`, `MONITORINFOF_PRIMARY`, the
  same pattern as `input_injector::detect`). Tile sizes come from the mode size
  (`Monitor::width/height`, physical pixels), which is what WGC delivers regardless of the
  process's DPI awareness at that moment. Each frame is scaled into its tile on the CPU.
- `display_signature()` lists every monitor's position and mode size.
- Session gating (locked/secure desktop, consent, private apps) is unchanged and lives in
  the agent.

### Shared behaviour
- `CaptureConfig.all_monitors` (default true) and `PublishConfig.all_monitors`
  (`#[serde(default = true)]`): the agent does not send it, so every agent version gets all
  screens. `false` gives the old single-monitor capture of `monitor`.
- **One monitor: identical to before.** With one monitor (or `all_monitors: false`) the old
  path runs: no pump, no canvas, no scaling (Windows still sends native resolution, macOS
  still caps at 1920).
- `CaptureSession::is_finished()` is true when any monitor's capture ends, so losing one
  monitor rebuilds the whole layout.
- `capture_ready` log line now says `monitors=N`.

### Monitor hot-plug
- Added, removed, moved or resized monitor → `display_signature()` differs at the next 2 s
  check → `display_changed` rebuild (`Reconnecting`, then `Capturing`) with a new layout.
  Going from two monitors to one falls back to the single-monitor path.
- A monitor that disappears mid-frame usually also ends its own capture (WGC `on_closed`,
  SCK `did_stop_with_error`), which triggers `capture_closed` → rebuild even before the
  signature check.
- Failed rebuilds follow the existing bounded recovery (3 rounds, then a typed failure).

### Metrics (`metrics.rs`)
- New `monitor_count` (screens in the picture: 1, 2 or 3), `#[serde(default)]` so older
  snapshots still parse. The agent forwards metrics as raw JSON, so it needs no change.

### Dashboard (`apps/web-admin`)
- `LivePlayer`: the stage takes the picture's aspect ratio (`--live-aspect`, from the
  video's `loadedmetadata`/`resize`), never narrower than 16:9, so a single screen looks the
  same as before while 2–3 screens fill the full width instead of a thin strip
  (`stageAspect`, capped at 6:1). The video stays `object-fit: contain`.
- A "2 screens" badge (top end of the stage, monitor icon) when `publisher_metrics.monitor_count ≥ 2`.
  Strings in en and ar (Arabic plural forms: شاشتان, 3 شاشات).
- `PublisherMetrics.monitor_count?: number`.

## Required backend follow-up (not in this diff)
`apps/backend/internal/handlers/media.go` decodes publisher metrics into the closed struct
`publisherMetricsReq` and stores `json.Marshal` of it, so the unknown `monitor_count` is
dropped today (not rejected: Gin does not disallow unknown fields). Until this is added the
badge stays hidden; the side-by-side video itself works without it.
```go
// in publisherMetricsReq
MonitorCount uint32 `json:"monitor_count,omitempty"`
// in valid(): ... && m.MonitorCount <= 16
```

## Cost
- **macOS**: ScreenCaptureKit scales each display to its tile on the GPU; composing a
  960×540 tile is a row copy, ~80 µs (release, Apple Silicon). Canvas ≤ 1920 px long edge,
  e.g. 1920×624 for two 1512×982 displays: 4.8 MB.
- **Windows**: per monitor, the existing GPU→CPU copy and de-padding of the native frame,
  plus a 2x2-average scale into the tile: ~1 ms per 960×540 tile from 1080p/1440p/4K sources
  on Apple Silicon (`cargo test --release -- --ignored draw_cost`). Expect 3–4× that on a
  typical Windows laptop: at 15 fps on two busy monitors, about 10 % of one core at worst.
  The I420 conversion then runs on the ≤1920-wide canvas, which is cheaper than today's
  native-resolution conversion of a single 4K monitor. Memory: the canvas (≤ 8.3 MB), one
  native-size de-padding buffer per monitor (as today for one, e.g. 33 MB for 4K), and one
  WGC frame pool and D3D device per monitor.
- Encoder bitrate and codec settings are unchanged (LiveKit defaults for the frame size).

## Tests and verification (this Mac, macOS 27.2.1, Apple Silicon, one display)
- `media-publisher` `cargo test`: 78 passed, 2 ignored (manual). New: 21 composite tests
  (layout for 1/2/3 monitors, 4K+1080p, portrait, even dimensions and the cap over 24
  size/cap cases, x order and primary tie-break, capping at 3 keeps the primary,
  letterbox, odd padding, row stride, 2x2 averaging, missing/broken frames, refitting a
  changed shape, first-frame grace, last picture kept, pump rate cap and prompt stop, black
  after grace), `monitor_count` serialisation/back-compat, `all_monitors` default.
- `cargo clippy --all-targets`: no new warnings. `cargo fmt --check`: clean.
- `media-publisher --selftest` (single display): 45 frames in 3 s at 1512×982,
  `monitor_count: 1`. Same numbers as ticket 153, so the single-monitor path is unchanged.
- Manual `two_streams_compose_into_one_frame_and_stop_promptly` (ignored test, real
  ScreenCaptureKit): two streams of the main display composed → 1920×624, 45 frames in
  3 s (15 fps cap held), `monitor_count: 2`, stop in 4 ms.
- Windows: `capture_session.rs` with `composite.rs`, `metrics.rs`, `capture_options.rs`
  type-checked and clippy-clean for `x86_64-pc-windows-msvc` in an isolated crate against
  the locked `windows-capture` 2.0.1 / `windows` 0.62.2. The full crate cannot build here
  (`ring` needs a Windows C toolchain); `publisher_main.rs` and `tests/publish_integration.rs`
  carry only a field and a type change on Windows.
- web-admin: `tsc --noEmit` clean, `vitest` 246 passed (6 new), `vite build` ok.

## Not verified
- A real machine with two or three monitors (Windows or Mac), monitor hot-plug on real
  hardware, and the viewer watching a composite through the production SFU.
- Anything on Windows at runtime (CI `Desktop (Rust · windows-latest)` will compile and run
  the single-monitor capture test; its runner has one display, so it does not exercise
  the composite).
- Mixed-DPI Windows setups: tiles follow physical pixels, so a 4K laptop next to a 1080p
  screen shows the 1080p one at half height. macOS uses points and does not have this.

## Notes
- Remote input (Windows, not wired to any viewer UI) still takes per-monitor normalised
  points. A future viewer that clicks on the composite must map the click through the
  layout first.
