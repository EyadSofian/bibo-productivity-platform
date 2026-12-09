# 165 — AI: attended idle by role (idle that is work is not idle)

Status: **Implemented** (not deployed, not committed). Builds on 160/161. Code in `apps/ai`.

## Why
"Idle" was any time with no keyboard or mouse input (`os_states.state='idle'`). Many jobs
work without input: a developer running Claude Code / Codex / Cursor and watching it work,
or waiting for a build or tests; e-learning staff watching a lesson to QA it; designers and
video editors waiting for an export or an AI generation; instructors in a live Zoom session;
operations/sales on a phone call; HR in a Teams interview. They were reported and scored as
idle. Each department's work is now judged by its own tools.

## Data facts this rests on
- `os_states.state` is only `active | idle | suspended` (migration 00019). There is **no
  locked state**: a locked screen is idle. Idle intervals are written in chunks of ≤ 5 min
  and the idle boundary is backdated to the last input; the foreground sample before it is
  trimmed to end at that boundary.
- `activity_samples` (app + window title) exist only while active. So the context of an
  idle stretch is what was in front right before it, and whether the person came back to
  work is what came to the front right after it.

## Per-role passive-work policy (`skills.py`)
`Skill` gains `passive_tools`, `attended_idle_max_min`, `meeting_max_min` (for the shared
`MEETING_TOOLS`), `passive_extra` (more `(keywords, max)` groups) and `passive_note` (one
line for the model). Keywords match case-insensitively (`passive_hits`): a keyword with a
dot (`claude.ai`, `docs.`, `docs.google.com/presentation`) is a substring of the site +
path or of the app name/title; any other is a whole word or phrase (`code` matches "Visual
Studio Code", not "Barcode"). A site is judged by its domain and path only (a YouTube
video titled "Claude Code tutorial" is still YouTube); an app, or a browser with no known
site, by its name and window title. When several groups match, the largest limit wins.
Meeting tools: Zoom, Microsoft Teams (not the bare word "teams"), Google Meet, Webex,
BigBlueButton, GoToMeeting, Jitsi, Skype.

| skill | passive tools → max idle | meetings |
|---|---|---|
| developer, it | IDEs (Code/VS Code, Cursor, JetBrains, IntelliJ, PyCharm, WebStorm, Rider, Android Studio, Xcode, Visual Studio, Sublime), terminals (Terminal, iTerm2, Warp, Windows Terminal, PowerShell, cmd / Windows Command Processor, conhost / Console Window Host, Alacritty, WezTerm, Ghostty, Git Bash, ssh), AI agents/chats (Claude, claude.ai, ChatGPT, Codex, Copilot, Gemini, AI Studio, cursor.com, Perplexity, Windsurf, DeepSeek), GitHub, GitLab, Bitbucket, localhost/127.0.0.1, Railway, Vercel, Netlify, Docker, Postman, Stack Overflow, MDN, `docs.*`, Read the Docs, Microsoft Learn → **30**; IT also AnyDesk/TeamViewer/Veyon/RDP/VNC/iVMS (CCTV) → 30; documents → 10 | 60 |
| lms | LMS (masar.engosoft.com, Moodle, any `lms` host), YouTube, Vimeo, Udemy, Coursera, video players, Articulate/Storyline/Rise, Captivate, Camtasia, iSpring, H5P, Google Slides, PowerPoint, PDF and documents → **25** | 60 |
| graphic_design, video_editing | Premiere, After Effects, Media Encoder, DaVinci Resolve, CapCut, Photoshop, Illustrator, Audition, HandBrake, Blender, Magnific, Midjourney, Leonardo, Firefly, Runway (video editing also video players) → **20**; documents → 10 | 60 |
| instructor | the LMS → **120**; slides, PDFs, Revit/AutoCAD/Primavera/ETABS → 20 | **120** |
| operation | PBX/softphone (Yeastar, Linkus, PBX, 3CX, Zoiper, MicroSIP), "voice/video call" windows, remote help (AnyDesk, Veyon…) → **20**; Chatwoot, WhatsApp, Telegram (waiting) → 10; documents → 10 | 60 |
| sales | PBX/softphone and call windows → **20**; Chatwoot, WhatsApp, Telegram → 10; documents → 10 | 60 |
| hr | LinkedIn, Wuzzuf, Bayt, PDF and documents → **10** | 60 (interviews) |
| quality | PBX and call recordings → **20**; documents → 10 | 60 |
| media_buying | documents, ads managers / GA4 / Looker Studio (report waits) → **10** | 60 |
| finance, administration, marketing, social_media, general | documents, spreadsheets, PDFs → **10** | 60 |

Documents = PDF readers (Acrobat, Foxit, SumatraPDF, Preview), Word, Excel, PowerPoint,
Keynote, LibreOffice, Google Docs/Sheets/Slides, Drive, OneDrive, SharePoint.

## Classification (`facts.idle_stretches` + `behavior.idle_split`, pure, unit-tested)
- `facts.idle_runs` joins consecutive idle intervals (gaps ≤ 5 s) into stretches; any other
  state ends one (`longest_idle_s` now uses it, unchanged result).
- `facts.context_segments` is the foreground with titles: apps, browser time split into
  sites (with the URL's first two path segments), and lock/login screens (`LockApp`,
  `loginwindow`, `LogonUI`, screen saver) as `lock`. The tracker is left out.
- Each stretch carries `before` (the last segment that began by the idle start and ended at
  most 2 min before it), `after` (segments starting in the 5 min after it), the idle
  seconds per hour, and `suspended_after` (the next state is `suspended`).
- A stretch is **attended** when: `before` is a passive tool of the person's skill and not
  a lock screen; its length ≤ that tool's limit; and the person came back to work — the
  first non-neutral thing in front within 5 min is core/supporting or a passive tool, with
  no lock/login screen before it (an unlock) and no sleep right after. Everything else is
  **away** (reasons: `no_context`, `locked`, `not_passive`, `too_long`, `no_return`,
  `not_work_after`, `suspended`). The day's last stretch with no return is away. Suspended
  time is still not idle at all.
- Per day: `raw_s`, `attended_s`, `away_s`, `longest_away_s`, the top 3 attended contexts
  (`[{"context": "iTerm2", "minutes": 53}]`, the app or site in front) and attended
  seconds per hour. Facts without stretches (built before this ticket) count all idle as away.

## Report contract (every existing key kept; meanings marked ⚠ changed)
- `metrics` and `work_hours`: ⚠ `idle_pct` = away idle ÷ (active + raw idle); ⚠
  `idle_hours` = away idle hours. New: `raw_idle_pct`, `raw_idle_hours` (the old figures),
  `attended_idle_hours`, `away_idle_hours` (= `idle_hours`), `engaged_hours` (active +
  attended idle), `attended_idle_contexts`.
- `hourly[]`: new `attended_idle_min` (`idle_min` stays raw).
- `behavior.metrics`: ⚠ `idle_pct` = away share; ⚠ `longest_idle_min` = longest away
  stretch; new `attended_idle_min`, `raw_idle_pct`.
- Team/period rows (`/team/day`, `bibo_employee_period`): new `engaged_hours`,
  `attended_idle_hours`; null for reports stored before this ticket.
- Profile `averages`: new `engaged_hours` (a day stored before this ticket counts its
  active hours); `idle_pct` averages whatever each day stored.
- Stored final reports keep their old (raw) idle until rebuilt (`refresh=1`); peer and own
  14-day medians mix the two meanings until the window has turned over.

## Score (`scoring.py`)
`score = 100 × (0.60 × focus + 0.25 × (1 − away idle ratio) + 0.15 × min(1, engaged hours ÷ target))`.
The rest of the formula is unchanged. `basis` (ar/en) now says idle is unexplained time away
from the keyboard, and time watching an AI agent, a build, a lesson, a meeting or a call in
the job's own tools counts as work, within a per-job limit.

## The model (still one call)
- The role guide gains one line: "Low input that is work here (attended idle): …" from
  `Skill.passive_note` (e.g. developer: watching an AI coding agent work — Claude Code,
  Codex, Cursor, Copilot — a build, tests or a deploy run, meetings).
- The data block gains `attended_idle: {time: "about two hours", in: ["iTerm2", "Zoom",
  "localhost"]}` (words only, ≥ 5 min); `share.idle` and `behavior.today.idle` /
  `longest_idle` read away idle; `day_parts` count attended idle as engaged.
- Prompt: R4 says idle in the data is unexplained time away; new R9: attended idle is work,
  never idleness (developers with AI agents or builds/tests, e-learning reviewing lessons,
  instructors in live sessions, operations/sales on calls, meetings).
- MCP instructions and tool descriptions say `idle_pct` is unexplained idle (time away from
  the work tools), not raw no-input time.

## Example (developer fixture, `tests/test_idle.py`)
A 09:00–20:00 day: 7.07 h active, 3.93 h idle in 7 stretches — 25 min after Claude Code in
iTerm2, 18 after localhost, 28 after iTerm2, 40 in Zoom (attended); 20 after YouTube, 45
after claude.ai (lunch, over 30), 60 at the end with no return (away).

| | before | after |
|---|---|---|
| idle_pct | 36 | 19 (raw_idle_pct 36) |
| idle_hours | 3.93 | 2.08 (raw 3.93) |
| attended idle | — | 1.85 h: iTerm2 53 min, Zoom 40, localhost 18 |
| engaged_hours | — | 8.92 |
| score | 89 | 93 |
| model words: idle | moderate | low |

## Tests
`tests/test_idle.py` (new): passive matching on app names, window titles and domains; the
owner table; attended/away rules (Claude ≤ 30 min with return, > 30 away; YouTube away for a
developer and attended ≤ 25 for LMS; instructor 90 min in Zoom; no return; lock before or
unlock after; sleep after); stretches from raw rows; the developer day end to end through
`day_facts` with a fake DB; the score from the stated formula; the model's words; the saved
report; team/period rows; profile averages; medians of old metrics.
Changed: `SYSTEM_BUDGET_CHARS` 4200 → 4400 (R9 and the `attended_idle` input line); the
conftest operation day now has idle stretches (calls and chat waits) so the context budget
test covers `attended_idle` (data block 4.9k chars, budget 6000 unchanged).

## Open points
- No locked state: a lock is seen only if a lock/login screen is captured in front. On
  macOS the lock screen often goes unrecorded before idle (the trimmed sample is empty), so
  a developer who locks the screen with a terminal in front and returns within 30 min
  without the unlock being captured is counted as attended.
- Windows app names come from the exe's description (`active-win-pos-rs`); Windows
  Terminal / conhost / cmd names are matched in several spellings but not verified on a
  live machine.
- A terminal running Claude Code is recognised by the terminal app, not by its title.
- The limits are a first cut from the owner's table; tune on real days.
