"""The measured facts of one employee-day, computed in SQL and plain Python.

Every number a person sees comes from here, never from a model.

Sources (BiBo's Go backend owns them; this service only reads):
- `os_states`: active / idle / suspended time, measured by the desktop agent.
- `activity_samples`: which app was in front, for how long, with its window title.
- `browser_visits`: which page was open in the browser, for how long.
- `keystroke_buckets`: per-minute counts of keys, clicks and scrolls (never which keys).
- `task_work_sessions`: time logged against BiBo tasks.

Browser time appears in `activity_samples` as the browser app; it is split by
website using `browser_visits`, and whatever is left is reported as browser time
with no known site.
"""

from __future__ import annotations

from collections import defaultdict
from datetime import date, datetime, time, timedelta
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

from .db import Database

BROWSERS = ("chrome", "safari", "firefox", "msedge", "edge", "brave", "opera", "vivaldi", "arc", "yandex", "chromium")
TOP_N = 25
TITLE_MAX = 90


def is_browser(app: str) -> bool:
    a = app.lower()
    return any(b in a for b in BROWSERS)


def domain_of(url: str) -> str:
    try:
        host = (urlsplit(url).hostname or "").lower()
    except ValueError:
        return ""
    return host[4:] if host.startswith("www.") else host


def day_window(day: date, tz: ZoneInfo) -> tuple[int, int]:
    start = datetime.combine(day, time.min, tzinfo=tz)
    end = start + timedelta(days=1)
    return int(start.timestamp()), int(end.timestamp())


def _clock(ts: int | None, tz: ZoneInfo) -> str | None:
    return datetime.fromtimestamp(ts, tz).strftime("%H:%M") if ts else None


def _short(text: str | None) -> str:
    text = " ".join((text or "").split())
    return text if len(text) <= TITLE_MAX else text[: TITLE_MAX - 1] + "…"


async def day_facts(db: Database, business_id: str, user_id: str, day: date, tz: ZoneInfo) -> dict:
    start, end = day_window(day, tz)
    args = (business_id, user_id, start, end)

    states = await db.fetch(
        "SELECT state, ts, duration_s FROM os_states WHERE business_id=%s AND user_id=%s AND ts>=%s AND ts<%s ORDER BY ts",
        *args,
    )
    samples = await db.fetch(
        "SELECT app_name, window_title, ts, duration_s FROM activity_samples "
        "WHERE business_id=%s AND user_id=%s AND ts>=%s AND ts<%s AND duration_s>0 ORDER BY ts",
        *args,
    )
    visits = await db.fetch(
        "SELECT url, page_title, ts, duration_s FROM browser_visits "
        "WHERE business_id=%s AND user_id=%s AND ts>=%s AND ts<%s AND duration_s>0 ORDER BY ts",
        *args,
    )
    inputs = await db.fetchrow(
        "SELECT coalesce(sum(count),0) AS keys, coalesce(sum(clicks),0) AS clicks, coalesce(sum(scrolls),0) AS scrolls "
        "FROM keystroke_buckets WHERE business_id=%s AND user_id=%s AND ts_bucket>=%s AND ts_bucket<%s",
        *args,
    )
    tasks = await db.fetch(
        "SELECT t.title, t.status, sum(extract(epoch FROM (coalesce(s.ended_at, now()) - s.started_at)))::bigint AS seconds "
        "FROM task_work_sessions s JOIN tasks t ON t.id=s.task_id "
        "WHERE s.business_id=%s AND s.employee_user_id=%s AND s.started_at>=to_timestamp(%s) AND s.started_at<to_timestamp(%s) "
        "GROUP BY t.title, t.status ORDER BY seconds DESC LIMIT 10",
        *args,
    )
    received = await db.fetchrow(
        "SELECT max(received_at) AS at FROM activity_samples WHERE business_id=%s AND user_id=%s AND ts>=%s AND ts<%s",
        *args,
    )

    state_s = defaultdict(int)
    for s in states:
        state_s[s["state"]] += int(s["duration_s"])

    apps: dict[str, dict] = {}
    hourly: dict[int, dict] = defaultdict(lambda: {"active_s": 0, "idle_s": 0, "apps": defaultdict(int), "domains": defaultdict(int)})
    browser_app_s = 0
    first_ts = last_ts = None
    for s in samples:
        name = (s["app_name"] or "").strip() or "Unknown"
        secs = int(s["duration_s"])
        a = apps.setdefault(name, {"name": name, "seconds": 0, "browser": is_browser(name), "titles": defaultdict(int)})
        a["seconds"] += secs
        if s["window_title"]:
            a["titles"][_short(s["window_title"])] += secs
        if a["browser"]:
            browser_app_s += secs
        hourly[datetime.fromtimestamp(s["ts"], tz).hour]["apps"][name] += secs
        first_ts = s["ts"] if first_ts is None else min(first_ts, s["ts"])
        last_ts = max(last_ts or 0, s["ts"] + secs)

    domains: dict[str, dict] = {}
    for v in visits:
        d = domain_of(v["url"])
        if not d:
            continue
        secs = int(v["duration_s"])
        e = domains.setdefault(d, {"domain": d, "seconds": 0, "titles": defaultdict(int)})
        e["seconds"] += secs
        if v["page_title"]:
            e["titles"][_short(v["page_title"])] += secs
        hourly[datetime.fromtimestamp(v["ts"], tz).hour]["domains"][d] += secs

    for s in states:
        h = hourly[datetime.fromtimestamp(s["ts"], tz).hour]
        if s["state"] == "active":
            h["active_s"] += int(s["duration_s"])
        elif s["state"] == "idle":
            h["idle_s"] += int(s["duration_s"])

    web_s = sum(d["seconds"] for d in domains.values())
    app_total_s = sum(a["seconds"] for a in apps.values())
    # Agents too old to report os_states still report foreground time.
    active_s = state_s["active"] or app_total_s

    def top_titles(titles: dict) -> list[str]:
        return [t for t, _ in sorted(titles.items(), key=lambda kv: -kv[1])[:3]]

    return {
        "day": day.isoformat(),
        "timezone": str(tz),
        "has_data": bool(samples or states),
        "first_activity": _clock(first_ts, tz),
        "last_activity": _clock(last_ts, tz),
        "span_s": (last_ts - first_ts) if first_ts and last_ts else 0,
        "active_s": active_s,
        "idle_s": state_s["idle"],
        "suspended_s": state_s["suspended"],
        "foreground_s": app_total_s,
        "web_s": web_s,
        "browser_unattributed_s": max(0, browser_app_s - web_s),
        "apps": [
            {"name": a["name"], "seconds": a["seconds"], "browser": a["browser"], "titles": top_titles(a["titles"])}
            for a in sorted(apps.values(), key=lambda a: -a["seconds"])[:TOP_N]
        ],
        "domains": [
            {"domain": d["domain"], "seconds": d["seconds"], "titles": top_titles(d["titles"])}
            for d in sorted(domains.values(), key=lambda d: -d["seconds"])[:TOP_N]
        ],
        "input": {k: int(inputs[k]) for k in ("keys", "clicks", "scrolls")} if inputs else {"keys": 0, "clicks": 0, "scrolls": 0},
        "hourly": [
            {
                "hour": hour,
                "active_s": h["active_s"],
                "idle_s": h["idle_s"],
                "top_app": max(h["apps"].items(), key=lambda kv: kv[1])[0] if h["apps"] else None,
                "top_domain": max(h["domains"].items(), key=lambda kv: kv[1])[0] if h["domains"] else None,
            }
            for hour, h in sorted(hourly.items())
        ],
        "tasks": [{"title": t["title"], "status": t["status"], "seconds": int(t["seconds"] or 0)} for t in tasks],
        "data_received_at": received["at"].isoformat() if received and received["at"] else None,
    }


async def current_activity(db: Database, business_id: str, user_id: str, tz: ZoneInfo) -> dict:
    """What the person is doing right now, from the newest samples and presence."""
    app = await db.fetchrow(
        "SELECT app_name, window_title, ts, duration_s FROM activity_samples WHERE business_id=%s AND user_id=%s ORDER BY ts DESC LIMIT 1",
        business_id,
        user_id,
    )
    visit = await db.fetchrow(
        "SELECT url, page_title, ts, duration_s FROM browser_visits WHERE business_id=%s AND user_id=%s ORDER BY ts DESC LIMIT 1",
        business_id,
        user_id,
    )
    state = await db.fetchrow(
        "SELECT state, ts, duration_s FROM os_states WHERE business_id=%s AND user_id=%s ORDER BY ts DESC LIMIT 1",
        business_id,
        user_id,
    )
    device = await db.fetchrow(
        "SELECT max(last_seen_at) AS seen, string_agg(DISTINCT coalesce(os,''), ', ') AS os FROM devices "
        "WHERE business_id=%s AND user_id=%s AND deleted_at IS NULL",
        business_id,
        user_id,
    )
    now = datetime.now(tz)

    def ago(ts: int | None) -> int | None:
        return int((now.timestamp() - ts) // 60) if ts else None

    seen = device["seen"] if device else None
    return {
        "now": now.strftime("%Y-%m-%d %H:%M"),
        "device_last_seen_minutes_ago": int((now - seen).total_seconds() // 60) if seen else None,
        "online": bool(seen and (now - seen).total_seconds() < 180),
        "last_state": state["state"] if state else None,
        "last_state_minutes_ago": ago(state["ts"] + state["duration_s"]) if state else None,
        "last_app": app["app_name"] if app else None,
        "last_window_title": _short(app["window_title"]) if app else None,
        "last_app_minutes_ago": ago(app["ts"] + app["duration_s"]) if app else None,
        "last_site": domain_of(visit["url"]) if visit else None,
        "last_page_title": _short(visit["page_title"]) if visit else None,
        "last_site_minutes_ago": ago(visit["ts"] + visit["duration_s"]) if visit else None,
    }
