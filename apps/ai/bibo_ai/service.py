"""Reports on demand and on a schedule.

- Today: built when asked, reused for 20 minutes.
- Past days: built once and kept (`final`); the scheduler finalises yesterday
  for everyone who was active, shortly after midnight.
- Odoo directory: refreshed every hour.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import date, datetime, timedelta

from .config import Settings
from .db import Database
from .directory import Directory
from .facts import current_activity, day_window
from .graph import DayAnalysis
from .llm import LLM

log = logging.getLogger(__name__)
TODAY_TTL = timedelta(minutes=20)


class Service:
    def __init__(self, settings: Settings, db: Database) -> None:
        self.s, self.db = settings, db
        self.llm = LLM(settings) if settings.llm_enabled else None
        self.directory = Directory(settings, db, self.llm)
        self.analysis = DayAnalysis(settings, db, self.directory, self.llm)
        self._locks: dict[tuple, asyncio.Lock] = {}
        self._task: asyncio.Task | None = None

    def today(self) -> date:
        return datetime.now(self.s.timezone).date()

    async def report(
        self, business_id: str, user_id: str, day: date, language: str | None = None, refresh: bool = False, with_text: bool = True
    ) -> dict:
        language = language or self.s.language
        final = day < self.today()
        key = (business_id, user_id, day, language)
        lock = self._locks.setdefault(key, asyncio.Lock())
        async with lock:  # two callers asking at once share one build
            if not refresh:
                row = await self.db.fetchrow(
                    "SELECT report, final, built_at FROM ai.daily_reports WHERE business_id=%s AND user_id=%s AND day=%s AND language=%s",
                    business_id, user_id, day, language,
                )
                fresh = row and (row["final"] or (not final and datetime.now(row["built_at"].tzinfo) - row["built_at"] < TODAY_TTL))
                # A table row built without text does not answer a request for the written assessment.
                text_ok = row and (not with_text or row["report"].get("analysis") or not self.llm
                                   or row["report"]["metrics"]["verdict"] == "insufficient_data")
                if fresh and text_ok:
                    return row["report"] | {"cached_at": row["built_at"].isoformat()}
            return await self.analysis.run(business_id, user_id, day, language, final, with_text)

    async def now(self, business_id: str, user_id: str) -> dict:
        return await current_activity(self.db, business_id, user_id, self.s.timezone)

    async def active_days(self, business_id: str, user_id: str, start: date, end: date) -> list[date]:
        s, _ = day_window(start, self.s.timezone)
        _, e = day_window(end, self.s.timezone)
        rows = await self.db.fetch(
            "SELECT DISTINCT (to_timestamp(ts) AT TIME ZONE %s)::date AS d FROM activity_samples "
            "WHERE business_id=%s AND user_id=%s AND ts>=%s AND ts<%s",
            str(self.s.timezone), business_id, user_id, s, e,
        )
        return [r["d"] for r in rows]

    async def active_users(self, business_id: str, day: date) -> list[str]:
        start, end = day_window(day, self.s.timezone)
        rows = await self.db.fetch(
            "SELECT DISTINCT user_id::text AS id FROM activity_samples WHERE business_id=%s AND ts>=%s AND ts<%s", business_id, start, end
        )
        return [r["id"] for r in rows]

    # ── scheduler ──────────────────────────────────────────────────────

    def start(self) -> None:
        if self.s.scheduler_enabled:
            self._task = asyncio.create_task(self._loop())

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()

    async def _loop(self) -> None:
        last_sync: datetime | None = None
        while True:
            try:
                now = datetime.now(self.s.timezone)
                if last_sync is None or now - last_sync > timedelta(hours=1):
                    log.info("directory sync: %s", await self.directory.sync())
                    last_sync = now
                if self.s.odoo_business_id and now.hour >= 1:
                    await self.finalise(self.s.odoo_business_id, now.date() - timedelta(days=1))
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("scheduler pass failed")
            await asyncio.sleep(600)

    async def finalise(self, business_id: str, day: date) -> int:
        """Build the final report of `day` for everyone active that day who has none."""
        users = await self.active_users(business_id, day)
        done = {
            r["user_id"]
            for r in await self.db.fetch(
                "SELECT user_id::text FROM ai.daily_reports WHERE business_id=%s AND day=%s AND final AND language=%s",
                business_id, day, self.s.language,
            )
        }
        built = 0
        for user_id in users:
            if user_id in done:
                continue
            try:
                await self.report(business_id, user_id, day, refresh=True)
                built += 1
            except Exception:
                log.exception("finalise %s %s failed", user_id, day)
        if built:
            log.info("finalised %d reports for %s", built, day)
        return built
