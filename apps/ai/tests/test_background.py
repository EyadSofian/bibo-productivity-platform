"""Background work (ticket 168): idle time a known work process covered (an AI agent, a
build, a render, a call, voice control) is work, in full, with no time cap; only the
rest of a stretch goes through the attended / away rules."""

from datetime import date, datetime
from zoneinfo import ZoneInfo

import pytest
from psycopg import errors as pg_errors

from bibo_ai import behavior as b
from bibo_ai.facts import day_facts, fetch_background, idle_stretches, merge_intervals, stretch_background
from bibo_ai.graph import background_words, build_context, engaged_idle_by_hour, hours_words
from bibo_ai.scoring import compute
from bibo_ai.skills import SKILLS

TZ = ZoneInfo("Africa/Cairo")
DEV, GENERAL, OPERATION = SKILLS["developer"], SKILLS["general"], SKILLS["operation"]
LABELS = {
    ("app", "Code"): {"label": "core"},
    ("app", "iTerm2"): {"label": "core"},
    ("domain", "youtube.com"): {"label": "non_work"},
}
T0 = int(datetime(2026, 12, 8, 9, 0, tzinfo=TZ).timestamp())


def at(minute):
    return T0 + minute * 60


def bg(start, minutes, process="Claude Code", kind="ai_agent", cpu=6.0):
    return {"ts": at(start), "duration_s": minutes * 60, "kind": kind, "process": process, "cpu_pct": cpu}


def app(name, title=""):
    return {"kind": "app", "name": name, "title": title, "path": "", "display": name}


YOUTUBE = {"kind": "domain", "name": "youtube.com", "title": "", "path": "/watch", "display": "youtube.com"}
LOCK = {"kind": "lock", "name": "LockApp", "title": "", "path": "", "display": "LockApp"}


def stretch(minutes, before, covered_min=0, processes=(), after=(app("Code"),), uncovered_min=None):
    secs = minutes * 60
    return {"start": at(0), "end": at(minutes), "seconds": secs, "hours": {9: secs}, "before": before,
            "after": list(after), "suspended_after": False, "displays": None,
            "background_s": covered_min * 60, "background_hours": {9: covered_min * 60} if covered_min else {},
            "background": [{"process": p, "kind": k, "seconds": s * 60} for p, k, s in processes],
            "longest_uncovered_s": (minutes - covered_min if uncovered_min is None else uncovered_min) * 60}


# ── covering idle stretches ─────────────────────────────────────────────


def test_intervals_merge_into_a_union():
    assert merge_intervals([(10, 20), (15, 30), (40, 50), (50, 55), (60, 60)]) == [(10, 30), (40, 55)]


def test_stretch_background_counts_the_union_per_hour_and_per_process():
    # Idle 09:00-12:00 in two intervals; Claude Code 09:00-11:30, a build 10:00-10:20
    # (inside Claude's time: the union does not double count).
    parts = [(at(0), 90 * 60), (at(90), 90 * 60)]
    rows = [bg(0, 150), bg(60, 20, "Rust build", "dev", 180.0), bg(0, 30, "Steam", "game")]
    got = stretch_background(rows, parts, TZ)
    assert got["seconds"] == 150 * 60
    assert got["by_hour"] == {9: 90 * 60, 10: 60 * 60}  # each idle interval counts in the hour it began
    assert got["processes"] == [{"process": "Claude Code", "kind": "ai_agent", "seconds": 150 * 60},
                                {"process": "Rust build", "kind": "dev", "seconds": 20 * 60}]
    assert got["longest_uncovered_s"] == 30 * 60  # 11:30-12:00; an unknown kind covers nothing


def test_stretches_carry_their_background_and_none_without_data():
    states = [{"state": "active", "ts": at(0), "duration_s": 600}, {"state": "idle", "ts": at(10), "duration_s": 3600},
              {"state": "active", "ts": at(70), "duration_s": 600}]
    (st,) = idle_stretches(states, [], [], TZ, None, [bg(0, 40)])
    assert st["background_s"] == 30 * 60 and st["longest_uncovered_s"] == 30 * 60
    assert st["background"] == [{"process": "Claude Code", "kind": "ai_agent", "seconds": 1800}]
    (st,) = idle_stretches(states, [], [], TZ)
    assert (st["background_s"], st["background"], st["longest_uncovered_s"]) == (0, [], 3600)


# ── the rule: background work first, in full, no cap ───────────────────


def test_an_agent_running_all_afternoon_is_work_with_no_cap_for_any_role():
    # Three hours without input, YouTube in front, no return: by the old rules all away.
    s = stretch(180, YOUTUBE, covered_min=180, processes=[("Claude Code", "ai_agent", 180)], after=())
    for skill in (DEV, GENERAL, OPERATION):
        split = b.idle_split({"idle_s": 180 * 60, "idle_stretches": [s]}, LABELS, skill)
        assert (split["background_s"], split["attended_s"], split["away_s"]) == (180 * 60, 0, 0)
        assert split["background_contexts"] == [{"process": "Claude Code", "kind": "ai_agent", "minutes": 180}]
        assert split["longest_away_s"] == 0


def test_a_lock_screen_does_not_cancel_measured_background_work():
    s = stretch(60, LOCK, covered_min=45, processes=[("Rust build", "dev", 45)])
    split = b.idle_split({"idle_s": 3600, "idle_stretches": [s]}, LABELS, DEV)
    assert (split["background_s"], split["attended_s"], split["away_s"]) == (45 * 60, 0, 15 * 60)


def test_only_the_uncovered_rest_is_judged_with_the_role_limits():
    # 60 minutes idle, Code in front, back to Code after; an agent covered 40 of them.
    s = stretch(60, app("Code"), covered_min=40, processes=[("Codex", "ai_agent", 40)])
    split = b.idle_split({"idle_s": 3600, "idle_stretches": [s]}, LABELS, DEV)
    # The 20 uncovered minutes are within the developer's 30-minute limit for Code.
    assert (split["background_s"], split["attended_s"], split["away_s"]) == (2400, 1200, 0)
    assert split["contexts"] == [{"context": "Code", "minutes": 20}]
    assert split["by_hour"] == {9: 1200}  # attended hours exclude the background part
    assert split["background_by_hour"] == {9: 2400}
    # Without the agent, the whole hour is over the limit: away.
    plain = stretch(60, app("Code"))
    split = b.idle_split({"idle_s": 3600, "idle_stretches": [plain]}, LABELS, DEV)
    assert (split["background_s"], split["attended_s"], split["away_s"]) == (0, 0, 3600)
    # Uncovered time over the limit stays away; the longest away run is the uncovered one.
    s = stretch(120, app("Code"), covered_min=50, processes=[("Codex", "ai_agent", 50)], uncovered_min=40)
    split = b.idle_split({"idle_s": 7200, "idle_stretches": [s]}, LABELS, DEV)
    assert (split["background_s"], split["attended_s"], split["away_s"]) == (3000, 0, 4200)
    assert split["longest_away_s"] == 40 * 60


def test_without_background_data_the_split_is_unchanged():
    s = stretch(20, app("Code"))
    s.pop("background_s"), s.pop("background"), s.pop("background_hours"), s.pop("longest_uncovered_s")
    split = b.idle_split({"idle_s": 1200, "idle_stretches": [s]}, LABELS, DEV)
    assert (split["background_s"], split["attended_s"], split["away_s"]) == (0, 1200, 0)
    old = b.idle_split({"idle_s": 900, "longest_idle_s": 900}, LABELS, DEV)  # stored before ticket 165
    assert (old["background_s"], old["away_s"], old["background_contexts"]) == (0, 900, [])


def test_background_contexts_keep_the_top_five():
    procs = [(f"P{i}", "dev", 60 - i) for i in range(7)]
    s = stretch(60, None, covered_min=60, processes=procs)
    split = b.idle_split({"idle_s": 3600, "idle_stretches": [s]}, LABELS, DEV)
    assert [c["process"] for c in split["background_contexts"]] == ["P0", "P1", "P2", "P3", "P4"]


# ── metrics, score and words ───────────────────────────────────────────


def test_scoring_counts_background_work_as_engaged_and_shrinks_away_idle():
    facts = {"apps": [{"name": "Code", "seconds": 4 * 3600, "browser": False, "titles": ["api.rs"]}], "domains": [],
             "active_s": 4 * 3600, "idle_s": 4 * 3600, "span_s": 8 * 3600, "first_activity": "09:00",
             "last_activity": "17:00", "browser_unattributed_s": 0,
             "idle_stretches": [stretch(180, YOUTUBE, covered_min=180, processes=[("Claude Code", "ai_agent", 180)],
                                        after=()),
                                stretch(60, YOUTUBE, after=())]}
    split = b.idle_split(facts, LABELS, DEV)
    m = compute(facts, LABELS, 6, "en", DEV, split)
    assert m["background_work_hours"] == 3.0
    assert m["engaged_hours"] == 7.0  # 4 active + 3 background
    assert m["idle_hours"] == m["away_idle_hours"] == 1.0
    assert m["idle_pct"] == 12 and m["raw_idle_pct"] == 50  # away 1 h of 8 h; raw 4 h of 8 h
    assert m["background_contexts"] == [{"process": "Claude Code", "kind": "ai_agent", "minutes": 180}]
    assert "for as long as it ran" in m["basis"]
    assert "من غير حد أقصى" in compute(facts, LABELS, 6, "ar", DEV, split)["basis"]
    metrics = b.compute_metrics({**facts, "timeline": []}, LABELS, DEV, TZ, split)
    assert metrics["background_work_min"] == 180 and metrics["idle_pct"] == 12


def test_the_model_reads_background_work_in_words_without_digits():
    split = {"background_contexts": [{"process": "Claude Code", "kind": "ai_agent", "minutes": 178},
                                     {"process": "Zoom call", "kind": "call", "minutes": 50},
                                     {"process": "Git", "kind": "dev", "minutes": 2}]}
    assert background_words(split) == [
        "Claude Code ran in the background for about three hours while input was low",
        "a call (Zoom call) was on for about an hour while input was low",
    ]
    assert [hours_words(m) for m in (10, 90, 130, 800)] == [
        "a few minutes", "about an hour and a half", "about two hours", "most of the day"]
    assert engaged_idle_by_hour({"by_hour": {9: 60}, "background_by_hour": {9: 120, "10": 30}}) == {9: 180, 10: 30}


# ── from raw rows ──────────────────────────────────────────────────────

# 09:00-10:00 Code active; 10:00-13:00 idle while Claude Code works (YouTube in front
# when input stopped); 13:00-14:00 Code active again.
STATES = [{"state": "active", "ts": at(0), "duration_s": 3600}, {"state": "idle", "ts": at(60), "duration_s": 3 * 3600},
          {"state": "active", "ts": at(240), "duration_s": 3600}]
SAMPLES = [{"app_name": "Code", "window_title": "api.rs", "ts": at(0), "duration_s": 3540},
           {"app_name": "Google Chrome", "window_title": "Lofi - YouTube", "ts": at(59), "duration_s": 60},
           {"app_name": "Code", "window_title": "api.rs", "ts": at(240), "duration_s": 3600}]
VISITS = [{"url": "https://www.youtube.com/watch?v=1", "page_title": "Lofi", "ts": at(59), "duration_s": 60}]
BACKGROUND = [bg(0, 15, cpu=4.0), bg(55, 15, cpu=8.0)] + [bg(70 + 15 * i, 15, cpu=7.0) for i in range(12)]


class RowsDB:
    def __init__(self, background):
        self.background = background

    async def fetch(self, sql, *args):
        for table, rows in (("os_states", STATES), ("activity_samples", SAMPLES), ("browser_visits", VISITS),
                            ("background_samples", self.background)):
            if f"FROM {table}" in sql:
                return rows
        return []

    async def fetchrow(self, sql, *args):
        if "keystroke_buckets" in sql:
            return {"keys": 100, "clicks": 10, "scrolls": 0, "mouse_px": 0}
        return {"at": None}


async def test_a_day_with_claude_code_running_through_the_idle_hours():
    f = await day_facts(RowsDB(BACKGROUND), "b", "u", date(2026, 12, 8), TZ)
    split = b.idle_split(f, LABELS, DEV)
    assert (split["background_s"], split["attended_s"], split["away_s"]) == (3 * 3600, 0, 0)
    m = compute(f, LABELS, 6, "en", DEV, split)
    assert (m["engaged_hours"], m["background_work_hours"], m["idle_pct"], m["raw_idle_pct"]) == (5.0, 3.0, 0, 60)
    ctx, _ = build_context({"job": "Full Stack Developer", "department": "Full Stack Department"}, f, m, LABELS, DEV)
    assert ctx["background_work"] == ["Claude Code ran in the background for about three hours while input was low"]
    assert all(p["mostly"] != "idle" for p in ctx["day_parts"])

    before = await day_facts(RowsDB([]), "b", "u", date(2026, 12, 8), TZ)
    old = compute(before, LABELS, 6, "en", DEV, b.idle_split(before, LABELS, DEV))
    assert (old["engaged_hours"], old["background_work_hours"], old["idle_pct"]) == (2.0, 0.0, 60)
    ctx, _ = build_context({"job": "Full Stack Developer", "department": "Full Stack Department"}, before, old, LABELS, DEV)
    assert "background_work" not in ctx


@pytest.mark.parametrize("error", [pg_errors.UndefinedTable, pg_errors.InsufficientPrivilege])
async def test_a_missing_table_or_grant_reads_as_no_background_data(error):
    class Missing:
        async def fetch(self, sql, *args):
            raise error("background_samples")

    assert await fetch_background(Missing(), ("b", "u", 0, 1)) == []
