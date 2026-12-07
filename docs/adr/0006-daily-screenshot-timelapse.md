# ADR 0006 — Daily screenshot video per employee

- **Status:** Accepted (owner decision, 2026-12-07)
- **Scope:** Railway deployment while ADR 0004 (periodic screenshots) is active
- **Relates to:** [ADR 0002](0002-video-first-media-plane.md), [ADR 0004](0004-temporary-still-capture.md)

## Context

ADR 0004 brought back periodic screenshots until continuous recording is funded.
Reviewing a day as a grid of 100+ thumbnails is slow. The owner asked for each
employee's day as one smooth video, built from those screenshots, stored on
Railway for now and on Bunny Stream once credentials are provided.

## Decision

1. **The server builds one H.264 MP4 per employee per calendar day** from that
   day's stored screenshots. Days are cut in `TIMELAPSE_TZ` (default `Africa/Cairo`).
2. **It is a real video file, not a live stream.** ADR 0002 clause 4 bans showing
   images in a `<video>` or canvas and calling it a live stream. This is a
   recorded summary, labelled "Day video" in the dashboard. Live View is not affected.
3. **Smoothness:** each screenshot is held about 0.7 s, then a 0.3 s eased
   cross-fade (smoothstep) leads into the next. The output is 30 fps, 1280×720,
   letterboxed. Every frame shows its capture time, and a thin bar shows how far
   through the day it is. Displays captured together are shown side by side.
4. **Gaps are data.** A pause longer than three capture intervals (at least 20
   minutes) becomes a "No screenshots 12:10 – 13:05" card, never a held frame.
5. **Postgres holds metadata only** (`daily_timelapses`). The MP4 goes to a
   `VideoStore`. Today that is `LocalStore` on the Railway volume
   (`/app/storage/timelapses/<business>/<user>/<day>.mp4`). Bunny Stream is a
   second implementation of the same interface.
6. **Today stays close to live:** today's video is rebuilt with new screenshots
   at most every 30 minutes. A finished day is rebuilt only if late screenshots
   arrive. One encode runs at a time.
7. **Access and audit match screenshots:** the same owner scope applies, and every
   playback start writes `timelapse.view` to `media_audit_events`.
8. **Retention follows the source:** a video is deleted when its day passes the
   business's screenshot retention, so it never outlives its images.

## Consequences

- The production image installs `ffmpeg`. Without it the job disables itself
  and the dashboard hides the panel.
- A 9-hour day at a 5-minute interval (about 108 screenshots) plays in just under
  2 minutes and is expected to be a few MB.
- When continuous recording replaces screenshots (end of ADR 0004), this job
  stops getting input and can be removed together with the screenshot pipeline.
