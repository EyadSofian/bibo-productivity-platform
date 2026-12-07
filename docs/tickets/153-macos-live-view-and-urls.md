# 153 — macOS: downloadable Universal app, live view, website URLs without an extension (1.6.10)

Status: **Released 1.6.10** (2026-12-07, `latest.json` published; Mac DMG and Windows installers on Railway). A live view from the dashboard to a Mac is not verified yet.

## Why
The Mac download on Railway was still 1.6.3 (Apple Silicon only, December 1), and on macOS:
- live view did nothing: the media supervisor and the publisher sidecar were Windows-only;
- website URLs needed the browser extension, unlike Windows (ticket 149).

## What changed

### Distribution
- `build-installers.yml` builds one **Universal 2** DMG (Apple Silicon + Intel) and checks that the
  binary has both architectures, the publisher is inside the bundle, and the signature verifies.
- The updater manifest maps both `darwin-aarch64` and `darwin-x86_64` to the Universal archive.
- Developer ID signing and notarization turn on by themselves when the GitHub secrets
  `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_ID`,
  `APPLE_PASSWORD`, `APPLE_TEAM_ID` exist (Apple Developer Program, $99/year). Until then the app
  is ad-hoc signed:
  - first launch: System Settings → Privacy & Security → **Open Anyway** (once);
  - after each update macOS asks for Screen Recording again, because an ad-hoc identity changes
    with every build.

### Live view (sidecar `apps/desktop/native/media-publisher`)
- `capture_session_macos.rs`: ScreenCaptureKit capture with the same interface as the Windows
  module. The main display, the cursor, 15 fps capped at the source, at most 1920 px on the long
  edge, BGRA frames handed to the shared LiveKit publisher. macOS shows its own recording
  indicator for every stream; nothing tries to hide it.
- Capture refuses to start without the Screen Recording permission and never prompts by itself.
  It reports the new typed reason `screen_permission_denied`, which the backend accepts and the
  dashboard explains.
- `windows_main.rs` → `publisher_main.rs`, shared by both platforms. The agent connection is a
  Unix socket on macOS.
- Remote input stays Windows-only: on macOS the control loop runs (it detects room disconnects)
  but every control message is refused.
- libwebrtc needs `-ObjC` at link time on macOS, otherwise the process aborts in its static
  initializers (`.cargo/config.toml`).

### Live view (agent `apps/desktop/src-tauri/src/media`)
- The supervisor now runs on macOS too.
- `socket.rs`: the socket sits in a 0700 directory under the user's temporary folder and is 0600.
  The agent accepts only the process it just spawned (`getpeereid` + `LOCAL_PEERPID`).
- `macos_privacy.rs`: capture pauses while the screen is locked or the session is not on the
  console. If the OS gives no answer, capture is denied (fail closed), as on Windows. The
  private-app pause list applies as on Windows.
- `tauri.macos.conf.json` bundles the publisher; `scripts/stage-macos-media.sh` builds it (host or
  Universal). `scripts/dev-desktop.sh` stages it on first run.

### Website URLs without an extension (macOS)
- `platform/macos.rs` `BrowserUrlReader`: reads the `AXURL` of the foreground browser window's
  largest `AXWebArea` through the Accessibility permission the app already asks for. It never
  reads page contents or form values, and needs no Apple Events (Automation) permission.
  Chromium-based browsers are asked to build their accessibility tree with `AXManualAccessibility`.
- Same tracker, gating, opt-out, domain-only mode and extension precedence as Windows.
- The Accessibility and Screen Recording permission texts now say what they are used for, in all
  8 desktop locales.

## Verification (this Mac, macOS 27.2.1, Apple Silicon)
- `media-publisher --selftest`: 45 frames in 3 s (15 fps) at 1512×982, no capture errors.
- `agent_drives_mac_sidecar_over_its_socket`: the agent spawns the real publisher, accepts it on the
  socket, sends `Start`, and receives `idle → starting → connection_failed` from an SFU that does
  not exist.
- `reads_a_running_browser`: Safari → `https://example.com/`, Chrome → `https://example.org/`.
- Desktop tests 115 passed, publisher tests 57 passed, backend handlers and web-admin (195) pass.

## Not verified yet
- A real live view from the dashboard to a Mac running 1.6.10, through the production SFU.
- Firefox, Edge, Brave and Arc URL reading (same code path as Chrome/Safari, not run here).
- An Intel Mac.
