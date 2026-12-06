# 151 — Live view fails on Windows 10: `BorderConfigUnsupported` (1.6.9)

Status: **Released 1.6.9** (2026-12-06 15:09 UTC, commit `ba428c6`). Device verification on Windows 10 pending.

## Evidence (device Bebo.Test01, 2026-12-06)
- Windows 10 Pro 22H2, build 19045, Intel UHD Graphics 620, physical PC (no VMware Tools).
- `agent.log`, two live-view attempts on 1.6.8:
  ```
  13:05:42Z INFO [media] publisher started for session 7198e20d-…
  13:05:53Z WARN [media] sidecar fatal capture_failed: start_failed: capture failed to start: GraphicsCaptureApiError(BorderConfigUnsupported)
  13:30:23Z INFO [media] publisher started for session 5713d8d4-…
  13:30:34Z WARN [media] sidecar fatal capture_failed: start_failed: … GraphicsCaptureApiError(BorderConfigUnsupported)
  ```
- The sidecar connects to LiveKit **before** it starts capture (`windows_main.rs`: `LiveKitPublisher::connect`
  then `start_capture_with_recovery`). Both attempts reached capture, so the LiveKit connection worked.
  These two failures are not network failures. The earlier `connection_failed:signal_unreachable`
  attempts (10:23 and 10:41 UTC) are not in this log, so their cause is still unconfirmed.

## Root cause
`media-publisher` asked Windows Graphics Capture for two optional settings that Windows 10 22H2 does not have:

| Setting we forced | WinRT property | First Windows build with it | On 19045 |
|---|---|---|---|
| `DrawBorderSettings::WithBorder` | `GraphicsCaptureSession.IsBorderRequired` | 20348 (Server 2022 / Windows 11) | missing |
| `MinimumUpdateIntervalSettings::Custom(66 ms)` | `GraphicsCaptureSession.MinUpdateInterval` | Windows 11 24H2 | missing |
| `CursorCaptureSettings::WithCursor` | `GraphicsCaptureSession.IsCursorCaptureEnabled` | Windows 10 2004 (19041) | present |

`windows-capture` 2.0.1 (`graphics_capture_api.rs`, `GraphicsCaptureApi::new`) checks each non-`Default`
setting with `ApiInformation::IsPropertyPresent` and **returns an error for the first missing one**.
The border check comes first, so the error is `BorderConfigUnsupported`. Fixing only the border would
have failed next on `MinimumUpdateIntervalUnsupported`.

The border was forced in `fdd4ac3` ("restore pre-border live capture", 1.5.x) to keep the privacy border
visible. CI runs on Windows Server 2022 (build 20348), which has `IsBorderRequired`, so CI never hit this.

The capture border is not lost by the fix. On builds without `IsBorderRequired` the OS always draws it.
On builds with it, the fix still requires it.

## Changes
Sidecar (`apps/desktop/native/media-publisher`):
- `src/capture_options.rs` (new, platform-neutral, unit-tested): `CaptureOptions::choose(OsSupport, fps)`
  requests a setting only if the OS has it. The border is either *required* or left at the *OS default*,
  never turned off. When `MinUpdateInterval` is missing, a `FrameGate` caps the rate in software
  (15 fps). It drops frames before the GPU-to-CPU copy, so a dropped frame costs nothing.
- `src/capture_session.rs`: queries `is_cursor_settings_supported`, `is_border_settings_supported`,
  `is_minimum_update_interval_supported`, and builds `Settings` from `CaptureOptions`. A refused
  setting now maps to `CaptureError::UnsupportedSetting(name)` with issue `unsupported_setting`.
  `Unsupported` stays reserved for "graphics stack not ready", the sleep-related case.
- `src/windows_main.rs`: when the first capture of a session runs on OS defaults, the sidecar sends a
  `capture_fallback` warning (for example `cursor=requested border=os_default frame_cap=software 66ms`),
  which the agent writes to `agent.log`. An `unsupported_setting` start failure is not retried, because
  retrying cannot add a missing API.
- `src/metrics.rs`: new `CaptureIssue::UnsupportedSetting` → `"unsupported_setting"`.

Backend and dashboard (closed vocabulary must match, or the metrics payload is rejected):
- `apps/backend/internal/handlers/media.go`: `unsupported_setting` added to `captureIssues`.
- `apps/web-admin/src/api/media.ts` + `i18n/locales/{en,ar}/live.json`: type and reason text.

Separate findings from the same log:
- **Command channel reconnect delay grew to 30 s** (`src-tauri/src/sync/commands.rs`). Railway closes any HTTP request
  at 15 minutes, so the SSE stream ends every ~15 min with `error decoding response body`. Every cut
  counted as a failure, so the wait doubled and never reset. The log shows 3, 4, 8, 17, 30, 30 s.
  Now a stream that stayed open ≥ 60 s reconnects after 1 s. Quick failures still back off to 30 s.
  The log line also says how long the stream lasted.
- **Interleaved `supervisor.log` lines** (`src-tauri/src/supervisor.rs`): the service and the installer's
  `--install-service` run wrote at the same moment and `writeln!` issues several writes. Now each line is one write.
- **Not changed, by design:**
  - `403 Forbidden` on the push channel at 11:42:56: during sign-in, gone 7 s later.
  - One heartbeat network error and one `media authorization timed out` at 12:17: a single network blip.
  - `query interactive user token … (0x800703F0)` in `supervisor.log`: the console session existed with
    no signed-in user (reboot or sign-in screen). The service retried every 5 s and started the agent 25 s later.
  - `active-window capture missed; falling back to full screen` every 10 min: an expected fallback for screenshots.

Not changed: authorization, consent, policy checks, audit logging, the visible border, Windows Firewall,
Defender, or any network setting.

## Tests run (macOS host)
- `media-publisher` `cargo test --lib`: 55 passed, including 6 new `capture_options` tests (Windows 10 22H2,
  early Windows 11 and Windows 11 24H2 support profiles, and 15 fps on a 60 Hz display).
- `src-tauri` `cargo test --lib`: 109 passed, 4 ignored, including 2 new backoff tests.
- Backend `go test ./internal/handlers/`: ok. Web-admin `tsc --noEmit`: clean. `vitest`: 195 passed.
- **Not yet run:** a Windows compile of the Windows-only code (no MSVC toolchain on this Mac; CI
  `Desktop (Rust · windows-latest)` covers it). Also not run: a live session on a Windows 10 19045 machine, a VM,
  or Windows 11. CI's Windows image is build 20348, so it does not exercise the Windows 10 path.

## Release checklist
1. Push → CI green (Windows job compiles and runs the capture tests on 20348).
2. Deploy the backend first (accepts `unsupported_setting`), then build installers 1.6.9.
3. On Bebo.Test01 (Windows 10 19045) after auto-update: start a live view and check that
   `agent.log` shows `sidecar warning capture_fallback: cursor=requested border=os_default frame_cap=software 66ms`,
   the yellow border is visible, and video plays in the dashboard.
4. Repeat on a Windows 11 machine (expect no `capture_fallback` line) and on a VM if one is in use.
