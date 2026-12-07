# 154 — AI productivity layer (LangGraph) + MCP, linked to Odoo

Status: **Deployed** (Railway service `ai`, https://ai-production-293e5171.up.railway.app).

See `apps/ai/README.md` for the design, security and operations.

## Verified on production data (2026-12-07)
- Odoo: 178 active employees; 21 of 24 active BiBo users linked by email.
- `bibo_find_employee("عبد الرحمن")` and `bibo_employee_day("أبو العلا")` resolve Arabic queries to
  the Odoo names through generated Arabic spellings.
- `bibo_team_day` for 26 employees: 90 s on the first run (labelling every app/site per job),
  then cached labels; `bibo_employee_day` with the written analysis: 9.8 s.
- `bibo_employee_now`: online state, app and window in front, website open.
- No key / wrong key → 401. DB role refuses `password_hash`, `screenshots`, DELETE.
- 13 unit tests (name matching, scoring formula, neutral system surfaces).

## Notes
- Team activity in BiBo starts 2026-12-07 ~12:50 Cairo (before that only one user
  reported), so earlier days have no data to analyse.
- 3 active users are not linked to Odoo (email not in Odoo); link them by hand.
- The score is a conversation starter, not a basis for pay or discipline on its own;
  the `basis` field says so with the formula.
