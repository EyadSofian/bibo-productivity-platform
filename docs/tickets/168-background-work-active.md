# 168 — Background work counts as work (no caps)

Status: **Implemented** (not deployed, not committed, no version bump). Builds on 165/166.
Code in `apps/desktop`, `apps/backend`, `apps/ai`.

> Numbered 168: the brief asked for 167, but `167-ai-work-tools-are-work.md` already exists.

## Why
The owner: "If I leave Claude running all day while I do something else on the computer,
or I control the computer by voice/recording, or through Codex, VS Code or OpenCode instead
of the keyboard, that is work. Today active/idle numbers are wrong." Active time is only
keyboard/mouse input within the idle threshold; 165/166 explained some idle from what was
in front or on a second screen, but only within per-role caps (30 min for a developer). An
agent working for three hours is not "attended for 30 minutes and away for 150".

## Desktop (`src-tauri/src/trackers/background.rs`)
- **Sampler** thread, every 30 s (`SAMPLE_EVERY`), sysinfo 0.39.6 (existing dependency).
  CPU per process = growth of `Process::accumulated_cpu_time()` (CPU-ms) over the wall-clock
  interval, in % of one core (`cpu_pct`). Not `Process::cpu_usage()`: on macOS it divides by
  a system-wide interval that any other refresh resets, and the sampler makes a second,
  narrower refresh for new processes. A process must be seen at two consecutive samples, so
  anything shorter than ~30 s (a `git status`) is never counted. Intervals outside 15–90 s
  (sleep, stall) are not measured.
- **Refresh cost**: one `refresh_processes_specifics(All, CPU only, no tasks)` per sample.
  macOS: per process `proc_pidinfo` (BSD, thread, task info) plus the `KERN_PROCARGS2`
  sysctl sysinfo always does for the name, ≈10 µs each, ~5 ms for 400 processes. Windows:
  one Toolhelp snapshot + `GetProcessTimes` per process. New pids only (a handful per
  interval after the first sample): exe path once; the command line once only for script
  runtimes and version-named binaries (`needs_cmd`: node, bun, deno, python*, java, ruby,
  npx, uv/uvx/pipx, "2.0.76"). Classification cached by (pid, start time).
- **Classification** (`classify(name, exe, args)`, pure; first 4 args only, never stored):

| kind | process (label) | matched by | min CPU |
|---|---|---|---|
| ai_agent | Claude Code | `claude`/`claude-code` name, `~/.local/share/claude/versions/<ver>` exe, argv0 `claude`, runtime running `@anthropic-ai/claude-code` or a `claude` bin | 2 % |
| ai_agent | Codex, OpenCode, Aider, Gemini CLI, Cursor Agent, Copilot CLI, Goose, Cline | name, or a runtime running the package (`@openai/codex`, `opencode-ai`, `aider`, `@google/gemini-cli`, `cursor-agent`, `@github/copilot`/`gh-copilot`, `goose(d)`, `cline`) | 2 % (Codex app bundle 10 %) |
| ai_agent | Claude (desktop app) | `Claude`/`Claude Helper*` in `Claude.app` / `AnthropicClaude` | 10 % |
| dev | Test run, npm, pnpm, Yarn, Gradle, Maven, Java, Node, Bun, Deno, Python, Ruby | runtimes by their script (jest/vitest/mocha/playwright/pytest…) | 2 % |
| dev | Rust build (cargo, rustc), Go, .NET, MSBuild, Gradle, Xcode build (xcodebuild, XCBBuildService), Swift build, Git | name | 2 % |
| dev | VS Code (Code, Code Helper*), Cursor, Windsurf, JetBrains IDE, Android Studio, Docker (com.docker.*, Docker Desktop, dockerd, docker, vpnkit) | name | 10 % |
| render | Media Encoder, After Effects render (aerender), FFmpeg, HandBrake | name | 2 % |
| render | Premiere Pro render, After Effects render (AfterFX/After Effects), DaVinci Resolve, Blender, Camtasia export | name | 10 % |
| call | Zoom call (zoom.us/Zoom/CptHost — CptHost 2 %), Teams call (ms-teams, MSTeams, Teams, Microsoft Teams*), Webex call (Webex*, CiscoCollabHost, atmgr) | name | 8 % |
| call | MicroSIP, Zoiper, 3CX, Linkus calls | name | 1 % |
| voice | Wispr Flow, superwhisper, MacWhisper, Talon voice control, Dragon dictation (natspeak), Windows Voice Access (VoiceAccess) | name | 2 % |

  Not covered: meetings in a browser (Meet: the browser's CPU cannot be attributed),
  macOS DictationIM/corespeechd/Voice Control (system daemons, not attributable). Excluded:
  the tracker's pid, its children and anything in its own directory (media publisher,
  supervisor), and the names employeetrack/bibotracking/ctracking/media-publisher.
- **Families**: all processes with the same (kind, label) add their CPU (Premiere's
  helpers, Claude Code's node and its shells); the family counts when the sum reaches its
  class's minimum (`observations`, pure). Tunable consts: `MIN_CPU_PCT` 2, `AMBIENT_CPU_PCT`
  10 (GUI apps that tick over), `CALL_CPU_PCT` 8, `SOFTPHONE_CPU_PCT` 1.
- **Gates**: `category_allowed("applications")` (pause, monitoring switch, schedule) and
  first-run consent on Windows (`background_work_consented`, set from `consented`). No
  macOS permission: a user's own processes are readable; other users' are not (never match).
- **Storage**: SQLite v7 `background_sample(id, ts, duration_s, kind, process, cpu_pct,
  client_uuid, synced, updated_at)`. An interval right after the newest row of the same
  (kind, process) (≤10 s grace) extends it with the time-weighted mean CPU
  (`merge_decision`, pure); rows close at 15 min; extended rows re-sync at a strictly larger
  `updated_at` (`mark_background_synced` marks only the revision sent).
- **Sync**: `background_samples` array in `POST /v1/sync/batch`
  (`{client_uuid, ts, duration_s, kind, process, cpu_pct, updated_at}`); echoed in
  `accepted.background_samples`. An older backend ignores it and the rows stay pending (not
  in the pending count, like display samples).

## Backend
- Migration `00033_background_samples.sql`: `background_samples` (client_uuid unique,
  user_id, business_id, device_id, ts, duration_s > 0, kind CHECK in the five kinds,
  process, cpu_pct ≥ 0 real, client_updated_at, received_at) + index (business_id, user_id, ts).
- Ingest in the sync batch: same token user, business resolution, device upsert and
  monitoring switch (dropped when off); rows validated (uuid, kind, process 1–80 bytes,
  positive duration, finite cpu ≥ 0); upsert by client_uuid with the cross-user guard
  (`WHERE background_samples.user_id = EXCLUDED.user_id`). `Store.SyncBatchWith(...,
  SyncExtras{Displays, Background})`; `SyncBatch` keeps its signature.
- `GET /v1/reports/employees/:id/background?from&to` (owner-scoped): `{"samples": [{ts,
  duration_s, kind, process, cpu_pct, device_id}]}`.
- `apps/ai/deploy/grants.sql`: `GRANT SELECT ON background_samples TO bibo_ai` (run by hand).

## AI service
- `facts.fetch_background` (missing table/grant → none); each idle stretch carries
  `background_s` (idle seconds covered by the union of work-process stretches),
  `background_hours`, `background` (per-process overlap) and `longest_uncovered_s`
  (`stretch_background`).
- **Rule** (`behavior.idle_split`): background work is strong evidence and comes first,
  with **no cap**, for every role, whatever was in front, a lock screen, or whether the
  person came back: the covered seconds are `background` (engaged, not idle). The role only
  changes how the model words it. Only the uncovered rest goes through the 165/166 rules
  (display evidence, foreground before idle) judged on its own length, so **the per-role
  caps now apply only to that weak evidence**. `longest_away` uses the longest uncovered run.
- Metrics: `background_work_hours`, `background_contexts` [{process, kind, minutes}] (≤5);
  `engaged_hours` = active + background work + attended idle; `idle_pct`/`idle_hours`/
  `away_idle_hours` = what is left (score still uses away idle, unchanged formula);
  `behavior.metrics.background_work_min`; `hourly[].background_work_min`; team rows and
  averages gain `background_work_hours`. Basis text (en/ar) says background work counts in
  full.
- Model: `background_work` in words, e.g. "Claude Code ran in the background for about
  three hours while input was low", "a call (Zoom call) was on for about an hour while
  input was low"; `day_parts` treat it as engaged. Prompt R9 now: attended_idle and
  background_work are work, never idleness; background work counts in full (system prompt
  budget 5200 → 5400 chars).
- API doc: `docs/integrations/bibo-ai-agent-api.md` (Arabic note + fields).

## Example day (developer, test `test_background.py`)
09–10 active in Code; 10–13 no input with YouTube in front, Claude Code working (5–8 %
CPU); 13–14 active.

| | before | after |
|---|---|---|
| idle_pct (away) | 60 % | 0 % |
| raw_idle_pct | 60 % | 60 % |
| engaged_hours | 2.0 | 5.0 |
| background_work_hours | – | 3.0 (Claude Code, 180 min) |

A day of 4 h active + 3 h Claude Code + 1 h truly away: idle_pct 50 % → 12 %, engaged
4.0 → 7.0 h.

## Checks
- desktop: `cargo test --lib` (new tests in `trackers::background`, `storage`).
- backend: `go build ./... && go vet ./... && go test ./...` (DB tests need TEST_DATABASE_URL).
- ai: `uv run pytest -q` (`tests/test_background.py`).

## Open points
- Windows process names are from vendor documentation and common installs, not verified
  on this machine (new Teams media may run in `msedgewebview2` children, which are not
  attributed; Linkus/3CX/Zoiper exe names vary by version). Windows code was not compiled.
- Ambient GUI apps (Docker VM, IDE helpers, Teams presence) can exceed their bar while
  indexing or syncing; thresholds are consts to tune from real data. Talon listens
  continuously and may count while the person is away.
- A lock screen does not cancel measured background work (per the owner's rule); revisit if
  owners object to builds/renders counted while the screen is locked.
- web-admin does not show the new data yet.
