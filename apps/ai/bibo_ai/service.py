"""Reports and profiles on demand and on a schedule, so a question is answered from stored work.

- Today: refreshed by the scheduler about every 2 hours; reused until then. Between 08:00 and 23:00 the
  scheduler also rebuilds (with text) today's report of everyone active, every
  AI_TODAY_REFRESH_MINUTES, skipping anyone with no new data since their last build.
- Past days: built once and kept (`final`); the scheduler finalises yesterday
  for everyone who was active, shortly after midnight.
- Profiles: built from the last 14 reports; kept 24 h when asked, rebuilt by the
  scheduler after yesterday is finalised for anyone whose profile is over 20 h old.
- Odoo directory: refreshed every hour.
- Attendance and time off: every 5 minutes, on its own loop so a long analysis never delays a punch.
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
from .hr import HR
from .llm import LLM
from .usage import UsageLog
from .profiles import PROFILE_DAYS, ProfileBuilder

log = logging.getLogger(__name__)
# Today's stored report is reused until the scheduler's next refresh is due, so
# frequent callers (agents polling the API) never trigger extra model calls.
# `refresh=True` still rebuilds on demand.
PROFILE_TTL = timedelta(hours=24)
PROFILE_REBUILD_AFTER = "20 hours"
DAY_START_HOUR, DAY_END_HOUR = 8, 23
HR_SYNC_SECONDS = 300


def has_text(report: dict) -> bool:
    """Whether a stored report already carries the written analysis and the inferred work
    (or needs none: too little data for a model call)."""
    if "work" not in report or report.get("ai_error"):  # built before tasks were inferred, or during an AI outage
        return False
    return bool(report.get("analysis")) or (report.get("metrics") or {}).get("verdict") == "insufficient_data"


def today_needs_rebuild(stored: dict | None, latest_received_at: str | None) -> bool:
    """The scheduler's rule for today: rebuild unless the stored report already has its
    text and was built from the newest data the person's agent has sent."""
    if stored is None or not has_text(stored):
        return True
    return stored.get("data_received_at") != latest_received_at


def today_refresh_due(now: datetime, last: datetime | None, every_minutes: int) -> bool:
    if not DAY_START_HOUR <= now.hour < DAY_END_HOUR:
        return False
    return last is None or now - last >= timedelta(minutes=every_minutes)


class Service:
    def __init__(self, settings: Settings, db: Database) -> None:
        self.s, self.db = settings, db
        self.llm = LLM(settings) if settings.llm_enabled else None
        if self.llm:
            self.llm.sink = UsageLog(db).record
        self.directory = Directory(settings, db, self.llm)
        self.analysis = DayAnalysis(settings, db, self.directory, self.llm)
        self.profiles = ProfileBuilder(settings, db, self.directory, self.llm)
        self._locks: dict[tuple, asyncio.Lock] = {}
        self.hr = HR(settings, db, self.directory.odoo) if self.directory.odoo else None
        self._task: asyncio.Task | None = None
        self._hr_task: asyncio.Task | None = None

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
                fresh = row and (row["final"] or (not final and datetime.now(row["built_at"].tzinfo) - row["built_at"] < timedelta(minutes=self.s.today_refresh_minutes)))
                # A table row built without text does not answer a request for the written assessment.
                text_ok = row and (not with_text or not self.llm or has_text(row["report"]))
                # Built during an AI outage: good enough until the model answers again.
                partial = row and row["report"].get("ai_error") and self.llm and self.llm.available
                if fresh and text_ok and not partial:
                    return row["report"] | {"cached_at": row["built_at"].isoformat()}
            return await self.analysis.run(business_id, user_id, day, language, final, with_text)

    async def profile(self, business_id: str, user_id: str, language: str | None = None, refresh: bool = False) -> dict:
        language = language or self.s.language
        lock = self._locks.setdefault(("profile", business_id, user_id, language), asyncio.Lock())
        async with lock:
            if not refresh:
                row = await self.db.fetchrow(
                    "SELECT profile, built_at FROM ai.employee_profiles WHERE business_id=%s AND user_id=%s AND language=%s",
                    business_id, user_id, language,
                )
                if row and datetime.now(row["built_at"].tzinfo) - row["built_at"] < PROFILE_TTL:
                    return row["profile"] | {"cached_at": row["built_at"].isoformat()}
            return await self.profiles.build(business_id, user_id, language)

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
            if self.hr:
                self._hr_task = asyncio.create_task(self._hr_loop())

    async def stop(self) -> None:
        for task in (self._task, self._hr_task):
            if task:
                task.cancel()

    async def _hr_loop(self) -> None:
        assert self.hr
        while True:
            await self._job("hr sync", self.hr.sync())
            await asyncio.sleep(HR_SYNC_SECONDS)

    async def _loop(self) -> None:
        last_sync: datetime | None = None
        last_today: datetime | None = None
        biz = self.s.odoo_business_id
        while True:
            now = datetime.now(self.s.timezone)
            # Each job is guarded on its own: one failing never stops the others or the loop.
            if last_sync is None or now - last_sync > timedelta(hours=1):
                last_sync = now
                await self._job("directory sync", self.directory.sync())
            if biz and now.hour >= 1:
                await self._job("finalise", self.finalise(biz, now.date() - timedelta(days=1)))
                await self._job("profiles", self.refresh_profiles(biz))
            if biz and today_refresh_due(now, last_today, self.s.today_refresh_minutes):
                last_today = now
                await self._job("today refresh", self.refresh_today(biz))
            await asyncio.sleep(600)

    async def _job(self, name: str, coro) -> None:
        try:
            result = await coro
            if result:
                log.info("%s: %s", name, result)
        except asyncio.CancelledError:
            raise
        except Exception:
            log.exception("scheduler job %s failed", name)

    async def refresh_today(self, business_id: str) -> dict:
        """Rebuild, with text, today's report of everyone active today whose data changed."""
        day = self.today()
        start, end = day_window(day, self.s.timezone)
        latest = await self.db.fetch(
            "SELECT user_id::text AS id, max(received_at) AS at FROM activity_samples "
            "WHERE business_id=%s AND ts>=%s AND ts<%s GROUP BY user_id",
            business_id, start, end,
        )
        stored = {
            r["id"]: r["report"]
            for r in await self.db.fetch(
                "SELECT user_id::text AS id, report FROM ai.daily_reports WHERE business_id=%s AND day=%s AND language=%s",
                business_id, day, self.s.language,
            )
        }
        counts = {"built": 0, "skipped": 0, "failed": 0}
        for r in latest:  # one at a time: bounded load on the database and the model
            at = r["at"].isoformat() if r["at"] else None
            if not today_needs_rebuild(stored.get(r["id"]), at):
                counts["skipped"] += 1
                continue
            try:
                await self.report(business_id, r["id"], day, refresh=True)
                counts["built"] += 1
            except Exception:
                counts["failed"] += 1
                log.exception("today refresh %s failed", r["id"])
        return counts

    async def refresh_profiles(self, business_id: str) -> dict:
        """Rebuild the profile of everyone with a recent report whose profile is over 20 h old."""
        since = self.today() - timedelta(days=PROFILE_DAYS - 1)
        rows = await self.db.fetch(
            "SELECT DISTINCT r.user_id::text AS id FROM ai.daily_reports r WHERE r.business_id=%s AND r.day>=%s "
            "AND NOT EXISTS (SELECT 1 FROM ai.employee_profiles p WHERE p.business_id=r.business_id AND p.user_id=r.user_id "
            "AND p.language=%s AND p.built_at > now() - %s::interval)",
            business_id, since, self.s.language, PROFILE_REBUILD_AFTER,
        )
        counts = {"built": 0, "failed": 0}
        for r in rows:
            try:
                await self.profile(business_id, r["id"], refresh=True)
                counts["built"] += 1
            except Exception as exc:
                counts["failed"] += 1
                if type(exc) is LookupError:  # no longer a member of the business
                    log.warning("profile %s skipped: %s", r["id"], exc)
                else:
                    log.exception("profile %s failed", r["id"])
        return counts if rows else {}

    async def finalise(self, business_id: str, day: date) -> int:
        """Build the final report of `day` for everyone active that day who has none
        (or, with a model configured, whose final report has no text: built for a table)."""
        users = await self.active_users(business_id, day)
        done = {
            r["user_id"]
            for r in await self.db.fetch(
                "SELECT user_id::text FROM ai.daily_reports WHERE business_id=%s AND day=%s AND final AND language=%s "
                "AND (NOT %s OR (report ? 'work' AND NOT report ? 'ai_error' AND (report->'analysis' <> 'null'::jsonb "
                "OR report->'metrics'->>'verdict' = 'insufficient_data')))",
                business_id, day, self.s.language, self.llm is not None,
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
