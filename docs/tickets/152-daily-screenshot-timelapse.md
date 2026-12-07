# 152 — Daily screenshot video per employee (Railway now, Bunny later)

Status: **Implemented**, pending deploy. Design: [ADR 0006](../adr/0006-daily-screenshot-timelapse.md).

## What it does
For each employee and each calendar day (`TIMELAPSE_TZ`, default Africa/Cairo), the
backend turns that day's periodic screenshots into one MP4. The dashboard shows it
at the top of **Employee → Screenshots** as **Day video**, with speeds 0.5–4×,
download and rebuild.

## Backend
- `internal/db/migrations/00030_daily_timelapses.sql`: metadata table, unique per business + user + day.
- `internal/timelapse/`:
  - `plan.go`: screenshots → slides (title, shots, gap cards; multi-display side by side).
  - `render.go`: 1280×720 canvas, time stamp, day progress bar, Go fonts.
  - `encode.go`: raw RGBA frames streamed into ffmpeg/libx264, eased cross-fades, `+faststart`.
  - `store.go`: `VideoStore` interface plus `LocalStore` (Railway volume); Bunny is the next implementation.
  - `service.go`: single worker, scan every 10 min over the last 3 days, today refreshed at most every 30 min, retention expiry.
- `internal/store/timelapse.go`: queries (candidates per local day, claim, finish, fail, owner-scoped reads).
- `internal/handlers/timelapse.go` and routes:
  - `GET /v1/reports/employees/:id/timelapses?from&to`
  - `POST /v1/reports/employees/:id/timelapses/rebuild {day}`
  - `GET /v1/timelapses/:tid/video` (Range support; audit `timelapse.view`)
- Config: `TIMELAPSE_ENABLED` (default true, needs `LEGACY_STILL_CAPTURE_ENABLED=true`), `TIMELAPSE_TZ`, `FFMPEG_PATH`.
- `Dockerfile`: installs `ffmpeg`.

## Dashboard
- `components/TimelapsePlayer.tsx`, mounted in `ScreenshotsPanel.tsx`; en + ar strings; styles in `pages.css`.

## Tests
- `go test ./internal/timelapse/`: 12 unit tests (plan, gaps, multi-display, render, frame count, blend, path safety).
  The ffmpeg encode test runs where ffmpeg exists (CI runners, production image).
- `internal/store/timelapse_db_test.go`: Cairo day boundaries, claim/finish/fail lifecycle, cross-tenant denial (runs with `TEST_DATABASE_URL` in CI).
- Web: `tsc --noEmit` clean, `vitest` 195 passed.

## Next
- Bunny Stream `VideoStore` (needs library id + API key; keep metadata in Postgres, set `storage_provider='bunny'`).
- Screenshot interval: production uses the business `screenshot_interval_s`. The owner wants 5 min (ADR 0004 had 10).
- AI layer (LangChain/LangGraph) on top of activity + videos: separate ticket.
