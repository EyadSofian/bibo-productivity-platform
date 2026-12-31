"""What the MCP tools and the REST endpoints both do, in one place so they cannot drift.

Errors a caller can fix raise `UserError` with an HTTP status; MCP turns it into a
tool error and REST into a JSON `{error}` with that status.
"""

from __future__ import annotations

import json
from datetime import date, timedelta
from typing import TYPE_CHECKING

if TYPE_CHECKING:  # the service imports the graph and the model client; keep this module light
    from .service import Service

MAX_PERIOD_DAYS = 31
# idle_hours / idle_pct are unexplained (away) idle; engaged_hours = active + background work + attended
# idle (tickets 165, 168). A report stored before a ticket lacks its columns: they come back null.
DAY_COLUMNS = (
    "score", "verdict", "active_hours", "engaged_hours", "attended_idle_hours", "background_work_hours", "idle_hours",
    "idle_pct", "focus_pct", "core_pct", "first_activity", "last_activity", "core_hours", "non_work_hours",
)
AVERAGE_COLUMNS = (
    "score", "active_hours", "engaged_hours", "attended_idle_hours", "background_work_hours", "idle_hours", "idle_pct",
    "focus_pct", "core_pct", "core_hours", "non_work_hours",
)
PUBLIC_KEYS = ("user_id", "name", "name_ar", "job", "department", "department_path", "manager", "email", "last_seen", "match")


class UserError(Exception):
    def __init__(self, message: str, status: int = 400) -> None:
        super().__init__(message)
        self.status = status


class AIUnavailable(UserError):
    """The model provider cannot answer. `code` says why: no_credits or unavailable."""

    def __init__(self, code: str) -> None:
        self.code = code
        super().__init__(AI_ERRORS[code], 503)


AI_ERRORS = {
    "no_credits": "The AI provider account is out of credits. Measured numbers still work; the written parts return after a top-up.",
    "unavailable": "The AI provider is not answering right now. Measured numbers still work; try the written parts again shortly.",
}
PARTIAL_WARNING = (
    "AI was unavailable for {n} of these reports, so some new apps and websites are not matched to the job yet: "
    "their score, focus_pct, core_pct and idle_pct may change. Active hours are complete."
)


async def resolve(service: Service, business_id: str, employee: str) -> dict:
    """One employee by user_id, email, username or name (Arabic or English)."""
    matches = await service.directory.find(business_id, employee)
    if not matches:
        raise UserError(f"No employee matches {employee!r}. Try another spelling or call bibo_find_employee.", 404)
    best = matches[0]
    if len(matches) > 1 and best.get("match", 1) < 1 and matches[1].get("match") == best.get("match"):
        options = "; ".join(f"{m['name']} ({m['job'] or 'no job'}, user_id={m['user_id']})" for m in matches[:5])
        raise UserError(f"{employee!r} matches several people: {options}. Call again with the user_id.", 409)
    return best


def parse_day(service: Service, value: str | None) -> date:
    if not value:
        return service.today()
    try:
        day = date.fromisoformat(value)
    except ValueError:
        raise UserError("Dates must be YYYY-MM-DD.") from None
    if day > service.today():
        raise UserError("That date is in the future.")
    return day


def language(service: Service, value: str | None) -> str:
    return value if value in ("ar", "en") else service.s.language


def public(p: dict) -> dict:
    return {k: p[k] for k in PUBLIC_KEYS if k in p}


def day_row(metrics: dict) -> dict:
    """A report's metrics as a table row (DAY_COLUMNS; a column the report lacks is null)."""
    return {k: metrics.get(k) for k in DAY_COLUMNS}


def average(rows: list[dict]) -> dict:
    out = {}
    for k in AVERAGE_COLUMNS:
        values = [r[k] for r in rows if r.get(k) is not None]
        out[k] = round(sum(values) / len(values), 2) if values else None
    return out


async def find(service: Service, business_id: str, query: str) -> dict:
    people = await service.directory.find(business_id, query, limit=8)
    return {"matches": [public(p) for p in people]}


async def employee_now(service: Service, business_id: str, employee: str) -> dict:
    person = await resolve(service, business_id, employee)
    return {"employee": public(person), "now": await service.now(business_id, person["user_id"])}


async def employee_day(service: Service, business_id: str, employee: str, day: str | None, lang: str | None, refresh: bool = False) -> dict:
    person = await resolve(service, business_id, employee)
    return await service.report(business_id, person["user_id"], parse_day(service, day), language(service, lang), refresh=refresh)


async def employee_profile(service: Service, business_id: str, employee: str, lang: str | None, refresh: bool = False) -> dict:
    person = await resolve(service, business_id, employee)
    return await service.profile(business_id, person["user_id"], language(service, lang), refresh=refresh)


async def employee_period(service: Service, business_id: str, employee: str, start_date: str, end_date: str) -> dict:
    person = await resolve(service, business_id, employee)
    start, end = parse_day(service, start_date), parse_day(service, end_date)
    if end < start:
        raise UserError("end_date is before start_date.")
    if (end - start).days >= MAX_PERIOD_DAYS:
        raise UserError(f"Choose at most {MAX_PERIOD_DAYS} days.")
    active = set(await service.active_days(business_id, person["user_id"], start, end))
    days = []
    for i in range((end - start).days + 1):
        day = start + timedelta(days=i)
        if day not in active:
            continue
        r = await service.report(business_id, person["user_id"], day, with_text=False)
        days.append({"day": day.isoformat(), **day_row(r["metrics"])})
    return {"employee": public(person), "days": days, "average": average(days), "days_without_activity": (end - start).days + 1 - len(days)}


async def team_day(service: Service, business_id: str, day_value: str | None, department: str | None) -> dict:
    day = parse_day(service, day_value)
    rows, partial = [], 0
    for user_id in await service.active_users(business_id, day):
        person = await service.directory.person(business_id, user_id)
        if not person:
            continue
        if department and department.lower() not in (person["department_path"] + " " + person["department"]).lower():
            continue
        r = await service.report(business_id, user_id, day, with_text=False)
        partial += bool(r.get("ai_error"))
        rows.append({"name": person["name"], "user_id": user_id, "job": person["job"], "department": person["department"], **day_row(r["metrics"])})
    rows.sort(key=lambda r: (r["score"] is None, -(r["score"] or 0)))
    out = {"day": day.isoformat(), "employees": rows, "average": average(rows)}
    return {**out, "warning": PARTIAL_WARNING.format(n=partial)} if partial else out


async def audit(db, key: dict, tool: str, arguments: dict, user_message: str, ok: bool, error: str, duration_ms: int) -> None:
    """One row in ai.mcp_audit per MCP tool call or REST request."""
    await db.execute(
        "INSERT INTO ai.mcp_audit (key_id, business_id, tool, arguments, user_message, ok, error, duration_ms) "
        "VALUES (%s,%s,%s,%s::jsonb,%s,%s,%s,%s)",
        key["id"], key["business_id"], tool, json.dumps(arguments, default=str, ensure_ascii=False),
        str(user_message or "")[:4000], ok, error[:300], duration_ms,
    )
