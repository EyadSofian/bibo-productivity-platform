# 156 — Page screenshots, full-day video index, macOS Quit

Status: **Built 1.6.12 — installers distributed manually (no auto-update manifest)**

## 1. Screenshot per opened web page
- Desktop (`trackers/mod.rs`): `PageShotScheduler` on the native URL reader (2 s poll).
  A page is shot once its address has been steady ≥2 s (content shown), at most once per
  page per 15 min, ≥8 s apart, ≤90/hour. Same gates as interval shots (still capture
  enabled, screen category, consent/opt-out, Screen Recording) plus the privacy skip-list.
  Privacy mode captures the browser window; normal mode the display the browser is on.
  Domain-only mode tags the shot with the origin only and no title.
- Local DB v5: `screenshot.page_url`, `page_title`; upload sends `trigger=page`,
  `page_url`, `page_title` (older servers ignore them).
- Backend migration 00031: `screenshots.trigger` (`interval|page`), `page_url`,
  `page_title`, partial index; upload validation (http/https, 2048/512 chars).
  `GET …/browser` visits carry `shot_id` (closest page shot: same user and business, same
  URL, within the visit ±120 s). `GET …/screenshots` items carry trigger/page fields.
- Dashboard: Websites → expand a domain → a page with a camera icon opens its screenshot;
  the site itself stays one click away. Gallery badges page shots with the domain.

## 2. Day video covers the whole day, with clock and hour jumps
- Only interval shots feed the video. Timing 1.2 s hold + 0.3 s fade (1.5 s per shot):
  a 9 h day at 5-min interval ≈ 2.7 min, at 3-min ≈ 4.5 min.
- `daily_timelapses.timeline` (jsonb `[{t_ms, ts}]`), exact to the encoder's frames.
- Player shows the real clock time of the frame on screen and hour buttons that seek.
  Videos built before this change have no index until rebuilt (today's rebuilds itself).
- Why "50 seconds": on 2026-12-07 data started ~12:50, so videos averaged 38 s; a video
  watched mid-day only covers the morning (today's is rebuilt at most every 30 min).

## 3. macOS Quit
- The stock app-menu Quit calls `NSApp terminate:` and bypassed the org lock. Replaced
  with our own Quit: locked policy → hides the window; otherwise quits. Dock Quit and
  Force Quit are brought back by the 1.6.11 LaunchAgent supervisor within ~5 s.

## Tests
- Desktop `cargo test`: 122 passed (scheduler + outbox page tag).
- Backend `go test ./...` (DB tests against a temporary Postgres): 307 passed, 10 skipped
  (LDAP, LiveKit, S3, ffmpeg not present).
- Web: `tsc` clean, `vitest` 205 passed, `vite build` ok.
- Not verified end to end on an employee device yet.
