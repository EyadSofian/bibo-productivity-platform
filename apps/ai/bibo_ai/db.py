"""Database access.

The service connects as a dedicated role (see `deploy/grants.sql`) that can only
SELECT the tracking tables BiBo's Go backend owns, and owns the `ai` schema it
writes its own state to. Nothing here can change tracking data.
"""

from __future__ import annotations

from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool

SCHEMA = """

-- MCP access keys. Only a SHA-256 of the token is stored; each key reaches one business.
CREATE TABLE IF NOT EXISTS ai.mcp_keys (
    id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    business_id  uuid NOT NULL,
    name         text NOT NULL,
    token_sha256 text NOT NULL UNIQUE,
    created_at   timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz,
    revoked_at   timestamptz
);

-- Every MCP tool call, with the message that led to it (as Qodo logs its MCP).
CREATE TABLE IF NOT EXISTS ai.mcp_audit (
    id           bigserial PRIMARY KEY,
    key_id       uuid,
    business_id  uuid,
    tool         text NOT NULL,
    arguments    jsonb NOT NULL DEFAULT '{}'::jsonb,
    user_message text NOT NULL DEFAULT '',
    ok           boolean NOT NULL,
    error        text NOT NULL DEFAULT '',
    duration_ms  integer NOT NULL,
    at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_mcp_audit_at ON ai.mcp_audit (business_id, at DESC);

-- Odoo hr.employee, cached: Odoo is the source of names, jobs and departments.
CREATE TABLE IF NOT EXISTS ai.odoo_employees (
    business_id     uuid NOT NULL,
    odoo_id         integer NOT NULL,
    name            text NOT NULL,
    name_ar         text NOT NULL DEFAULT '',
    work_email      text NOT NULL DEFAULT '',
    private_email   text NOT NULL DEFAULT '',
    job             text NOT NULL DEFAULT '',
    department      text NOT NULL DEFAULT '',
    department_path text NOT NULL DEFAULT '',
    manager         text NOT NULL DEFAULT '',
    active          boolean NOT NULL DEFAULT true,
    synced_at       timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (business_id, odoo_id)
);

ALTER TABLE ai.odoo_employees ADD COLUMN IF NOT EXISTS department_odoo_id integer;

-- Odoo hr.department, cached. Departments gone from Odoo are kept, marked inactive.
CREATE TABLE IF NOT EXISTS ai.odoo_departments (
    business_id     uuid NOT NULL,
    odoo_id         integer NOT NULL,
    name            text NOT NULL,
    complete_name   text NOT NULL DEFAULT '',
    parent_odoo_id  integer,
    manager_odoo_id integer,
    manager_name    text NOT NULL DEFAULT '',
    active          boolean NOT NULL DEFAULT true,
    synced_at       timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (business_id, odoo_id)
);
CREATE INDEX IF NOT EXISTS idx_odoo_employees_department ON ai.odoo_employees (business_id, department_odoo_id);

-- Which Odoo employee a BiBo user is. Email first; `manual` overrides it.
CREATE TABLE IF NOT EXISTS ai.employee_links (
    business_id uuid NOT NULL,
    user_id     uuid NOT NULL,
    odoo_id     integer NOT NULL,
    method      text NOT NULL CHECK (method IN ('work_email','private_email','manual')),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (business_id, user_id)
);

-- How an app or website relates to a job. Decided once per job and reused.
CREATE TABLE IF NOT EXISTS ai.activity_labels (
    business_id uuid NOT NULL,
    role_key    text NOT NULL,
    kind        text NOT NULL CHECK (kind IN ('app','domain')),
    name        text NOT NULL,
    label       text NOT NULL CHECK (label IN ('core','supporting','neutral','non_work')),
    category    text NOT NULL DEFAULT '',
    reason      text NOT NULL DEFAULT '',
    model       text NOT NULL DEFAULT '',
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (business_id, role_key, kind, name)
);

-- One analysed day per employee. `final` once the day is over.
CREATE TABLE IF NOT EXISTS ai.daily_reports (
    business_id uuid NOT NULL,
    user_id     uuid NOT NULL,
    day         date NOT NULL,
    final       boolean NOT NULL DEFAULT false,
    language    text NOT NULL DEFAULT 'ar',
    report      jsonb NOT NULL,
    model       text NOT NULL DEFAULT '',
    built_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (business_id, user_id, day, language)
);

-- One employee profile per language, built from the last 14 daily reports.
CREATE TABLE IF NOT EXISTS ai.employee_profiles (
    business_id uuid NOT NULL,
    user_id     uuid NOT NULL,
    language    text NOT NULL,
    profile     jsonb NOT NULL,
    built_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (business_id, user_id, language)
);

-- Attendance, time off and balances of each linked Odoo employee, for their own bubble (hr.py).
CREATE TABLE IF NOT EXISTS ai.employee_hr (
    business_id uuid NOT NULL,
    odoo_id     integer NOT NULL,
    data        jsonb NOT NULL,
    synced_at   timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (business_id, odoo_id)
);
"""


class Database:
    def __init__(self, url: str) -> None:
        self.pool = AsyncConnectionPool(
            url,
            min_size=1,
            max_size=8,
            open=False,
            kwargs={"row_factory": dict_row, "autocommit": True},
        )

    async def open(self) -> None:
        await self.pool.open(wait=True, timeout=30)
        async with self.pool.connection() as conn:
            await conn.execute(SCHEMA)

    async def close(self) -> None:
        await self.pool.close()

    async def fetch(self, sql: str, *args) -> list[dict]:
        async with self.pool.connection() as conn:
            cur = await conn.execute(sql, args)
            return await cur.fetchall()

    async def fetchrow(self, sql: str, *args) -> dict | None:
        rows = await self.fetch(sql, *args)
        return rows[0] if rows else None

    async def execute(self, sql: str, *args) -> None:
        async with self.pool.connection() as conn:
            await conn.execute(sql, args)
