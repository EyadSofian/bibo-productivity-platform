# 155 — macOS: keep the agent running (App Nap, login-item supervisor, install location)

Status: **Built 1.6.11 (macOS) — distributed manually, not in the auto-update manifest**

## Problem
Mac devices on 1.6.10 dropped offline "every little while" once the screen was locked,
and all three stopped reporting after their first evening and never came back.

## Root cause
1. **App Nap.** The agent runs hidden in the menu bar. macOS throttled its timers while
   the window was hidden or the screen locked, so 15 s presence heartbeats arrived late
   and the dashboard flipped the device offline. Nothing opted out of App Nap.
2. **No relaunch.** Windows has a supervisor service that restarts the agent; macOS only
   had a `RunAtLoad` login item (tauri-plugin-autostart). A crash or quit left the
   device offline until the next login.
3. **Unstable install location.** The login item stores the path the app ran from.
   Opened straight from the DMG (`/Volumes/...`) or a translocated copy, that path is gone
   after a restart, so the app never starts again. Seen on a dev Mac.

## Changes (macOS only; Windows behaviour unchanged)
- `src-tauri/Info.plist`: `NSAppSleepDisabled`; the agent also holds an
  `NSProcessInfo` activity (`UserInitiatedAllowingIdleSystemSleep`). Idle system and
  display sleep stay allowed.
- `src/mac_keepalive.rs`: per-user LaunchAgent `BiBoTracking` runs
  `ctracking --mac-supervisor` (`KeepAlive.PathState` on the app binary, throttle 10 s).
  The supervisor checks every 5 s and relaunches `--background` if no agent runs, max
  5 starts per 10 min (same budget as the Windows service). It replaces the 1.6.10 login
  item in place, version-stamped so updates re-register it.
- Running from the DMG or App Translocation: no login item is written; a warning dialog
  (English + Arabic) asks to move the app into Applications.
- Single-instance: a `--background` relaunch never pops the main window on macOS.
- macOS file log at `~/Library/Logs/BiBoTracking/agent.log` (+ `supervisor.log`).

Screen lock still records idle/locked time and never captures the lock screen; live view
stays blocked while locked (ticket 153). A sleeping Mac cannot run any app; for Mac minis
IT can enable "Prevent automatic sleeping when the display is off".

## Tests
- `cargo test`: 118 passed (3 new in `mac_keepalive`).
- On a dev Mac (arm64, macOS 27): agent `kill -9` → back in 4 s; normal quit → back in
  5 s; supervisor `kill -9` → launchd restarts it in 1 s, agent survives; login simulation
  (bootout/bootstrap) → agent up in 1 s; upgrade from a 1.6.10-style login item →
  supervisor installed and agent running within 15 s; run from a DMG → warning, login
  item untouched.
- Not verified on a real employee Mac with a locked screen over time.
