"""The measured facts of one employee-day, computed in SQL and plain Python.

Every number a person sees comes from here, never from a model.

Sources (BiBo's Go backend owns them; this service only reads):
- `os_states`: active / idle / suspended time, measured by the desktop agent.
- `activity_samples`: which app was in front, for how long, with its window title.
- `browser_visits`: which page was open in the browser, for how long.
- `keystroke_buckets`: per-minute counts of keys, clicks, scrolls and mouse distance (never which keys).
- `task_work_sessions`: time logged against BiBo tasks.

Browser time appears in `activity_samples` as the browser app; it is split by
website using `browser_visits`, and whatever is left is reported as browser time
with no known site.

`evidence` (`build_evidence`) lists the day's distinct windows and pages with
cleaned, redacted titles; the model infers tasks from it by citing item ids.
A site item carries `url`: the full URL of its longest visit, unmodified, so the
dashboard can match it to that page's screenshot (it is never sent to a model).

`timeline` (`foreground_timeline`) is what was in front, second by second, as
[start, end, kind, name] segments (`behavior.py` reads it): app windows from
`activity_samples` (which only records active time), browser time split into the
sites of `browser_visits`.

`idle_stretches` (ticket 165) joins the day's `os_states` idle intervals into
stretches and gives each the foreground context just before it (what was in front
when input stopped: the agent records nothing while idle) and the contexts of the
first minutes after it, so `behavior.idle_split` can tell attended low-input work
(watching an AI agent, a lesson, a meeting) from time away. os_states only has
active / idle / suspended: a locked screen is idle, and is seen only as a lock or
login screen in front around the stretch.

`display_samples` (ticket 166): what EACH monitor showed (the topmost window of
every display, sampled every minute and when input stops, merged into stretches;
display_index 0 is the primary). Each idle stretch carries `displays`: what the
screens showed during it, with the overlap in seconds, so a meeting, a lesson or
an AI agent left running on the second screen can explain the stretch. `screens`
summarises the day's monitors and what the secondary ones showed. A database
without the table (or a role without the grant) reads as no display data.

`background_samples` (ticket 168): known work processes that used the CPU (an AI
agent such as Claude Code or Codex, a build or test run, a render, a call, voice
control), sampled every 30 s by the agent and merged per (kind, process) into
stretches. Each idle stretch carries `background_s` (the idle seconds at least one of
them overlapped: real work running without input), the per-process overlap, and the
longest part of the stretch none of them covered. A database without the table (or a
role without the grant) reads as no background data.
"""

from __future__ import annotations

import re
from bisect import bisect_left, bisect_right
from collections import defaultdict
from datetime import date, datetime, time, timedelta
from urllib.parse import unquote, urlsplit
from zoneinfo import ZoneInfo

from psycopg import errors as pg_errors

from .db import Database

BROWSERS = ("chrome", "safari", "firefox", "msedge", "edge", "brave", "opera", "vivaldi", "arc", "yandex", "chromium")
TOP_N = 25
TITLE_MAX = 90

# Evidence: the distinct things (a window, a page) the person spent time on.
EVIDENCE_MIN_S = 30
EVIDENCE_MAX = 80
EVIDENCE_TITLE_MAX = 120

_ZERO_WIDTH = re.compile("[\u200b-\u200f\u2060\ufeff]")
_BROWSER_SUFFIX = re.compile(
    r"\s+[-\u2013\u2014|]\s+(?:google chrome|chromium|mozilla firefox|firefox|microsoft edge|brave|opera|safari|"
    r"vivaldi|yandex(?: browser)?)(?:\s+[-\u2013\u2014]\s+[^-\u2013\u2014]{1,40})?\s*$",
    re.IGNORECASE,
)
_UNREAD = re.compile(r"^\(\d+\+?\)\s*")
# Edge: "Page title and 3 more pages - Profile - Microsoft Edge"
_MORE_PAGES = re.compile(r"\s+and \d+ more pages?(?=\s+[-\u2013\u2014]|$)", re.IGNORECASE)
_EMAIL = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+")
_LONG_NUMBER = re.compile(r"\d{7,}")
# A download's Content-Disposition leaking into a PDF viewer's title:
# "report.pdf-filename*=UTF-8''report%20final.pdf" → "report.pdf".
_FILENAME_PARAM = re.compile(r"[\s;,\-]*\bfilename\*?=\S*", re.IGNORECASE)
_PERCENT_RUN = re.compile(r"(?:%[0-9A-Fa-f]{2})+")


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


def _redact(text: str) -> str:
    return _LONG_NUMBER.sub("[number]", _EMAIL.sub("[email]", text))


def _decode_percent(m: re.Match) -> str:
    """A run of URL-encoded bytes as the text it encodes, or a space when it is not text."""
    try:
        text = unquote(m.group(0), errors="strict")
    except UnicodeDecodeError:
        return " "
    return text if text.isprintable() else " "


def strip_url_junk(text: str) -> str:
    """Drops `filename*=` parameters and decodes URL-encoded runs ("%20", "%D9%85…")."""
    return _PERCENT_RUN.sub(_decode_percent, _FILENAME_PARAM.sub("", text))


# Edge/Chrome put the browser profile name before the browser's own name.
_PROFILE_SUFFIX = re.compile(r"\s+[-–—]\s+(Personal|Work|Profile \d+|Default|شخصي|العمل)$", re.IGNORECASE)


def clean_title(text: str | None) -> str:
    """A window or page title fit to show a model or a manager.

    Drops the browser's name, an unread counter, `filename*=` parameters and
    URL-encoded runs (decoded when they are text), and redacts e-mail addresses
    and long digit runs (phone, account and order numbers).
    """
    text = " ".join(strip_url_junk(_ZERO_WIDTH.sub("", text or "")).split())
    text = _BROWSER_SUFFIX.sub("", text)
    text = _PROFILE_SUFFIX.sub("", text)
    text = _MORE_PAGES.sub("", _UNREAD.sub("", text))
    text = " ".join(_redact(text).split())
    return text if len(text) <= EVIDENCE_TITLE_MAX else text[: EVIDENCE_TITLE_MAX - 1] + "…"


def url_path(url: str) -> str | None:
    """The first two path segments of a URL, without query or fragment: '/spreadsheets/d'."""
    try:
        path = urlsplit(url).path
    except ValueError:
        return None
    parts = [p for p in unquote(path).split("/") if p][:2]
    return _redact("/" + "/".join(parts))[:80] if parts else None


_PLACEHOLDER = re.compile(r"\[(?:number|email)\]", re.IGNORECASE)
_LONG_TOKEN = re.compile(r"[^\s\"'«»()\[\]،,]{41,}")
_EXTENSION = re.compile(r"\.[A-Za-z0-9]{2,5}$")
_EMPTY_BRACKETS = re.compile(r"\(\s*\)|\[\s*\]|«\s*»|\"\s*\"")
_SPACE_BEFORE_PUNCT = re.compile(r"\s+([.,;:!?،؛])")
_REPEATED_SEPARATORS = re.compile(r"(?:\s*[-–—|]\s*){2,}")
PROSE_NAME_MAX = 40


def _human_name(token: str) -> str:
    """A raw file or path name as a short readable name:
    "ATC_EM_Revit_Architecture_5775_5776_8_.pdf" → "ATC EM Revit Architecture"."""
    if "://" in token or token.lower().startswith("www."):
        return domain_of(token if "://" in token else "https://" + token)
    words = [w for w in re.split(r"[_\-.+/\\=&?]+", _EXTENSION.sub("", token)) if w and not w.isdigit()]
    out = ""
    for w in words:
        if len(out) + len(w) + 1 > PROSE_NAME_MAX:
            break
        out = f"{out} {w}".strip()
    return out


def clean_prose(text: str | None) -> str:
    """Model-written text fit to show a manager: no `filename*=` parameters, URL-encoded
    runs, e-mail addresses or long digit runs (dropped, with any "[number]"/"[email]"
    placeholder), and no raw file names or URLs over 40 characters (made a short name)."""
    text = _redact(strip_url_junk(_ZERO_WIDTH.sub("", text or "")))
    text = _PLACEHOLDER.sub("", text)
    text = _LONG_TOKEN.sub(lambda m: _human_name(m.group(0)), text)
    text = _EMPTY_BRACKETS.sub("", text)
    text = _REPEATED_SEPARATORS.sub(" - ", text)
    text = _SPACE_BEFORE_PUNCT.sub(r"\1", " ".join(text.split()))
    return text.strip(" -–—|,;:")


NOT_EVIDENCE = (
    "bebo productivity", "bibotracking", "employeetrack", "ctracking",
    "lockapp", "loginwindow", "screensaver",
)


def build_evidence(samples: list[dict], visits: list[dict], tz: ZoneInfo) -> list[dict]:
    """Distinct work items of a day, biggest first.

    samples: activity_samples rows {app_name, window_title, ts, duration_s}
    visits:  browser_visits rows {url, page_title, ts, duration_s}

    A site item's `url` is the URL of its longest visit, as stored; None for apps.

    Web pages come from `visits`; app windows from the samples of non-browser
    apps. Browser windows are used only when the day has no visits at all (an
    agent without the browser extension), titled by the window.
    """
    items: dict[tuple[str, str, str], dict] = {}

    def add(kind: str, source: str, title: str, path: str | None, ts: int, secs: int, url: str | None = None) -> None:
        # The tracker itself and lock/login screens say nothing about the work.
        if any(s in f"{source} {title}".lower() for s in NOT_EVIDENCE):
            return
        e = items.setdefault(
            (kind, source, title),
            {"kind": kind, "source": source, "title": title, "paths": defaultdict(int), "seconds": 0, "start": ts, "end": ts + secs,
             "url": None, "url_s": 0},
        )
        e["seconds"] += secs
        e["start"], e["end"] = min(e["start"], ts), max(e["end"], ts + secs)
        if path:
            e["paths"][path] += secs
        if url and secs > e["url_s"]:  # the longest single visit
            e["url"], e["url_s"] = url, secs

    use_browser_windows = not any(int(v["duration_s"] or 0) > 0 and domain_of(v["url"] or "") for v in visits)
    for s in samples:
        secs = int(s["duration_s"] or 0)
        if secs <= 0:
            continue
        app = (s["app_name"] or "").strip() or "Unknown"
        if is_browser(app) and not use_browser_windows:
            continue
        add("app", app, clean_title(s["window_title"]), None, int(s["ts"]), secs)
    for v in visits:
        secs = int(v["duration_s"] or 0)
        d = domain_of(v["url"] or "")
        if secs <= 0 or not d:
            continue
        add("site", d, clean_title(v["page_title"]), url_path(v["url"]), int(v["ts"]), secs, v["url"])

    kept = sorted((e for e in items.values() if e["seconds"] >= EVIDENCE_MIN_S), key=lambda e: (-e["seconds"], e["start"]))
    return [
        {
            "id": i,
            "kind": e["kind"],
            "source": e["source"],
            "title": e["title"],
            "path": max(e["paths"].items(), key=lambda kv: kv[1])[0] if e["paths"] else None,
            "seconds": e["seconds"],
            "first": _clock(e["start"], tz),
            "last": _clock(e["end"], tz),
            "url": e["url"],
        }
        for i, e in enumerate(kept[:EVIDENCE_MAX], start=1)
    ]


# Segments of the same thing this close together are one segment.
TIMELINE_JOIN_S = 1
# Idle intervals this close together are one idle stretch.
IDLE_JOIN_S = 5


def foreground_timeline(samples: list[dict], visits: list[dict]) -> list[list]:
    """What was in front, as [start, end, kind, name] segments in time order.

    kind: "app" (a non-browser app, or a browser on a day with no visits),
    "domain" (browser time inside a visit to that site) or "browser" (browser time no
    visit covers). The tracker and lock/login screens are left out: they are time
    away, not work. Adjacent segments of the same thing are joined.
    """
    sites = sorted(
        (int(v["ts"]), int(v["ts"]) + int(v["duration_s"]), d)
        for v in visits
        if int(v["duration_s"] or 0) > 0 and (d := domain_of(v["url"] or ""))
    )
    starts = [s[0] for s in sites]
    longest = max((e - b for b, e, _ in sites), default=0)
    out: list[list] = []

    def put(start: int, end: int, kind: str, name: str) -> None:
        if end <= start:
            return
        if out and out[-1][2] == kind and out[-1][3] == name and start - out[-1][1] <= TIMELINE_JOIN_S:
            out[-1][1] = max(out[-1][1], end)
        else:
            out.append([start, end, kind, name])

    for s in sorted(samples, key=lambda s: int(s["ts"])):
        secs = int(s["duration_s"] or 0)
        app = (s["app_name"] or "").strip() or "Unknown"
        if secs <= 0 or any(x in app.lower() for x in NOT_EVIDENCE):
            continue
        start, end = int(s["ts"]), int(s["ts"]) + secs
        if not (sites and is_browser(app)):
            put(start, end, "app", app)
            continue
        cursor = start
        for b, e, d in sites[bisect_left(starts, start - longest) : bisect_left(starts, end)]:
            a, z = max(b, cursor), min(e, end)
            if z <= a:
                continue
            put(cursor, a, "browser", app)
            put(a, z, "domain", d)
            cursor = z
        put(cursor, end, "browser", app)
    return out


def idle_runs(states: list[dict]) -> list[dict]:
    """Consecutive idle intervals (gaps up to IDLE_JOIN_S) as stretches, in time order:
    {start, end, seconds, parts: [(ts, seconds)], next_state}. Any other state ends a
    stretch; `next_state` is the state that followed it (None at the end of the data)."""
    runs: list[dict] = []
    current: dict | None = None
    for s in sorted(states, key=lambda s: int(s["ts"])):
        ts, secs = int(s["ts"]), int(s["duration_s"])
        if s["state"] != "idle":
            if current is not None:
                current["next_state"] = s["state"] if ts - current["end"] <= IDLE_JOIN_S else None
                current = None
            continue
        if current is not None and ts - current["end"] <= IDLE_JOIN_S:
            current["end"] = max(current["end"], ts + secs)
            current["seconds"] += secs
            current["parts"].append((ts, secs))
        else:
            current = {"start": ts, "end": ts + secs, "seconds": secs, "parts": [(ts, secs)], "next_state": None}
            runs.append(current)
    return runs


def longest_idle_s(states: list[dict]) -> int:
    """The longest stretch of consecutive idle intervals, in seconds."""
    return max((r["seconds"] for r in idle_runs(states)), default=0)


# Lock and login screens: in front around an idle stretch, they mean the screen was locked.
LOCK_SURFACES = ("lockapp", "loginwindow", "logonui", "screensaver")
TRACKER_APPS = ("bebo productivity", "bibotracking", "employeetrack", "ctracking")
# The context of an idle stretch: what was in front at most this long before it.
IDLE_CONTEXT_S = 120
# Where the person came back to: what was in front this long after it.
IDLE_RETURN_S = 300
IDLE_SLACK_S = 5
AFTER_MAX = 6


def context_segments(samples: list[dict], visits: list[dict]) -> list[tuple]:
    """What was in front, with titles, as (start, end, kind, name, title, path) in time
    order. kind: "app", "domain" (browser time inside a visit; title = page title, path
    = the URL's first two segments), "browser" (browser time no visit covers; title =
    window title) or "lock" (a lock or login screen). The tracker is left out."""
    sites = sorted(
        (int(v["ts"]), int(v["ts"]) + int(v["duration_s"]), d, v.get("page_title") or "", url_path(v["url"] or "") or "")
        for v in visits
        if int(v["duration_s"] or 0) > 0 and (d := domain_of(v["url"] or ""))
    )
    starts = [s[0] for s in sites]
    longest = max((e - b for b, e, *_ in sites), default=0)
    out: list[tuple] = []
    for s in sorted(samples, key=lambda s: int(s["ts"])):
        secs = int(s["duration_s"] or 0)
        app = (s["app_name"] or "").strip() or "Unknown"
        low = app.lower()
        if secs <= 0 or any(x in low for x in TRACKER_APPS):
            continue
        start, end, title = int(s["ts"]), int(s["ts"]) + secs, s.get("window_title") or ""
        if any(x in low for x in LOCK_SURFACES):
            out.append((start, end, "lock", app, "", ""))
            continue
        if not (sites and is_browser(app)):
            out.append((start, end, "app", app, title, ""))
            continue
        cursor = start
        for b, e, d, page, path in sites[bisect_left(starts, start - longest) : bisect_left(starts, end)]:
            a, z = max(b, cursor), min(e, end)
            if z <= a:
                continue
            if a > cursor:
                out.append((cursor, a, "browser", app, title, ""))
            out.append((a, z, "domain", d, page, path))
            cursor = z
        if end > cursor:
            out.append((cursor, end, "browser", app, title, ""))
    return out


def _context(seg: tuple) -> dict:
    start, end, kind, name, title, path = seg
    shown = name if kind in ("app", "domain", "lock") else (clean_title(title)[:40] or name)
    return {"kind": kind, "name": name, "title": clean_title(title), "path": path, "display": shown}


def display_context(row: dict) -> dict | None:
    """One display sample as an idle context, like `_context` makes them: kind "lock"
    (a lock or login screen), "browser" (a browser window: judged by its title, there
    is no visit to name the site) or "app". None for the tracker itself."""
    app = (row.get("app_name") or "").strip() or "Unknown"
    low = app.lower()
    if any(x in low for x in TRACKER_APPS):
        return None
    title = row.get("window_title") or ""
    if any(x in low for x in LOCK_SURFACES):
        kind = "lock"
    elif is_browser(app):
        kind = "browser"
    else:
        kind = "app"
    return _context((0, 0, kind, app, title, ""))


def stretch_displays(displays: list[dict], start: int, end: int) -> list[dict]:
    """What the screens showed during [start, end): one entry per (display, context) with
    the seconds it overlapped the stretch, biggest first."""
    acc: dict[tuple, dict] = {}
    for row in displays:
        a, z = max(start, int(row["ts"])), min(end, int(row["ts"]) + int(row["duration_s"] or 0))
        if z <= a or (ctx := display_context(row)) is None:
            continue
        key = (int(row["display_index"]), ctx["kind"], ctx["name"], ctx["title"])
        e = acc.setdefault(key, {**ctx, "display_index": key[0], "is_primary": bool(row["is_primary"]), "seconds": 0})
        e["seconds"] += z - a
    return sorted(acc.values(), key=lambda e: (-e["seconds"], e["display_index"]))


SCREENS_TOP = 5


def screens_summary(displays: list[dict], tz: ZoneInfo) -> dict:
    """The day's monitors: {count (distinct displays seen; 0 = no display data),
    secondary: [{display_index, app, title, seconds, by_hour: {hour: seconds}}] (what the
    non-primary displays showed, top SCREENS_TOP by time; title = its longest title)}."""
    indexes = {int(r["display_index"]) for r in displays}
    acc: dict[tuple, dict] = {}
    for row in displays:
        if row["is_primary"] or (ctx := display_context(row)) is None or ctx["kind"] == "lock":
            continue
        secs = int(row["duration_s"] or 0)
        e = acc.setdefault((int(row["display_index"]), ctx["name"]), {
            "display_index": int(row["display_index"]), "app": ctx["name"], "titles": defaultdict(int), "seconds": 0,
            "by_hour": defaultdict(int)})
        e["seconds"] += secs
        e["titles"][ctx["title"]] += secs
        e["by_hour"][datetime.fromtimestamp(int(row["ts"]), tz).hour] += secs
    top = sorted(acc.values(), key=lambda e: (-e["seconds"], e["display_index"], e["app"]))[:SCREENS_TOP]
    return {
        "count": len(indexes),
        "secondary": [
            {"display_index": e["display_index"], "app": e["app"], "title": max(e["titles"].items(), key=lambda kv: kv[1])[0],
             "seconds": e["seconds"], "by_hour": dict(e["by_hour"])}
            for e in top
        ],
    }


async def fetch_displays(db: Database, args: tuple) -> list[dict]:
    """The day's display samples; none when the table does not exist yet or the AI role
    has no grant on it (an older backend, or grants.sql not run)."""
    try:
        return await db.fetch(
            "SELECT ts, duration_s, display_index, is_primary, app_name, window_title, device_id::text FROM display_samples "
            "WHERE business_id=%s AND user_id=%s AND ts>=%s AND ts<%s AND duration_s>0 ORDER BY ts, display_index",
            *args,
        )
    except (pg_errors.UndefinedTable, pg_errors.InsufficientPrivilege):
        return []


# Background work that counts as work while input is low (ticket 168): every kind the
# agent records. A kind outside this list (from a newer agent) is ignored.
BACKGROUND_KINDS = ("ai_agent", "dev", "render", "call", "voice")


async def fetch_background(db: Database, args: tuple) -> list[dict]:
    """The day's background-work samples; none when the table does not exist yet or the
    AI role has no grant on it (an older backend, or grants.sql not run)."""
    try:
        return await db.fetch(
            "SELECT ts, duration_s, kind, process, cpu_pct, device_id::text FROM background_samples "
            "WHERE business_id=%s AND user_id=%s AND ts>=%s AND ts<%s AND duration_s>0 ORDER BY ts",
            *args,
        )
    except (pg_errors.UndefinedTable, pg_errors.InsufficientPrivilege):
        return []


def merge_intervals(intervals) -> list[tuple[int, int]]:
    """[start, end) intervals as a sorted union without overlaps."""
    out: list[list[int]] = []
    for a, z in sorted((int(a), int(z)) for a, z in intervals if z > a):
        if out and a <= out[-1][1]:
            out[-1][1] = max(out[-1][1], z)
        else:
            out.append([a, z])
    return [(a, z) for a, z in out]


def _overlap(intervals: list[tuple[int, int]], start: int, end: int) -> int:
    return sum(max(0, min(z, end) - max(a, start)) for a, z in intervals)


def stretch_background(background: list[dict], parts: list[tuple[int, int]], tz: ZoneInfo) -> dict:
    """How much of an idle stretch background work covered.

    parts: the stretch's idle intervals as (ts, seconds). Returns {seconds (idle seconds
    at least one work process overlapped), by_hour (those seconds by the hour each idle
    interval began, like `hourly`), processes: [{process, kind, seconds}] (each
    process's own overlap, biggest first), longest_uncovered_s (the longest idle run no
    process covered)}."""
    rows = [r for r in background if r["kind"] in BACKGROUND_KINDS]
    covered = merge_intervals((int(r["ts"]), int(r["ts"]) + int(r["duration_s"] or 0)) for r in rows)
    by_hour: dict[int, int] = defaultdict(int)
    longest_uncovered = 0
    for ts, secs in parts:
        start, end = int(ts), int(ts) + int(secs)
        hit = _overlap(covered, start, end)
        if hit:
            by_hour[datetime.fromtimestamp(start, tz).hour] += hit
        cursor = start
        for a, z in covered:
            if z <= cursor or a >= end:
                continue
            longest_uncovered = max(longest_uncovered, min(a, end) - cursor)
            cursor = max(cursor, z)
        longest_uncovered = max(longest_uncovered, end - cursor)
    per: dict[tuple[str, str], list] = defaultdict(list)
    for r in rows:
        per[(r["process"], r["kind"])].append((int(r["ts"]), int(r["ts"]) + int(r["duration_s"] or 0)))
    processes = []
    for (process, kind), spans in per.items():
        own = merge_intervals(spans)
        secs = sum(_overlap(own, int(ts), int(ts) + int(s)) for ts, s in parts)
        if secs > 0:
            processes.append({"process": process, "kind": kind, "seconds": secs})
    processes.sort(key=lambda e: (-e["seconds"], e["process"]))
    return {"seconds": sum(by_hour.values()), "by_hour": dict(by_hour), "processes": processes,
            "longest_uncovered_s": max(0, longest_uncovered)}


def idle_stretches(
    states: list[dict], samples: list[dict], visits: list[dict], tz: ZoneInfo, displays: list[dict] | None = None,
    background: list[dict] | None = None,
) -> list[dict]:
    """The day's idle stretches with their context, for `behavior.idle_split`:

    {start, end, seconds, hours: {hour: idle seconds}, before, after, suspended_after}
    before: the context in front when the stretch began (the last one that began by
    then and ended at most IDLE_CONTEXT_S before it), or None. after: the contexts that
    came to the front in the IDLE_RETURN_S after it, in order (at most AFTER_MAX).
    suspended_after: the computer went to sleep (or the agent stopped) right after it.
    displays: what the screens showed during it (`stretch_displays`), or None when the
    day has no display samples at all (an agent older than ticket 166).
    background_s, background_hours, background, longest_uncovered_s (ticket 168,
    `stretch_background`): the idle seconds known work processes covered, by hour, per
    process, and the longest idle run they did not cover; 0 / {} / [] / the whole
    stretch when the day has no background samples.
    Seconds per hour follow `hourly` (each interval counts in the hour it began)."""
    segments = context_segments(samples, visits)
    starts = [s[0] for s in segments]
    out = []
    for run in idle_runs(states):
        i = bisect_right(starts, run["start"] + IDLE_SLACK_S) - 1
        before = segments[i] if i >= 0 and segments[i][1] >= run["start"] - IDLE_CONTEXT_S else None
        j = bisect_left(starts, run["end"] - IDLE_SLACK_S)
        after = []
        while j < len(segments) and segments[j][0] <= run["end"] + IDLE_RETURN_S and len(after) < AFTER_MAX:
            after.append(_context(segments[j]))
            j += 1
        hours: dict[int, int] = defaultdict(int)
        for ts, secs in run["parts"]:
            hours[datetime.fromtimestamp(ts, tz).hour] += secs
        bg = stretch_background(background, run["parts"], tz) if background else None
        out.append({
            "start": run["start"], "end": run["end"], "seconds": run["seconds"], "hours": dict(hours),
            "before": _context(before) if before else None, "after": after,
            "suspended_after": run["next_state"] == "suspended",
            "displays": stretch_displays(displays, run["start"], run["end"]) if displays else None,
            "background_s": min(bg["seconds"], run["seconds"]) if bg else 0,
            "background_hours": bg["by_hour"] if bg else {},
            "background": bg["processes"] if bg else [],
            "longest_uncovered_s": bg["longest_uncovered_s"] if bg else run["seconds"],
        })
    return out


async def day_facts(
    db: Database, business_id: str, user_id: str, day: date, tz: ZoneInfo, *, include_device_context: bool = False,
) -> dict:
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
        "SELECT coalesce(sum(count),0) AS keys, coalesce(sum(clicks),0) AS clicks, coalesce(sum(scrolls),0) AS scrolls, "
        "coalesce(sum(mouse_px),0) AS mouse_px "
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
    displays = await fetch_displays(db, args)
    background = await fetch_background(db, args)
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
        # Time the computer was on and unlocked: active plus idle.
        "on_s": active_s + state_s["idle"],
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
        "input": {k: int(inputs[k] if inputs else 0) for k in ("keys", "clicks", "scrolls", "mouse_px")},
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
        "evidence": build_evidence(samples, visits, tz),
        "timeline": foreground_timeline(samples, visits),
        "longest_idle_s": longest_idle_s(states),
        "idle_stretches": idle_stretches(states, samples, visits, tz, displays, background),
        "screens": screens_summary(displays, tz),
        **({"device_context": {"displays": displays, "background": background}} if include_device_context else {}),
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
