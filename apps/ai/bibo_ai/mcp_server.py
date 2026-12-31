"""MCP server: employee productivity for any MCP-capable chat agent.

Access: `Authorization: Bearer <key>`. Keys live hashed in `ai.mcp_keys` and
each one reaches exactly one business; every tool is scoped to it. A missing,
unknown or revoked key is refused before the MCP layer runs. Every call is
written to `ai.mcp_audit` with the message the person typed (`user_message`),
the same contract Qodo's MCP uses, so Qodo's gateway can forward these tools.
"""

from __future__ import annotations

import hashlib
import inspect
import logging
import time
from functools import wraps

from mcp.server.mcpserver import Context, MCPServer
from mcp.server.mcpserver.exceptions import ToolError
from starlette.responses import JSONResponse

from . import shared
from .db import Database
from .recap import employee_recap_evidence
from .service import Service
from .shared import MAX_PERIOD_DAYS, UserError

log = logging.getLogger(__name__)

INSTRUCTIONS = """BiBo productivity data for the employees of one company: who someone is (from Odoo HR: job, department, manager), what they are doing now, how their day or a period went — hours, active and idle time, keystrokes and clicks, the apps and websites they used, how much of that matches their job, and the tasks they worked on as inferred from window and page titles — and a two-week profile of each person.

How to use it:
- Names can be Arabic or English ("عبد الرحمن" or "Abdelrahman"). Call bibo_find_employee first when a name could match several people, then pass the returned user_id.
- Every number comes from measured data. Quote the numbers as returned; do not estimate or recompute them.
- When you mention a score, also say what it is based on (the `basis` field).
- `idle_pct` / `idle_hours` are UNEXPLAINED idle: time away from the job's work tools, not raw no-input time. Low-input time spent in the job's own tools (watching an AI agent or a build, reviewing a lesson, a meeting, a call) is `attended_idle_hours` and counts as work (`engaged_hours` = active + attended idle). The plain no-input figures are `raw_idle_hours` / `raw_idle_pct`. Never call attended idle "idle".
- `background_work_hours` is work that ran while input was low, measured from CPU use: an AI agent (Claude Code, Codex, OpenCode…), a build or tests, a render, a call, voice control. It counts as work in full, with no time limit (`engaged_hours` = active + background work + attended idle); `background_contexts` names the processes. Never call it idle.
- Inferred tasks are readings of window and page titles, not logged facts: mention their `confidence`, and quote the `evidence` titles when asked how a task was inferred.
- A `warning` in bibo_team_day, or `ai_error` in a day report, means the AI provider was down (no_credits = its account ran out). The device data is fine: pass the warning on and never say tracking stopped.
- Dates are YYYY-MM-DD in the company's time zone. Leave the date out for today.
- Pass `user_message`: the person's message that led to this call, word for word. It is kept in the audit log. (Qodo's gateway logs it on its side and does not forward it.)
"""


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
            except UserError as exc:
                ok, error = False, str(exc)
                raise ToolError(str(exc)) from exc
            except Exception as exc:
                ok, error = False, type(exc).__name__
                log.exception("mcp %s failed", fn.__name__)
                raise ToolError("The request failed on the server. Try again shortly.") from exc
            finally:
                safe = {k: v for k, v in kwargs.items() if k not in ("ctx", "user_message")}
                await shared.audit(
                    db, key, fn.__name__, safe, str(kwargs.get("user_message") or ""), ok, error, int((time.monotonic() - started) * 1000)
                )

        # The MCP layer reads the signature; hide the injected `key` parameter.
        sig = inspect.signature(fn)
        wrapper.__signature__ = sig.replace(parameters=[p for p in sig.parameters.values() if p.name != "key"])
        return wrapper

    @mcp.tool(description="Find employees by name (Arabic or English), email or username. Returns user_id, job, department, manager and when their computer was last seen.")
    @audited
    async def bibo_find_employee(query: str, ctx: Context, key: dict, user_message: str = "") -> dict:
        return await shared.find(service, key["business_id"], query)

    @mcp.tool(description="What an employee is doing right now: online or not, the app and window in front, the website open, and how many minutes ago each was seen.")
    @audited
    async def bibo_employee_now(employee: str, ctx: Context, key: dict, user_message: str = "") -> dict:
        return await shared.employee_now(service, key["business_id"], employee)

    @mcp.tool(
        description=(
            "One employee's day: work hours (first and last activity, time on the computer, active time, engaged_hours = active + "
            "attended idle, idle_pct/idle_hours = unexplained idle away from the work tools, raw_idle_* = all no-input time, "
            "attended_idle_hours with its top tools in attended_idle_contexts), keystrokes, "
            "mouse clicks, scrolls and mouse distance, the apps and websites used with their job relevance, hour by hour "
            "activity, a 0-100 score with its basis, and a written assessment. Also the TASKS the person worked on, inferred "
            "from window and page titles (each with minutes, first/last time, relation to the job, confidence and the evidence "
            "titles it rests on), which AI assistants they used and for what topics, what their job is expected to work on, "
            "and whether the day's work matches it (`work`). `evidence` lists the main windows and pages. `behavior` analyses how "
            "the day was worked for this role: start/end, focus blocks and deep work, app/site switching per hour (raw; moving between the job's own "
            "tools is normal) and interruptions per hour (breaks out of work to chat or non-work), communication "
            "vs production vs non-work share, longest unexplained idle, attended idle minutes, peak hour, a pattern (deep_focus, communicator, fragmented, steady, "
            "light_day, mixed), the medians of peers in the same role and of the person's own last 14 days, and short "
            "role-aware insights (behavior, not character; idle is not proof of slacking). date: YYYY-MM-DD, empty for today."
        )
    )
    @audited
    async def bibo_employee_day(employee: str, ctx: Context, key: dict, user_message: str = "", date: str | None = None, language: str | None = None) -> dict:
        return await shared.employee_day(service, key["business_id"], employee, date, language)

    @mcp.tool(description=(
        "Measured evidence for a daily recap video script: active and no-input totals, timestamped idle "
        "periods and classification reason, app and site usage, redacted page paths and logged task "
        "sessions. Screen evidence is a dashboard lookup reference. date: YYYY-MM-DD, empty for today."
    ))
    @audited
    async def bibo_employee_recap_evidence(employee: str, ctx: Context, key: dict, user_message: str = "", date: str | None = None) -> dict:
        return await employee_recap_evidence(service, key["business_id"], employee, date)

    @mcp.tool(
        description=(
            "An employee's profile over the last 14 days: who they are, their typical start and end time, average active "
            "and engaged hours, unexplained idle % (time away from work tools), focus % and score, the apps and websites they use most, the recurring kinds of work they do "
            "(themes with days and minutes), their usual work behavior (`behavior_baseline`: medians of focus, switching, "
            "communication share and more), and the score of each of the last 7 days. Rebuilt daily; refresh=true rebuilds now."
        )
    )
    @audited
    async def bibo_employee_profile(employee: str, ctx: Context, key: dict, user_message: str = "", language: str | None = None, refresh: bool = False) -> dict:
        return await shared.employee_profile(service, key["business_id"], employee, language, refresh)

    @mcp.tool(description=(
            f"One employee's trend over a period of up to {MAX_PERIOD_DAYS} days: the daily metrics for each day (score, verdict, "
            "active, engaged and attended-idle hours, idle_pct = unexplained idle away from the work tools, focus, core) and "
            "the averages. Dates YYYY-MM-DD."
        ))
    @audited
    async def bibo_employee_period(employee: str, start_date: str, end_date: str, ctx: Context, key: dict, user_message: str = "") -> dict:
        return await shared.employee_period(service, key["business_id"], employee, start_date, end_date)

    @mcp.tool(description=(
            "The whole team (or one department) on one day: each employee's active, engaged (active + attended idle) and "
            "attended-idle hours, idle % (unexplained idle: time away from the work tools, not raw no-input time), focus %, "
            "score and verdict, best first. date: YYYY-MM-DD, empty for today."
        ))
    @audited
    async def bibo_team_day(ctx: Context, key: dict, user_message: str = "", date: str | None = None, department: str | None = None) -> dict:
        return await shared.team_day(service, key["business_id"], date, department)

    return mcp


def mcp_app(service: Service):
    """The Starlette app serving MCP at /mcp, behind the key check."""
    server = build(service)
    app = server.streamable_http_app(streamable_http_path="/mcp", stateless_http=True, json_response=True, host="0.0.0.0")
    return server, AuthMiddleware(app, service.db)
