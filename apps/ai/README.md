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
    window titles, websites, hour by hour, input counts, task time.
  - *label*: each app/website is labelled for the person's job as core / supporting /
    neutral / non_work by `gpt-5.4-mini`, cached per job in `ai.activity_labels`.
    The tracker and lock screen are neutral by rule.
  - *score* (`scoring.py`, no model): focus, core share, idle %, 0–100 score with the
    formula returned as `basis`.
  - *write*: `gpt-5.5` writes a short assessment from the numbers, in words only.
  - Today's report is reused for 20 minutes; past days are final. Yesterday is
    finalised for everyone after 01:00 Cairo.
- **MCP** at `/mcp` (Streamable HTTP, stateless, JSON): `bibo_find_employee`,
  `bibo_employee_now`, `bibo_employee_day`, `bibo_employee_period`, `bibo_team_day`
  (prefixed so Qodo's MCP gateway can scope them as the `bibo` dashboard).

## Security
- Bearer key per business (`ai.mcp_keys`, SHA-256 only). No key or a revoked key → 401.
- Every call is logged in `ai.mcp_audit` with `user_message` (Qodo's contract).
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
BIBO_MCP_URL=https://ai-production-293e5171.up.railway.app/mcp BIBO_MCP_TOKEN=… \
  uv run python scripts/mcp_call.py bibo_employee_day '{"employee":"…","user_message":"…"}'
```

Variables: `AI_DATABASE_URL`, `OPENAI_API_KEY`, `ODOO_URL`, `ODOO_DB`,
`ODOO_LOGIN`, `ODOO_UID`, `ODOO_API_KEY`, `ODOO_BUSINESS_ID`, optional
`AI_CLASSIFY_MODEL`, `AI_NARRATE_MODEL`, `AI_TIMEZONE`, `AI_LANGUAGE`,
`AI_TARGET_ACTIVE_HOURS` (6), `AI_SCHEDULER` (`off` to disable).

## Manual links
An employee whose BiBo email is not in Odoo stays unlinked (job "unknown").
Link by hand:
```sql
INSERT INTO ai.employee_links (business_id, user_id, odoo_id, method)
VALUES ('<business>', '<bibo user id>', <odoo hr.employee id>, 'manual')
ON CONFLICT (business_id, user_id) DO UPDATE SET odoo_id = EXCLUDED.odoo_id, method = 'manual';
```
