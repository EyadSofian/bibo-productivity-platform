# 157 — AI: inferred daily work, employee profile, precompute, REST

Status: **Implemented** (not deployed). Builds on 154. Code in `apps/ai`.

## What changed
- **Evidence** (`facts.build_evidence`, pure): the day's distinct windows (non-browser
  apps) and pages (`browser_visits`; browser windows only when a day has no visits),
  merged by kind/source/title, ≥30 s, ≤80, biggest first, numbered. Titles cleaned:
  browser suffixes, unread counters, zero-width chars removed; e-mails → `[email]`,
  7+ digit runs → `[number]`; 120 chars max. Sites keep the first two URL path segments.
- **One model call per report** (`llm.analyse_day`, replaces `narrate`): the existing
  assessment plus up to 8 inferred tasks (each citing evidence ids), AI-assistant use,
  expected work for the job and a match verdict. Code (`graph.finish_work`) drops
  unknown ids and ids already claimed by an earlier task, drops tasks with no items,
  and computes minutes / first / last per task from the items.
- **Report** gains `work_hours`, `input.mouse_px`, `work`, `evidence` (top 30). All
  existing fields kept.
- **Profile** (`profiles.py`, `ai.employee_profiles`): 14 days of reports → typical
  start/end (median), averages, top apps/sites, recurring themes (one classify-model
  call; days/minutes counted by code from `{day,index}` refs), 7-day trend. Cached 24 h.
- **Scheduler**: today's reports rebuilt with text every `AI_TODAY_REFRESH_MINUTES`
  (120) 08:00–23:00, skipping users with no new data; profiles older than 20 h rebuilt
  after yesterday is finalised; finalise also rebuilds final reports that lack text;
  each job and each user isolated from failures.
- **Access**: MCP tool `bibo_employee_profile`; `bibo_employee_day` description updated.
  REST under `/api/v1` (same key, same audit, tool `rest:<name>`). MCP and REST share
  `shared.py` (resolve, dates, period, team rows, audit).

## Verified
- `uv run pytest -q`: 45 passed (title cleaning/redaction, evidence builder, task
  post-processing, theme counting, scheduler rules, REST routing/auth with a fake service).
- `import bibo_ai.app` with dummy env: no DB connection; MCP lists 6 tools.
- Not yet run against production data or the real model.
