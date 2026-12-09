"""Employee profile: what the last two weeks of daily reports say about one person.

Built from `ai.daily_reports` only (final days, plus today when present), so it
costs no tracking queries. Every number is computed here; the model is called
once, to group the fortnight's inferred task titles into recurring themes, and
it answers with references (day, index) that code turns into days and minutes.
`behavior_baseline` is the medians of the fortnight's `behavior.metrics` (ticket 161).
`averages.idle_pct` is unexplained (away) idle and `engaged_hours` active plus attended
idle (ticket 165); a day stored before that has the plain no-input idle and no
engaged hours (its active hours stand in).
"""

from __future__ import annotations

import json
from collections import Counter
from datetime import date, datetime, timedelta
from statistics import median

from .behavior import MIN_DAYS, medians
from .config import Settings
from .db import Database
from .directory import Directory
from .llm import LLM

PROFILE_DAYS = 14
TREND_DAYS = 7
MAX_THEMES = 8
TOP_ITEMS = 10
EXAMPLES = 3


def pick_reports(rows: list[dict], language: str) -> list[tuple[date, dict]]:
    """One report per day, in the requested language when there is one, by day."""
    chosen: dict[date, dict] = {}
    for r in rows:
        if r["day"] not in chosen or r["language"] == language:
            chosen[r["day"]] = r
    return [(d, chosen[d]["report"]) for d in sorted(chosen)]


def _minutes(clock: str) -> int:
    h, m = clock.split(":")
    return int(h) * 60 + int(m)


def median_clock(values: list[str | None]) -> str | None:
    mins = [_minutes(v) for v in values if v]
    if not mins:
        return None
    m = round(median(mins))
    return f"{m // 60:02d}:{m % 60:02d}"


def _mean(values: list, digits: int | None) -> float | int | None:
    values = [v for v in values if v is not None]
    if not values:
        return None
    return round(sum(values) / len(values), digits) if digits else round(sum(values) / len(values))


def _top(reports: list[dict], field: str, key: str) -> list[dict]:
    totals: dict[str, dict] = {}
    for r in reports:
        for row in r.get(field) or []:
            t = totals.setdefault(row[key], {key: row[key], "minutes": 0, "days": 0, "label": None})
            t["minutes"] += row.get("minutes") or 0
            t["days"] += 1
            t["label"] = row.get("label") or t["label"]  # the latest label wins
    return sorted(totals.values(), key=lambda t: -t["minutes"])[:TOP_ITEMS]


def summarise(person: dict, reports: list[tuple[date, dict]], today: date) -> dict:
    """Every measured part of the profile (no model)."""
    with_data = [(d, r) for d, r in reports if (r.get("metrics") or {}).get("first_activity")]
    metrics = [r["metrics"] for _, r in with_data]
    since = today - timedelta(days=PROFILE_DAYS - 1)
    trend_since = today - timedelta(days=TREND_DAYS - 1)
    return {
        "employee": {k: person.get(k) for k in ("user_id", "name", "name_ar", "job", "department", "department_path", "manager")},
        "period": {"from": since.isoformat(), "to": today.isoformat(), "days": PROFILE_DAYS},
        "days_with_data": len(with_data),
        "typical_day": {
            "first_activity": median_clock([m.get("first_activity") for m in metrics]),
            "last_activity": median_clock([m.get("last_activity") for m in metrics]),
        },
        "averages": {
            "active_hours": _mean([m.get("active_hours") for m in metrics], 2),
            "engaged_hours": _mean([m.get("engaged_hours", m.get("active_hours")) for m in metrics], 2),
            "idle_pct": _mean([m.get("idle_pct") for m in metrics], None),
            "focus_pct": _mean([m.get("focus_pct") for m in metrics], None),
            "score": _mean([m.get("score") for m in metrics], None),
        },
        "behavior_baseline": behavior_baseline([r for _, r in reports]),
        "top_apps": _top([r for _, r in with_data], "apps", "name"),
        "top_sites": _top([r for _, r in with_data], "sites", "domain"),
        "trend": [
            {"day": d.isoformat(), "score": m.get("score"), "verdict": m.get("verdict"), "active_hours": m.get("active_hours")}
            for d, r in with_data
            if d >= trend_since
            for m in [r["metrics"]]
        ],
    }


def behavior_baseline(reports: list[dict]) -> dict | None:
    """The medians of the days' behavior metrics (`behavior.METRIC_KEYS`) with the
    number of days, or None under MIN_DAYS days with behavior."""
    rows = [m for r in reports if isinstance(m := (r.get("behavior") or {}).get("metrics"), dict)]
    return {"days": len(rows), **medians(rows)} if len(rows) >= MIN_DAYS else None


def tasks_by_day(reports: list[tuple[date, dict]]) -> dict[str, list[dict]]:
    """The inferred tasks of each day that has any: {day: [{title, minutes, relation}]}."""
    out = {}
    for d, r in reports:
        tasks = ((r.get("work") or {}).get("tasks")) or []
        if tasks:
            out[d.isoformat()] = [{"title": t["title"], "minutes": t.get("minutes") or 0, "relation": t.get("relation")} for t in tasks]
    return out


def count_themes(themes: list[dict], by_day: dict[str, list[dict]]) -> list[dict]:
    """Themes as the model named them, counted from the tasks they cite.

    A reference to a day or index that does not exist is dropped, as is a
    reference an earlier theme already claimed; a theme left with none is dropped.
    """
    claimed: set[tuple[str, int]] = set()
    out = []
    for th in themes[:MAX_THEMES]:
        refs = []
        for ref in th.get("source_refs") or []:
            key = (str(ref.get("day")), ref.get("index"))
            tasks = by_day.get(key[0])
            if not tasks or not isinstance(key[1], int) or not 0 <= key[1] < len(tasks) or key in claimed:
                continue
            claimed.add(key)
            refs.append(key)
        if not refs:
            continue
        items = [by_day[d][i] for d, i in refs]
        relations = Counter(t["relation"] for t in items if t.get("relation"))
        out.append(
            {
                "theme": th["theme"].strip(),
                "detail": th.get("detail", "").strip(),
                "days": len({d for d, _ in refs}),
                "minutes": sum(t["minutes"] for t in items),
                "relation": relations.most_common(1)[0][0] if relations else "unclear",
                "examples": list(dict.fromkeys(t["title"] for t in items))[:EXAMPLES],
            }
        )
    out.sort(key=lambda t: (-t["days"], -t["minutes"]))
    return out


class ProfileBuilder:
    def __init__(self, settings: Settings, db: Database, directory: Directory, llm: LLM | None) -> None:
        self.s, self.db, self.dir, self.llm = settings, db, directory, llm

    async def build(self, business_id: str, user_id: str, language: str) -> dict:
        person = await self.dir.person(business_id, user_id)
        if person is None:
            raise LookupError("employee not found in this business")
        today = datetime.now(self.s.timezone).date()
        rows = await self.db.fetch(
            "SELECT day, language, report FROM ai.daily_reports WHERE business_id=%s AND user_id=%s "
            "AND day>=%s AND day<=%s AND (final OR day=%s) ORDER BY day",
            business_id, user_id, today - timedelta(days=PROFILE_DAYS - 1), today, today,
        )
        reports = pick_reports(rows, language)
        profile = summarise(person, reports, today)
        by_day = tasks_by_day(reports)
        themes: list[dict] | None = []
        if by_day and self.llm:
            days = [{"day": d, "tasks": [{"index": i, "title": t["title"]} for i, t in enumerate(tasks)]} for d, tasks in by_day.items()]
            result = await self.llm.group_themes(person["job"], person["department_path"] or person["department"], days, language)
            themes = count_themes([t.model_dump() for t in result.themes], by_day)
        elif by_day:
            themes = None  # no model configured: the themes cannot be named
        profile["recurring_work"] = themes
        profile["language"] = language
        profile["built_at"] = datetime.now(self.s.timezone).isoformat(timespec="seconds")
        await self.db.execute(
            "INSERT INTO ai.employee_profiles (business_id, user_id, language, profile, built_at) VALUES (%s,%s,%s,%s::jsonb,now()) "
            "ON CONFLICT (business_id, user_id, language) DO UPDATE SET profile=EXCLUDED.profile, built_at=now()",
            business_id, user_id, language, json.dumps(profile, ensure_ascii=False, default=str),
        )
        return profile
