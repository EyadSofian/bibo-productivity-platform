"""What every model call cost, in tokens (ticket 160).

Each structured call records its token counts here, so the real cost per
report, per employee and per day can be read from the database instead of
estimated. Prices are not stored: they change, and tokens are the fact.
"""

from __future__ import annotations

import logging

from .db import Database

log = logging.getLogger(__name__)

SCHEMA = """
CREATE TABLE IF NOT EXISTS ai.llm_usage (
    id               bigserial PRIMARY KEY,
    at               timestamptz NOT NULL DEFAULT now(),
    purpose          text NOT NULL,
    model            text NOT NULL,
    input_tokens     integer NOT NULL DEFAULT 0,
    cached_tokens    integer NOT NULL DEFAULT 0,
    output_tokens    integer NOT NULL DEFAULT 0,
    reasoning_tokens integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS llm_usage_at ON ai.llm_usage (at);
"""


def counts(usage: dict | None) -> dict:
    """Token counts from a LangChain `usage_metadata` dict (missing → 0)."""
    usage = usage or {}
    details_in = usage.get("input_token_details") or {}
    details_out = usage.get("output_token_details") or {}
    return {
        "input_tokens": int(usage.get("input_tokens") or 0),
        "cached_tokens": int(details_in.get("cache_read") or 0),
        "output_tokens": int(usage.get("output_tokens") or 0),
        "reasoning_tokens": int(details_out.get("reasoning") or 0),
    }


class UsageLog:
    def __init__(self, db: Database) -> None:
        self.db = db
        self._ready = False

    async def record(self, purpose: str, model: str, usage: dict | None) -> None:
        c = counts(usage)
        try:
            if not self._ready:
                await self.db.execute(SCHEMA)
                self._ready = True
            await self.db.execute(
                "INSERT INTO ai.llm_usage (purpose, model, input_tokens, cached_tokens, output_tokens, reasoning_tokens) "
                "VALUES (%s,%s,%s,%s,%s,%s)",
                purpose, model, c["input_tokens"], c["cached_tokens"], c["output_tokens"], c["reasoning_tokens"],
            )
        except Exception:  # accounting must never break an analysis
            log.exception("could not record model usage")
