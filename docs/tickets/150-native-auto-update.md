# 150 — Native auto-update (1.6.8)

## Problem
On 2026-12-05 a managed Windows device kept running an old build after 1.6.7 was published.
The only updater requests in the server logs came from a different IP, so the device was
not checking at all. The check lived on a timer in the UI webview. On a managed device the
window is hidden (`--background`) and the screen is often locked, so the webview can be
throttled or suspended.

## Change
- `src-tauri/src/self_update.rs`: a Rust task, started in `setup`, that checks the signed
  manifest 45 s after start and then every 5 minutes. It downloads, verifies the signature
  against the key in `tauri.conf.json`, and installs. Windows uses the quiet NSIS installer;
  macOS restarts the app.
- A version whose install failed is left alone for one hour, so a broken installer cannot
  loop. A newer version is never blocked.
- Debug builds never self-update.
- The UI no longer auto-checks (`App.tsx`). `updater.ts` only serves the Settings
  "Check for updates" button.
- The heartbeat's `capture_health` now carries `update_check_at` and `update_state`
  (`uptodate`, `installing:x.y.z`, `error:check`, `error:install:x.y.z`, `disabled`), and
  the backend logs them in `device capture health`. An operator can tell from the server
  whether a device is checking and what it found.

## Limits
- A device still on 1.6.7 or older keeps the UI-based check. It updates only when its
  webview runs, or when 1.6.8 is installed by hand once.
- A cut connection during download is not resumed. The next 5-minute check starts over.
