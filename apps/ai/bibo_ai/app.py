"""ASGI entry point: `uvicorn bibo_ai.app:app`.

/healthz  liveness and configuration (no secrets)
/api/v1   plain HTTP endpoints (bearer key required; see rest.py)
/mcp      the MCP server (bearer key required)
"""

from __future__ import annotations

import contextlib
import logging

from starlette.applications import Starlette
from starlette.responses import JSONResponse
from starlette.routing import Mount, Route

from . import config
from .db import Database
from .mcp_server import mcp_app
from .rest import rest_app
from .service import Service

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

settings = config.load()
db = Database(settings.database_url)
service = Service(settings, db)
mcp_server, protected_mcp = mcp_app(service)
protected_rest = rest_app(service)


async def healthz(_request):
    try:
        await db.fetchrow("SELECT 1")
        database = "ok"
    except Exception:
        database = "down"
    return JSONResponse(
        {
            "status": "ok" if database == "ok" else "degraded",
            "database": database,
            "llm": settings.llm_enabled,
            "odoo": settings.odoo_enabled,
            "models": {"classify": settings.classify_model, "narrate": settings.narrate_model, "analyse": settings.analyse_model, "analyse_effort": settings.analyse_effort},
        },
        status_code=200 if database == "ok" else 503,
    )


@contextlib.asynccontextmanager
async def lifespan(_app):
    await db.open()
    async with mcp_server.session_manager.run():
        service.start()
        try:
            yield
        finally:
            await service.stop()
            await db.close()


# /api/v1 before the catch-all MCP mount, or MCP would swallow it.
app = Starlette(
    routes=[Route("/healthz", healthz), Mount("/api/v1", app=protected_rest), Mount("/", app=protected_mcp)],
    lifespan=lifespan,
)
