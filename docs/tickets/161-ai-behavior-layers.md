# 161 — AI: role-aware behavior layers and richer task evidence

Status: **Implemented** (not deployed, not committed). Builds on 157 and 160. Code in `apps/ai`.
The dashboard half (apps/web-admin) is built in parallel against the contract below.

## Why
The daily report said *what* someone worked on but not *how* the day was worked: in
long focused blocks or in constant switching, mostly talking to customers or mostly
producing. That only means something against the job (many short switches are the job
of a telesales agent; a designer needs long unbroken blocks), against peers in the same
role and against the person's own usual days. Task evidence was also too thin for the
dashboard to show (source and title only), and task details pasted raw junk such as
`ATC_EM[number]_Revit_Architecture_5775_5776_8_.pdf-filename*=.`.

## Report contract additions (`ai.daily_reports.report`; every existing field kept)
- `work.tasks[].evidence`: up to 10 items, biggest first:
  `{kind: "app"|"site", source, title, minutes, first, last, url}`. `url` is, for site
  items, the full URL of the item's longest `browser_visits` row, as stored (to match page
  screenshots); null for apps. The top-level `evidence` list gains `kind` and `url`.
- `behavior` (null when the verdict is `insufficient_data`):
  `{pattern, metrics, role_norm, baseline, insights}`.
  - `metrics`: `start`, `end` ("HH:MM"), `active_min`, `idle_pct`, `focus_blocks`,
    `longest_focus_min`, `deep_work_min`, `switches_per_hour` (1 decimal),
    `communication_pct`, `production_pct`, `non_work_pct`, `longest_idle_min`, `peak_hour`.
  - `role_norm`: `{skill, peers, <metric medians>}` over the last 14 final days of other
    people whose skill (`skills.skill_for` on the stored report's employee) is the same;
    null under 3 peer-days. `baseline`: `{days, <metric medians>}` over the person's own
    previous 14 final days; null under 3 days. Medians: `start`/`end` stay "HH:MM",
    `switches_per_hour` one decimal, the rest whole numbers; a key no day has is null.
  - `insights`: up to 4 `{kind: strength|watch|neutral, title, detail}` from the model.

## How the metrics are computed (`bibo_ai/behavior.py`, pure, no model)
- **Timeline** (`facts.foreground_timeline`): `activity_samples` (which only records
  active time) as `[start, end, kind, name]`; browser samples split into the sites of the
  overlapping `browser_visits` (`domain`), with uncovered browser time as `browser`;
  tracker and lock/login screens left out; adjacent chunks of the same thing joined.
  `facts.longest_idle_s` joins consecutive `os_states` idle intervals.
- **Classes**: communication (app/site matching `COMMUNICATION`: Chatwoot /
  chat.engosoft.com, WhatsApp, Telegram, Teams, Zoom, Meet, Slack, Zoho Mail, Outlook,
  Gmail, Yeastar PBX / Linkus, Messenger, Discord; wins over the label), production (core
  or supporting and not communication), non_work, other (neutral, unlabelled). A skill can
  take tools out of communication with `Skill.not_communication` (social media: Chatwoot,
  Messenger are the page inbox, i.e. production).
- **Focus**: a stretch of production with no non-work segment, no gap over 2 min between
  production segments, and no communication interruption over 30 s (a quick reply does not
  break it, a conversation does). Blocks are stretches of at least 20 min of production
  time; `longest_focus_min` is the longest stretch even when shorter; `deep_work_min` the
  production time inside blocks.
- **Switches**: changes of the app/site in front, ignoring segments under 3 s (alt-tab
  passing through), divided by active hours.
- **Shares** are of foreground (= active) time. `active_min`/`idle_pct` are the same
  figures the score uses. `peak_hour` is the hour with most active time.

## Pattern rules (first match wins; thresholds follow `Skill.rhythm`)
| pattern | rule |
|---|---|
| light_day | active_min < 90 |
| communicator | communication_pct ≥ 50 |
| deep_focus | deep_work_min ÷ active_min ≥ share and longest_focus_min ≥ 45 |
| fragmented | switches_per_hour ≥ limit and longest_focus_min < 20 |
| steady | production_pct + communication_pct ≥ 60 and non_work_pct < 15 |
| mixed | anything else |

| rhythm | skills | deep share | fragmented at |
|---|---|---|---|
| reactive | sales, operation, social_media, it, administration | 0.35 | 90 switches/h |
| mixed | instructor, media_buying, marketing, hr, finance, quality, general | 0.45 | 60 switches/h |
| maker | lms, graphic_design, video_editing, developer | 0.50 | 40 switches/h |

The thresholds are a first cut, to be tuned on real days. The role guide sent to the model
ends with the rhythm line ("Work rhythm: reactive. Frequent switching, much communication
and idle during calls are normal…").

## The model (still one `analyse_day` call)
- The data block gains `behavior` in words only: `pattern`, `fit` ("usual for this job" /
  "unusual for this job" / "neutral"), `today` (focus blocks none/one/a few/many, switching
  low…very high, shares most/a large part/some/little, idle, longest idle, peak part of
  day), and `vs_peers` / `vs_usual` (well above / above / similar / below / well below;
  start time earlier/later). No digits.
- `DayInsight.behavior_insights` (≤ 4 kept by code). Prompt: step 6 (read behavior for the
  job's rhythm), R2 covers behavior insights, R6 forbids raw file names over ~40
  characters, URL-encoded text, `filename*=` and `[number]`/`[email]`, R8: behavior, never
  character, personality, health or private life. System prompt 4,183 characters (budget 4,200).
- Context size on the realistic fixture (80 evidence items, peer and own history): data
  block 4,075 → 4,761 characters (test budget 6,000). Output grows by the insights
  (estimated 100–200 tokens).

## Hygiene
- `facts.clean_title` strips `filename*=` parameters and decodes URL-encoded runs (or
  drops them when they are not text) before redaction.
- `facts.clean_prose` on task titles and details, the narrative and behavior insights:
  drops `filename*=`, URL-encoded runs, e-mails, long digit runs and `[number]`/`[email]`,
  and turns raw names or URLs over 40 characters into a short name
  (`ATC_EM…_Revit_Architecture_5775_5776_8_.pdf` → "ATC EM Revit Architecture", a URL →
  its domain).

## Profiles, MCP, REST
- Profile: `behavior_baseline` = `{days, <metric medians>}` of the fortnight, null under 3 days.
- `bibo_employee_day` and `bibo_employee_profile` descriptions and the REST docstring
  mention behavior. `evaluate.prose_numbers` also counts digits in behavior insights.

## Data access
One extra query per report, over stored reports only (`ai.daily_reports`, final days
before the day, projected to `employee` and `behavior.metrics`). The raw tables read are
the ones already read (`activity_samples`, `browser_visits`, `os_states`); no new grant.
Norms appear once reports with `behavior` have been stored for at least 3 days.

## Verified
- `uv run --offline pytest -q`: 236 passed (30 new in `tests/test_behavior.py`: timeline
  split, idle runs, focus blocks, switches, shares and the communication list, skill
  override, peak hour, pattern rules per role, norms and baseline with the 3-day
  threshold, medians, profile baseline, word comparisons with no digits, longest-visit
  URL, title/prose sanitizer, one model call writing tasks and insights, saved report
  shape). Contract-change updates to three existing assertions (evidence item gains
  `url`, task evidence gains fields, `DayInsight` gains `behavior_insights`); the context
  budget test now includes the behavior block.
- `import bibo_ai.app` and `bibo_ai.evaluate` with dummy env vars.
- A LangGraph run end to end against a fake database and model: one model call, report
  saved with `behavior` and enriched evidence.
- Not yet run against the real model or production data.
