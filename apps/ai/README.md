# BiBo AI — employee productivity analysis + MCP

A separate Railway service (`ai`) next to the Go backend (`web`). Python 3.12,
LangGraph, OpenAI, MCP Python SDK 2.x. Ticket 154.

## What it does
- **Directory**: every hour reads active `hr.employee` from Odoo 17 (name, job,
  department path, manager, emails) and links BiBo users by work email, then private
  email. An Arabic spelling of each name is generated once, so «عبد الرحمن» finds
  "Abdelrahman".
- **Daily analysis** (`graph.py`, LangGraph): load → label → score → write → save.
  - *load*: measured facts in SQL (`facts.py`): active/idle/suspended time, apps and
    window titles, websites, hour by hour, input counts (keys, clicks, scrolls, mouse
    distance), task time, and `evidence`: the day's distinct windows and pages (titles
    cleaned of browser names, e-mails and long numbers redacted), numbered, biggest first.
  - *label*: each app/website is labelled for the person's job as core / supporting /
    neutral / non_work by `gpt-5.4-mini`, cached per job in `ai.activity_labels`.
    The tracker and lock screen are neutral by rule.
  - *score* (`scoring.py`, no model): focus, core share, idle %, 0–100 score with the
    formula returned as `basis`. Idle % is unexplained idle (ticket 165): low input in the
    job's own tools (an AI agent or build for developers, a lesson for e-learning, a live
    session, a call, a meeting; `skills.py` passive tools and limits) is attended idle and
    counts as work (`engaged_hours`); `raw_idle_*` keep the plain no-input figures. Also `behavior` (`behavior.py`, ticket 161): focus
    blocks, switches per hour and interruptions per hour (breaks out of work to chat or non-work;
    moving between the job's own tools is not one, ticket 167), communication / production / non-work share, longest
    idle, peak hour and a pattern by rules that follow the job's work rhythm, against
    same-role peer medians and the person's own 14-day medians (from stored reports).
  - *write*: one `AI_ANALYSE_MODEL` call (`gpt-5.4-mini`, effort `medium`, ticket 160)
    gets the role skill matching the job (`skills.py`) and a compact context (evidence
    rows `[id, source, title, minutes]`, short items dropped unless AI-assistant or core,
    at most 60), writes a short assessment in words only, and infers
    the **tasks** worked on from the evidence titles (each task cites evidence ids;
    code computes its minutes and first/last time from them), AI-assistant use
    (ChatGPT/Gemini/… topics from titles), what the job is expected to do and whether
    the day matches it. AI tools are work in every job: never labelled non-work and never a
    concern (ticket 167). Saved under `work`; `work_hours`, `input` and `evidence` are
    measured.
  - Today's report is reused for 20 minutes, and rebuilt with text by the scheduler
    every `AI_TODAY_REFRESH_MINUTES` (120) between 08:00 and 23:00 for everyone active,
    skipping anyone whose agent sent no new data. Past days are final. Yesterday is
    finalised for everyone after 01:00 Cairo.
- **Employee profile** (`profiles.py`, `ai.employee_profiles`): the last 14 daily
  reports — typical start/end, average active hours, idle %, focus %, score, top apps
  and sites, recurring work themes (one `gpt-5.4-mini` call groups the task titles;
  code counts days and minutes) and a 7-day score trend. Kept 24 h; rebuilt nightly
  for anyone with a recent report.
- **MCP** at `/mcp` (Streamable HTTP, stateless, JSON): `bibo_find_employee`,
  `bibo_employee_now`, `bibo_employee_day`, `bibo_employee_profile`,
  `bibo_employee_period`, `bibo_team_day`, `bibo_employee_recap_evidence` (prefixed so Qodo's MCP gateway can scope
  them as the `bibo` dashboard).
  The recap evidence tool takes `employee` and an optional `date` in
  `AI_TIMEZONE`. It returns measured activity, no-input intervals, redacted
  page evidence, and logged task sessions. Screen lookup references contain
  the device and event time. The dashboard resolves access to the recording.
- **HTTP** at `/api/v1` (`rest.py`): the same answers as plain JSON, same bearer key,
  same audit (tool `rest:<name>`). `employee` = user_id or URL-encoded name;
  404 no match, 409 several matches, 400 bad date.

  | Route | Answer |
  |---|---|
  | `GET /api/v1/employees?q=` | matching employees |
  | `GET /api/v1/employees/{employee}/now` | what they are doing now |
  | `GET /api/v1/employees/{employee}/day?date=&language=ar\|en&refresh=0\|1` | the day's report |
  | `GET /api/v1/employees/{employee}/profile?language=&refresh=` | the 14-day profile |
  | `GET /api/v1/team/day?date=&department=` | the team table for a day |

  ```bash
  curl -H "Authorization: Bearer $BIBO_MCP_TOKEN" \
    "https://ai-production-293e5171.up.railway.app/api/v1/employees/%D8%B9%D8%A8%D8%AF%20%D8%A7%D9%84%D8%B1%D8%AD%D9%85%D9%86/day"
  ```

## Security
- Bearer key per business (`ai.mcp_keys`, SHA-256 only). No key or a revoked key → 401.
- Every MCP call and REST request is logged in `ai.mcp_audit` with `user_message`
  (Qodo's contract; REST takes an optional `?user_message=`).
- Window and page titles are redacted (e-mail addresses → `[email]`, digit runs of 7+
  → `[number]`) before they reach the model or a report.
- Database role `bibo_ai` (`deploy/grants.sql`): SELECT on the tracking tables and
  only the needed columns of `users`/`devices`/`memberships`; no password hashes,
  screenshots or media; owns schema `ai`. Verified: reading `password_hash` or
  `screenshots`, and deleting activity, are refused.
- App names, titles and URLs reach the model as a delimited data block and the
  prompts treat them as data.

## Operate
```bash
railway up ./apps/ai --path-as-root -s ai --ci          # deploy
railway ssh -s ai -- python -m bibo_ai.keys create <business_id> <name>
railway ssh -s ai -- python -m bibo_ai.keys list
railway ssh -s ai -- python -m bibo_ai.keys revoke <key_id>
# compare a model with stored gpt-5.5 reports of a day (read only; prints a table, writes /tmp/eval-<day>.json)
railway ssh -s ai -- sh -c 'cd /app && /app/.venv/bin/python -m bibo_ai.evaluate --day 2026-12-07 --limit 10'
BIBO_MCP_URL=https://ai-production-293e5171.up.railway.app/mcp BIBO_MCP_TOKEN=… \
  uv run python scripts/mcp_call.py bibo_employee_day '{"employee":"…","user_message":"…"}'
```

Variables: `AI_DATABASE_URL`, `OPENAI_API_KEY`, `ODOO_URL`, `ODOO_DB`,
`ODOO_LOGIN`, `ODOO_UID`, `ODOO_API_KEY`, `ODOO_BUSINESS_ID`, optional
`AI_CLASSIFY_MODEL`, `AI_ANALYSE_MODEL` (`gpt-5.4-mini`), `AI_ANALYSE_EFFORT`
(`minimal|low|medium|high`, default `medium`), `AI_NARRATE_MODEL` (kept, unused by the
daily analysis), `AI_TIMEZONE`, `AI_LANGUAGE`,
`AI_TARGET_ACTIVE_HOURS` (6), `AI_SCHEDULER` (`off` to disable),
`AI_TODAY_REFRESH_MINUTES` (120).

## Manual links
An employee whose BiBo email is not in Odoo stays unlinked (job "unknown").
Link by hand:
```sql
INSERT INTO ai.employee_links (business_id, user_id, odoo_id, method)
VALUES ('<business>', '<bibo user id>', <odoo hr.employee id>, 'manual')
ON CONFLICT (business_id, user_id) DO UPDATE SET odoo_id = EXCLUDED.odoo_id, method = 'manual';
```
