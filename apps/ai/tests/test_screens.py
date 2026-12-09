"""Second screens (ticket 166): idle explained by what another display showed, the
report's `screens`, and the model's words about the secondary screen."""

from datetime import date, datetime
from zoneinfo import ZoneInfo

import pytest
from psycopg import errors as pg_errors

from bibo_ai import behavior as b
from bibo_ai.facts import day_facts, fetch_displays, idle_stretches, screens_summary
from bibo_ai.graph import build_context, screen_words, screens_report
from bibo_ai.scoring import compute
from bibo_ai.skills import SKILLS

TZ = ZoneInfo("Africa/Cairo")
DEV, INSTRUCTOR = SKILLS["developer"], SKILLS["instructor"]
LABELS = {
    ("app", "Code"): {"label": "core"},
    ("domain", "youtube.com"): {"label": "non_work"},
}


def app(name, title=""):
    return {"kind": "app", "name": name, "title": title, "path": "", "display": name}


def shown(name, seconds, index=1, title="", kind="app"):
    return {"kind": kind, "name": name, "title": title, "path": "", "display": name, "display_index": index,
            "is_primary": index == 0, "seconds": seconds}


def stretch(minutes, before, displays, after=(app("Code"),)):
    return {"start": 0, "end": minutes * 60, "seconds": minutes * 60, "hours": {15: minutes * 60}, "before": before,
            "after": list(after), "suspended_after": False, "displays": displays}


YOUTUBE = {"kind": "domain", "name": "youtube.com", "title": "", "path": "/watch", "display": "youtube.com"}


# ── classifying a stretch from the displays ────────────────────────────


def test_an_ai_agent_on_the_second_screen_explains_idle():
    # In front was YouTube (not a developer's passive tool), but screen 2 showed Claude
    # Code working in a terminal for the whole stretch.
    s = stretch(20, YOUTUBE, [shown("YouTube", 1200, index=0, kind="browser"), shown("iTerm2", 1200, title="✳ Claude Code")])
    assert b.judge_idle(s, LABELS, DEV) == ("attended", "", "iTerm2 (screen 2)")
    assert b.classify_idle(s, LABELS, DEV) == ("attended", "")


def test_a_passive_tool_shown_for_less_than_half_the_stretch_does_not_count():
    s = stretch(20, YOUTUBE, [shown("Claude", 500)])
    assert b.classify_idle(s, LABELS, DEV) == ("away", "not_passive")


def test_a_meetings_title_changing_still_adds_up_on_one_display():
    s = stretch(20, YOUTUBE, [shown("zoom.us", 500, title="Zoom Meeting"), shown("zoom.us", 400, title="Zoom Workplace")])
    assert b.judge_idle(s, LABELS, DEV)[0] == "attended"


def test_the_role_limit_applies_to_the_tool_on_screen():
    long_meeting = stretch(70, YOUTUBE, [shown("zoom.us", 4200, title="Zoom Meeting")])
    assert b.classify_idle(long_meeting, LABELS, DEV) == ("away", "too_long")  # meetings: 60 minutes
    assert b.classify_idle(long_meeting, LABELS, INSTRUCTOR)[0] == "attended"  # live sessions: 120


def test_the_return_rule_and_lock_screens_still_hold():
    meeting = [shown("zoom.us", 1200, title="Zoom Meeting")]
    assert b.classify_idle(stretch(20, YOUTUBE, meeting, after=()), LABELS, DEV) == ("away", "no_return")
    locked = meeting + [shown("loginwindow", 600, index=0, kind="lock")]
    assert b.classify_idle(stretch(20, YOUTUBE, locked), LABELS, DEV) == ("away", "not_passive")
    lock_before = {"kind": "lock", "name": "LockApp", "title": "", "path": "", "display": "LockApp"}
    assert b.classify_idle(stretch(20, lock_before, meeting), LABELS, DEV) == ("away", "locked")


def test_display_evidence_is_preferred_over_the_window_before_idle():
    # Code in front allows 30 minutes; the meeting on screen 2 allows 60 and names it.
    s = stretch(45, app("Code"), [shown("Code", 2700, index=0), shown("Microsoft Teams", 2700, title="Standup | Microsoft Teams")])
    assert b.judge_idle(s, LABELS, DEV) == ("attended", "", "Microsoft Teams (screen 2)")
    # Without display data the same stretch is too long for Code.
    assert b.classify_idle(dict(s, displays=None), LABELS, DEV) == ("away", "too_long")


def test_the_primary_display_is_named_without_a_screen_number():
    s = stretch(10, None, [shown("Claude", 600, index=0)])
    assert b.judge_idle(s, LABELS, DEV) == ("attended", "", "Claude")


def test_idle_split_credits_the_second_screen():
    stretches = [stretch(20, YOUTUBE, [shown("iTerm2", 1200)]), stretch(10, app("Code"), [])]
    split = b.idle_split({"idle_s": 1800, "idle_stretches": stretches}, LABELS, DEV)
    assert split["attended_s"] == 1800
    assert split["contexts"] == [{"context": "iTerm2 (screen 2)", "minutes": 20}, {"context": "Code", "minutes": 10}]


# ── from raw rows ──────────────────────────────────────────────────────

T0 = int(datetime(2026, 12, 8, 14, 0, tzinfo=TZ).timestamp())


def at(minute):
    return T0 + minute * 60


def display_row(start, minutes, index, app_name, title=None):
    return {"ts": at(start), "duration_s": minutes * 60, "display_index": index, "is_primary": index == 0,
            "app_name": app_name, "window_title": title}


# 14:00 — 14:20 Code active, 14:20 — 14:50 idle while a meeting runs on screen 2,
# 14:50 — 16:00 Code active again. Zoom stays open on screen 2 from 14:00 to 17:00.
STATES = [{"state": "active", "ts": at(0), "duration_s": 1200}, {"state": "idle", "ts": at(20), "duration_s": 1800},
          {"state": "active", "ts": at(50), "duration_s": 70 * 60}]
SAMPLES = [{"app_name": "Google Chrome", "window_title": "Lofi - YouTube", "ts": at(0), "duration_s": 1200},
           {"app_name": "Code", "window_title": "api.py", "ts": at(50), "duration_s": 70 * 60}]
VISITS = [{"url": "https://www.youtube.com/watch?v=1", "page_title": "Lofi", "ts": at(0), "duration_s": 1200}]
DISPLAYS = [display_row(0, 20, 0, "Google Chrome", "Lofi - YouTube"), display_row(20, 30, 0, "Google Chrome", "Lofi - YouTube"),
            display_row(50, 70, 0, "Code", "api.py"), display_row(0, 180, 1, "zoom.us", "Zoom Meeting"),
            display_row(0, 180, 1, "BiBoTracking")]  # the tracker is never a context


class RowsDB:
    def __init__(self, displays):
        self.displays = displays

    async def fetch(self, sql, *args):
        for table, rows in (("os_states", STATES), ("activity_samples", SAMPLES), ("browser_visits", VISITS),
                            ("display_samples", self.displays)):
            if f"FROM {table}" in sql:
                return rows
        return []

    async def fetchrow(self, sql, *args):
        if "keystroke_buckets" in sql:
            return {"keys": 100, "clicks": 10, "scrolls": 0, "mouse_px": 0}
        return {"at": None}


def test_stretches_carry_what_each_display_showed():
    (st,) = idle_stretches(STATES, SAMPLES, VISITS, TZ, DISPLAYS)
    assert [(d["display_index"], d["name"], d["seconds"]) for d in st["displays"]] == [(0, "Google Chrome", 1800), (1, "zoom.us", 1800)]
    assert st["displays"][0]["kind"] == "browser" and st["displays"][1]["title"] == "Zoom Meeting"
    # No display data at all (an older agent): None, and the old rule decides.
    assert idle_stretches(STATES, SAMPLES, VISITS, TZ)[0]["displays"] is None


async def test_a_day_with_a_meeting_on_the_second_screen():
    f = await day_facts(RowsDB(DISPLAYS), "b", "u", date(2026, 12, 8), TZ)
    split = b.idle_split(f, LABELS, DEV)
    assert split["attended_s"] == 1800 and split["contexts"] == [{"context": "zoom.us (screen 2)", "minutes": 30}]
    assert f["screens"]["count"] == 2
    assert screens_report(f) == {"count": 2, "secondary_top": [{"app": "zoom.us", "minutes": 180}]}
    assert screen_words(f) == ["a meeting was open on the second screen for most of the afternoon"]
    m = compute(f, LABELS, 6, "en", DEV, split)
    ctx, _ = build_context({"job": "Full Stack Developer", "department": "Full Stack Department"}, f, m, LABELS, DEV)
    assert ctx["screens"] == ["a meeting was open on the second screen for most of the afternoon"]
    assert ctx["attended_idle"]["in"] == ["zoom.us (screen 2)"]


async def test_without_display_data_nothing_changes():
    f = await day_facts(RowsDB([]), "b", "u", date(2026, 12, 8), TZ)
    assert b.idle_split(f, LABELS, DEV)["attended_s"] == 0  # YouTube in front: away
    assert screens_report(f) == {"count": 0, "secondary_top": []}
    assert screen_words(f) == []
    assert screens_report({}) == {"count": 0, "secondary_top": []}  # a stored day before ticket 166


def test_secondary_top_keeps_five_apps_and_skips_the_primary():
    rows = [display_row(i * 10, 10 - i, 1, f"App{i}") for i in range(7)] + [display_row(0, 300, 0, "Code")]
    s = screens_summary(rows, TZ)
    assert [e["app"] for e in s["secondary"]] == ["App0", "App1", "App2", "App3", "App4"]


@pytest.mark.parametrize("error", [pg_errors.UndefinedTable, pg_errors.InsufficientPrivilege])
async def test_a_missing_table_or_grant_reads_as_no_display_data(error):
    class Missing:
        async def fetch(self, sql, *args):
            raise error("display_samples")

    assert await fetch_displays(Missing(), ("b", "u", 0, 1)) == []
