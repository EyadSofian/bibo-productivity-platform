# 166 — Multi-monitor awareness (what every screen shows)

Status: **Implemented** (not deployed, not committed, no version bump). Builds on 165.
Code in `apps/desktop`, `apps/backend`, `apps/ai`.

## Why
People work with two screens: something on the main one, something else on the second
(a Zoom call, a lesson video, Claude/ChatGPT or a terminal an AI agent runs in, a
dashboard). The agent recorded only the foreground window (`activity_samples`), and only
while input was active, so the second screen was invisible: watching a meeting or an
agent on screen 2 without touching input counted as away idle. Screenshots are not
changed (the business switches `screenshot_mode` to full screen in settings).

## Desktop (`src-tauri/src/trackers/displays.rs`)
- **Sampler**: a thread samples every 60 s and also the moment the user goes idle (the
  activity loop in `trackers::run` sends on a channel when input stops for the idle
  threshold; pause is not "going idle").
- **Per monitor, the topmost visible normal window** (`topmost_per_monitor`, pure): xcap
  0.9.8 `Monitor::all()` (bounds, `is_primary`) and `Window::all()` (front to back on both
  OSes: CGWindowList order on macOS, EnumWindows Z order on Windows). Monitors are ordered
  primary first, then left to right (`display_index` 0 = primary). A window belongs to the
  monitor it overlaps most and counts only if it covers ≥ 25 % of it. Excluded: the
  tracker's own pid and names, minimized and zero-size windows, desktop/shell surfaces
  (Finder/Explorer windows with no title or "Program Manager"/"Desktop", WorkerW),
  Window Server, Dock, SystemUIServer, Control Center, Notification Center, Spotlight,
  Stage Manager, Windows shell/search/start/input hosts, NVIDIA overlays. Bounds are used
  only for the choice and never stored.
- **Cost**: monitors are read once; windows front to back with the size read first (menu
  bar items and palettes are dropped after two getters) and the walk stops once every
  monitor has its window. On macOS every xcap getter re-reads the CGWindowList (~1 ms
  each), so a sample is typically a few dozen list reads: tens of ms once a minute. On
  Windows the getters are plain Win32 calls (`app_name` reads the exe's version info).
- **Gates**: `category_allowed("applications")` (pause, server monitoring switch, F41
  schedule), first-run consent on Windows (`display_context_consented`, set from
  `consented` like the other captures), Screen Recording granted on macOS (without it the
  window list has no titles and xcap warns on every call). Titles: same as
  `activity_sample` (trimmed, empty → NULL; no other redaction exists for samples).
- **Storage**: SQLite migration v6, `display_sample(id, ts, duration_s, display_index,
  is_primary, app_name, window_title, client_uuid, synced, updated_at)`. Each observation
  stands for 60 s. The same (display, app, title) within 30 s of the row's end extends it
  (`merge_decision`, pure); a different window inserts a row and cuts the previous one back
  to now; a display that shows only its desktop has its row cut back to now. Rows close at
  15 min. An extended row returns to `synced = 0` with a strictly larger `updated_at`, and
  `mark_display_synced` only marks the revision that was sent.
- **Sync**: `display_samples` array in `POST /v1/sync/batch`; `accepted.display_samples`
  echoes the uuids. Gin's JSON binding ignores unknown fields, so an older backend accepts
  the batch and acknowledges none of these rows (they stay pending, not in the pending
  count).

## Backend
- Migration `00032_display_samples.sql`: `display_samples` (client_uuid unique, user_id,
  business_id, device_id, ts, duration_s > 0, display_index 0..32, is_primary, app_name,
  window_title, client_updated_at, received_at) + index (business_id, user_id, ts).
- Ingest in the sync batch handler: same token user, business resolution, device upsert
  and monitoring switch as `activity_samples` (dropped when monitoring is off); rows
  validated (uuid, app_name, positive duration, index range). Upsert by client_uuid.
- `GET /v1/reports/employees/:id/displays?from&to` (owner-scoped like `/states`):
  `{"samples": [{ts, duration_s, display_index, is_primary, app_name, window_title,
  device_id}]}`.
- `apps/ai/deploy/grants.sql`: `GRANT SELECT ON display_samples TO bibo_ai` (run by hand).

## AI service
- `facts.day_facts` reads `display_samples` (missing table or grant → none). Each idle
  stretch carries `displays`: what each screen showed during it, with overlap seconds
  (None when the day has no display data). `facts.screens`: monitors seen and the top 5
  apps of the secondary screens.
- `behavior.judge_idle`: a stretch is ALSO attended when one display showed the job's
  passive tools (`Skill.attended_limit_min`) for ≥ half of it, no display showed a lock
  screen, it is within the limit of the tool shown longest, and the person came back to
  work (same return rule). The display route is tried first and names the context,
  "(screen N)" off the primary; the 165 "foreground before idle" rule is the fallback.
  Among qualifying displays one whose limit covers the stretch wins.
- Report: top-level `screens: {count, secondary_top: [{app, minutes}] (≤5)}` (count 0 =
  no display data). Model context: `screens`, e.g. "a meeting was open on the second
  screen for most of the afternoon"; `attended_idle.in` may read "zoom.us (screen 2)".

## Checks
- desktop: `cargo test --lib` (new tests in `trackers::displays` and `storage`), `cargo check`.
- backend: `go build ./... && go vet ./... && go test ./...` (DB tests need TEST_DATABASE_URL).
- ai: `uv run pytest -q` (`tests/test_screens.py`).

## Open points
- Windows code could not be compiled on the Mac (cross-check fails on `ring`/`aws-lc-sys`
  C builds); the only Windows-only line is `Window::is_minimized`. Behaviour of overlay
  windows (e.g. always-on-top full-screen transparent overlays from GPU or dimming tools)
  that are not in the exclusion list is untested on real machines.
- macOS: xcap skips windows that have no `kCGWindowName` key; with Screen Recording
  granted that key is present, without it the sampler does not run.
- Windows locked screen: whether `LockApp` appears in the window list while locked is
  unverified; the AI treats any lock surface on a display as "no display evidence".
- web-admin does not show the new data yet.
