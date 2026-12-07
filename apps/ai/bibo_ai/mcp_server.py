"""MCP server: employee productivity for any MCP-capable chat agent.

Access: `Authorization: Bearer <key>`. Keys live hashed in `ai.mcp_keys` and
each one reaches exactly one business; every tool is scoped to it. A missing,
unknown or revoked key is refused before the MCP layer runs. Every call is
written to `ai.mcp_audit` with the message the person typed (`user_message`),
the same contract Qodo's MCP uses, so Qodo's gateway can forward these tools.
"""

from __future__ import annotations

import hashlib
import json
import time
from datetime import date, datetime, timedelta
from functools import wraps
from typing import Any

from mcp.server.mcpserver import Context, MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from starlette.responses import JSONResponse

from .db import Database
from .service import Service

INSTRUCTIONS = """BiBo productivity data for the employees of one company: who someone is (from Odoo HR: job, department, manager), what they are doing now, and how their day or a period went — hours, active and idle time, the apps and websites they used, and how much of that matches their job.

How to use it:
- Names can be Arabic or English ("عبد الرحمن" or "Abdelrahman"). Call bibo_find_employee first when a name could match several people, then pass the returned user_id.
- Every number comes from measured data. Quote the numbers as returned; do not estimate or recompute them.
- When you mention a score, also say what it is based on (the `basis` field), and that idle time includes calls and meetings away from the keyboard.
- Dates are YYYY-MM-DD in the company's time zone. Leave the date out for today.
- Pass `user_message`: the person's message that led to this call, word for word. It is kept in the audit log. (Qodo's gateway logs it on its side and does not forward it.)
"""

MAX_PERIOD_DAYS = 31


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


class AuthMiddleware:
    """Resolves the bearer key to a business before any MCP processing."""

    def __init__(self, app, db: Database) -> None:
        self.app, self.db = app, db

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        headers = dict(scope.get("headers") or [])
        auth = headers.get(b"authorization", b"").decode()
        token = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
        key = None
        if token:
            key = await self.db.fetchrow(
                "UPDATE ai.mcp_keys SET last_used_at=now() WHERE token_sha256=%s AND revoked_at IS NULL "
                "RETURNING id::text, business_id::text, name",
                token_hash(token),
            )
        if not key:
            response = JSONResponse({"error": "unauthorized"}, status_code=401, headers={"WWW-Authenticate": "Bearer"})
            return await response(scope, receive, send)
        scope.setdefault("state", {})["mcp_key"] = key
        return await self.app(scope, receive, send)


def build(service: Service) -> MCPServer:
    mcp = MCPServer(name="bibo-productivity", title="BiBo productivity", instructions=INSTRUCTIONS, version="1.0.0")
    db = service.db

    def caller(ctx: Context) -> dict:
        request = ctx.request_context.request
        key = getattr(getattr(request, "state", None), "mcp_key", None)
        if not key:
            raise ToolError("unauthorized")
        return key

    def audited(fn):
        @wraps(fn)
        async def wrapper(*args, **kwargs):
            ctx: Context = kwargs["ctx"]
            key = caller(ctx)
            started = time.monotonic()
            ok, error = True, ""
            try:
                return await fn(*args, key=key, **kwargs)
            except ToolError as exc:
                ok, error = False, str(exc)
                raise
            except Exception as exc:
                ok, error = False, type(exc).__name__
                raise ToolError("The request failed on the server. Try again shortly.") from exc
            finally:
                safe = {k: v for k, v in kwargs.items() if k not in ("ctx", "user_message")}
                await db.execute(
                    "INSERT INTO ai.mcp_audit (key_id, business_id, tool, arguments, user_message, ok, error, duration_ms) "
                    "VALUES (%s,%s,%s,%s::jsonb,%s,%s,%s,%s)",
                    key["id"], key["business_id"], fn.__name__, json.dumps(safe, default=str, ensure_ascii=False),
                    str(kwargs.get("user_message") or "")[:4000], ok, error[:300], int((time.monotonic() - started) * 1000),
                )

        # The MCP layer reads the signature; hide the injected `key` parameter.
        import inspect

        sig = inspect.signature(fn)
        wrapper.__signature__ = sig.replace(parameters=[p for p in sig.parameters.values() if p.name != "key"])
        return wrapper

    async def resolve(business_id: str, employee: str) -> dict:
        matches = await service.directory.find(business_id, employee)
        if not matches:
            raise ToolError(f"No employee matches {employee!r}. Try another spelling or call bibo_find_employee.")
        best = matches[0]
        if len(matches) > 1 and best.get("match", 1) < 1 and matches[1].get("match") == best.get("match"):
            options = "; ".join(f"{m['name']} ({m['job'] or 'no job'}, user_id={m['user_id']})" for m in matches[:5])
            raise ToolError(f"{employee!r} matches several people: {options}. Call again with the user_id.")
        return best

    def parse_day(value: str | None) -> date:
        if not value:
            return service.today()
        try:
            day = date.fromisoformat(value)
        except ValueError:
            raise ToolError("Dates must be YYYY-MM-DD.")
        if day > service.today():
            raise ToolError("That date is in the future.")
        return day

    @mcp.tool(description="Find employees by name (Arabic or English), email or username. Returns user_id, job, department, manager and when their computer was last seen.")
    @audited
    async def bibo_find_employee(query: str, ctx: Context, key: dict, user_message: str = "") -> dict:
        people = await service.directory.find(key["business_id"], query, limit=8)
        return {"matches": [_public(p) for p in people]}

    @mcp.tool(description="What an employee is doing right now: online or not, the app and window in front, the website open, and how many minutes ago each was seen.")
    @audited
    async def bibo_employee_now(employee: str, ctx: Context, key: dict, user_message: str = "") -> dict:
        person = await resolve(key["business_id"], employee)
        return {"employee": _public(person), "now": await service.now(key["business_id"], person["user_id"])}

    @mcp.tool(
        description=(
            "One employee's day: hours, first and last activity, active and idle time, focus on job-relevant apps and "
            "sites, a 0-100 score with its basis, the main apps and websites with their job relevance, hour by hour "
            "activity, and a written assessment against their job. date: YYYY-MM-DD, empty for today."
        )
    )
    @audited
    async def bibo_employee_day(employee: str, ctx: Context, key: dict, user_message: str = "", date: str | None = None, language: str | None = None) -> dict:
        person = await resolve(key["business_id"], employee)
        return await service.report(key["business_id"], person["user_id"], parse_day(date), _lang(language, service))

    @mcp.tool(description=f"One employee's trend over a period of up to {MAX_PERIOD_DAYS} days: the daily metrics for each day and the averages. Dates YYYY-MM-DD.")
    @audited
    async def bibo_employee_period(employee: str, start_date: str, end_date: str, ctx: Context, key: dict, user_message: str = "") -> dict:
        person = await resolve(key["business_id"], employee)
        start, end = parse_day(start_date), parse_day(end_date)
        if end < start:
            raise ToolError("end_date is before start_date.")
        if (end - start).days >= MAX_PERIOD_DAYS:
            raise ToolError(f"Choose at most {MAX_PERIOD_DAYS} days.")
        active = set(await service.active_days(key["business_id"], person["user_id"], start, end))
        days = []
        for i in range((end - start).days + 1):
            day = start + timedelta(days=i)
            if day not in active:
                continue
            r = await service.report(key["business_id"], person["user_id"], day, with_text=False)
            days.append({"day": day.isoformat(), **{k: r["metrics"][k] for k in _DAY_COLUMNS}})
        return {"employee": _public(person), "days": days, "average": _average(days), "days_without_activity": (end - start).days + 1 - len(days)}

    @mcp.tool(description="The whole team (or one department) on one day: each employee's hours, idle %, focus %, score and verdict, best first. date: YYYY-MM-DD, empty for today.")
    @audited
    async def bibo_team_day(ctx: Context, key: dict, user_message: str = "", date: str | None = None, department: str | None = None) -> dict:
        day = parse_day(date)
        rows = []
        for user_id in await service.active_users(key["business_id"], day):
            person = await service.directory.person(key["business_id"], user_id)
            if not person:
                continue
            if department and department.lower() not in (person["department_path"] + " " + person["department"]).lower():
                continue
            r = await service.report(key["business_id"], user_id, day, with_text=False)
            rows.append({"name": person["name"], "user_id": user_id, "job": person["job"], "department": person["department"], **{k: r["metrics"][k] for k in _DAY_COLUMNS}})
        rows.sort(key=lambda r: (r["score"] is None, -(r["score"] or 0)))
        return {"day": day.isoformat(), "employees": rows, "average": _average(rows)}

    return mcp


_DAY_COLUMNS = ("score", "verdict", "active_hours", "idle_hours", "idle_pct", "focus_pct", "core_pct", "first_activity", "last_activity", "core_hours", "non_work_hours")


def _average(rows: list[dict]) -> dict:
    out = {}
    for k in ("score", "active_hours", "idle_hours", "idle_pct", "focus_pct", "core_pct", "core_hours", "non_work_hours"):
        values = [r[k] for r in rows if r.get(k) is not None]
        out[k] = round(sum(values) / len(values), 2) if values else None
    return out


def _public(p: dict) -> dict:
    keys = ("user_id", "name", "name_ar", "job", "department", "department_path", "manager", "email", "last_seen", "match")
    return {k: p[k] for k in keys if k in p}


def _lang(value: str | None, service: Service) -> str:
    return value if value in ("ar", "en") else service.s.language


def mcp_app(service: Service):
    """The Starlette app serving MCP at /mcp, behind the key check."""
    server = build(service)
    app = server.streamable_http_app(streamable_http_path="/mcp", stateless_http=True, json_response=True, host="0.0.0.0")
    return server, AuthMiddleware(app, service.db)
