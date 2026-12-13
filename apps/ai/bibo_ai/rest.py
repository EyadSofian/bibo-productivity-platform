"""Plain HTTP access to the same answers as the MCP tools, under /api/v1.

Same bearer key (`AuthMiddleware`), same business scoping, same audit table (tool
name prefixed "rest:"), and the same functions (`shared`) as MCP, so the two
cannot drift.

    GET /employees?q=
    GET /employees/{employee}/now
    GET /employees/{employee}/day?date=YYYY-MM-DD&language=ar|en&refresh=0|1
    GET /employees/{employee}/profile?language=ar|en&refresh=0|1
    GET /team/day?date=YYYY-MM-DD&department=

The day answer carries `behavior` (how the day was worked for the role, against
peers and the person's usual days; ticket 161) and `work.tasks[].evidence` with
each item's kind, minutes, first/last and, for sites, the URL of its longest visit.
`idle_pct`/`idle_hours` (day and team) are unexplained idle, time away from the work
tools; `attended_idle_hours` is low-input work in the job's own tools and
`engaged_hours` = active + background work + attended idle (tickets 165, 168);
`background_work_hours` is work that ran without input (AI agents, builds, renders,
calls, voice control), counted in full.

`employee` is a user_id or a name (URL-encoded). Errors are JSON `{error}`:
400 bad input, 401 no key, 404 no match, 409 several matches.
An optional `user_message` query parameter is kept in the audit log.
"""

from __future__ import annotations

import json
import logging
import time
from typing import Any

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from . import shared
from .mcp_server import AuthMiddleware
from .shared import UserError

log = logging.getLogger(__name__)


class JSON(JSONResponse):
    def render(self, content: Any) -> bytes:
        return json.dumps(content, ensure_ascii=False, default=str, separators=(",", ":")).encode("utf-8")


def _flag(value: str | None) -> bool:
    return (value or "").strip().lower() in ("1", "true", "yes")


def rest_app(service) -> AuthMiddleware:
    def endpoint(name: str, run):
        async def handler(request: Request):
            key = request.state.mcp_key
            q = request.query_params
            arguments = {**request.path_params, **{k: v for k, v in q.items() if k != "user_message"}}
            started = time.monotonic()
            ok, error = True, ""
            try:
                return JSON(await run(key["business_id"], request.path_params, q))
            except UserError as exc:
                ok, error = False, str(exc)
                return JSON({"error": str(exc)}, status_code=exc.status)
            except Exception as exc:
                ok, error = False, type(exc).__name__
                log.exception("rest %s failed", name)
                return JSON({"error": "The request failed on the server. Try again shortly."}, status_code=500)
            finally:
                await shared.audit(
                    service.db, key, "rest:" + name, arguments, q.get("user_message", ""), ok, error,
                    int((time.monotonic() - started) * 1000),
                )

        return handler

    async def find(biz, path, q):
        query = (q.get("q") or "").strip()
        if not query:
            raise UserError("Pass a name, email or username as ?q=.")
        return await shared.find(service, biz, query)

    async def now(biz, path, q):
        return await shared.employee_now(service, biz, path["employee"])

    async def day(biz, path, q):
        return await shared.employee_day(service, biz, path["employee"], q.get("date"), q.get("language"), _flag(q.get("refresh")))

    async def profile(biz, path, q):
        return await shared.employee_profile(service, biz, path["employee"], q.get("language"), _flag(q.get("refresh")))

    async def team(biz, path, q):
        return await shared.team_day(service, biz, q.get("date"), q.get("department") or None)

    app = Starlette(
        routes=[
            Route("/employees", endpoint("find_employee", find)),
            Route("/employees/{employee}/now", endpoint("employee_now", now)),
            Route("/employees/{employee}/day", endpoint("employee_day", day)),
            Route("/employees/{employee}/profile", endpoint("employee_profile", profile)),
            Route("/team/day", endpoint("team_day", team)),
        ]
    )
    return AuthMiddleware(app, service.db)
