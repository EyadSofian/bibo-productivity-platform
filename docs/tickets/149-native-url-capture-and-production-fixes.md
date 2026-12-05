# 149 — Native URL capture without an extension + production fixes (1.6.7)

Source: production diagnosis of 2026-12-05 (`docs/PRODUCTION_DIAGNOSIS_2026-12-05_AR.md`).
A Windows device on 1.6.6 synced activity, keystrokes and screenshots, but every
`sync batch accepted` line showed `browser=0`, and both live-video attempts failed
after ~7 s.

## Decision
No browser extension will be deployed. Windows must record website URLs by itself.

## Changes
- **Native URL reader (Windows, `platform/windows.rs`)** is now the primary URL source:
  - Matches the address bar by class/automation id (`OmniboxViewViews`, `urlbar-input`), which
    do not depend on the UI language, plus Arabic/French/Spanish/German names.
  - Structural fallback: the first toolbar edit control that is not inside the web page
    (no Document / RenderWidgetHost ancestor) and holds a web address.
  - Caches the address-bar element per window, so a steady read is one property fetch.
  - Keeps the open page while the employee types in the address bar.
  - Accepts `host:port` and `localhost` addresses.
  - Rejects browser-internal pages and single-word searches.
  - Returns typed misses (`no_address_bar`, `not_web_address`, `uia_error`, …).
- **Tracker (`trackers/mod.rs`):**
  - Retries UI Automation start-up instead of exiting for good.
  - Records `BROWSER_HEALTH`: reader state, enabled, last browser seen, last URL read, visits
    recorded, last miss.
- **Capture health in the presence heartbeat:**
  - The agent sends `capture_health`, made of typed slugs and timestamps only (never a URL or
    title).
  - The backend logs `device capture health` per device when it changes, and every 15 min at
    most otherwise.
- **Media polling storm (`media/mod.rs`):**
  - While capture was blocked (locked screen, private app), the wait loop broke out at once,
    so one PC polled `/v1/media/agent/session` about 5 times a second (~4,100 requests in
    17 min).
  - Now: 3 s while blocked, an immediate poll when the block clears.
- **Video failure reasons:**
  - Sidecar connect errors carry typed slugs: `signal_unreachable` (WSS to LiveKit blocked)
    and `media_path_blocked` (WebRTC/TURN blocked).
  - The admin player explains them in EN and AR.
  - The last failure is reported in `capture_health`.
- **Local agent log:** warnings now go to `%LOCALAPPDATA%\BiBoTracking\agent.log`, two 1 MiB
  rotating files. Release builds have no console, so they were lost before.
- **Recording retention:**
  - Assets whose S3 delete fails now back off (1 min doubling to 6 h) and leave the batch.
    Before, ten undeletable objects retried every minute and starved the rest of the queue.
  - Logs only on failures 1, 2, 4, 8, … and include the S3 `<Code>` (e.g. `AccessDenied`).
- **Desktop UI:** the Browser screen on Windows no longer asks for an extension.

## Not fixable in code (operations)
- **LiveKit network:** allow `*.livekit.cloud` on TCP 443 (WSS + TURN/TLS), plus UDP 3478 and
  50000–60000. The IT guide listed only the Railway host.
- **Recording bucket:** the delete key gets `403`. Grant `s3:DeleteObject` on `screen-recordings`.
- **Scheduled recording is opt-in:** `recording=false` by default. Enable it in a monitoring
  profile if historical video is required.

## Verification
- Backend `go build`, `go vet`, and the new unit and DB-backed tests. The DB tests run in CI.
- Web-admin `tsc` and 195 tests pass.
- Desktop `cargo test` on macOS: 104 pass.
- The UIA reader typechecks for `x86_64-pc-windows-msvc`.
- The Windows CI job covers the Windows-only paths.
