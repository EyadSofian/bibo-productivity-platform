# 159 — Departments from Odoo

Status: **Implemented** (not deployed). Builds on 154/157 (Odoo directory sync in `apps/ai`).

## What changed
- **AI service (`apps/ai`)** — the hourly directory sync also reads Odoo `hr.department`
  (`name, complete_name, parent_id, manager_id, active`, archived ones included via
  `[["active","in",[true,false]]]`) into `ai.odoo_departments` (PK `business_id, odoo_id`).
  Departments no longer returned by Odoo are marked `active=false`, never deleted.
  `ai.odoo_employees` gains `department_odoo_id` (from `hr.employee.department_id`),
  added with `ALTER TABLE … ADD COLUMN IF NOT EXISTS` in `db.SCHEMA`. Mapping is in pure
  functions `odoo.employee_from_odoo` / `odoo.department_from_odoo`: many2one fields may
  be `[id, name]` or `false`, text fields may be `false`. A failure reading departments is
  logged and reported as `"odoo_departments": "failed"`; the employee sync still completes.
- **Backend** — owner-scoped, read-only, `ai` schema missing → empty list / 404:
  - `GET /v1/reports/departments` → `{"departments":[{id, business_id, name, path,
    parent_id, manager:{name, user_id}, employees_total, tracked_user_ids}]}`, active
    departments only, largest first. `user_id`/`tracked_user_ids` come from
    `ai.employee_links` joined to current memberships.
  - `GET /v1/reports/departments/:id[?business_id=]` → `{department, children:[{id,name,
    employees_total}], employees:[{odoo_id,name,name_ar,job,email,manager,user_id}]}`;
    only this department's own employees; 404 when missing, archived or not the caller's.
  - Roster (`GET /v1/reports/employees`) gains `idle_today_s`: idle seconds from
    `os_states`, clipped to the window exactly like the states report.
- **Web admin** — sidebar "Departments / الأقسام" after Employees (`/departments`,
  `/departments/:id`). List: a card per department of the selected company with head
  (links to the employee page when linked), tracked/total, online now, worked today,
  average idle % (mean of each tracked person's idle ÷ (worked + idle)). Detail: name,
  path, head, sub-department chips, KPIs, tracked-employees table (status, worked, idle,
  last seen) with a name search, and a muted "Not tracked yet" list. Demo mode has 3
  departments.

## Verified
- `apps/ai`: `uv run --offline pytest -q` → 53 passed (5 new mapping tests). Sync run
  end to end against a throwaway Postgres 17 with a fake Odoo: upsert, `department_odoo_id`,
  and a department missing on the second run marked inactive. `db.SCHEMA` applied twice.
- `apps/backend`: `go build ./... && go vet ./... && go test ./...` pass; with
  `TEST_DATABASE_URL` (Postgres 17) the new store tests (owner scoping, archived hidden,
  children, linked users, missing `ai` schema) and the roster idle test pass.
- `apps/web-admin`: `tsc --noEmit`, `vitest run` (215 passed), `vite build` pass.
- **Not verified against real Odoo** — field names follow Odoo 17 `hr.department`.
