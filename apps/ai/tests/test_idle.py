"""Attended vs away idle (ticket 165): passive tools per role, idle stretches with their
context, and what the score, the metrics and the model's words make of them."""

import json
from datetime import date, datetime
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest

from bibo_ai import behavior as b
from bibo_ai.facts import context_segments, day_facts, idle_stretches
from bibo_ai.graph import DayAnalysis, build_context
from bibo_ai.profiles import summarise
from bibo_ai.scoring import compute, units
from bibo_ai.shared import DAY_COLUMNS, day_row
from bibo_ai.skills import MEETING_TOOLS, SKILLS, passive_hits, skill_for

TZ = ZoneInfo("Africa/Cairo")
T0 = int(datetime(2026, 12, 8, 9, 0, tzinfo=TZ).timestamp())
DEV = SKILLS["developer"]


def at(minute: float) -> int:
    return T0 + int(minute * 60)


def app(name, title=""):
    return {"kind": "app", "name": name, "title": title, "path": "", "display": name}


def site(domain, path=""):
    return {"kind": "domain", "name": domain, "title": "", "path": path, "display": domain}


def stretch(minutes, before, after=(), suspended_after=False, start=60):
    return {"start": at(start), "end": at(start + minutes), "seconds": int(minutes * 60), "hours": {10: int(minutes * 60)},
            "before": before, "after": list(after), "suspended_after": suspended_after}


LABELS = {
    ("app", "Code"): {"label": "core"},
    ("app", "iTerm2"): {"label": "core"},
    ("app", "Zoom"): {"label": "supporting"},
    ("app", "Finder"): {"label": "neutral"},
    ("app", "Spotify"): {"label": "non_work"},
    ("domain", "localhost"): {"label": "core"},
    ("domain", "github.com"): {"label": "core"},
    ("domain", "claude.ai"): {"label": "supporting"},
    ("domain", "youtube.com"): {"label": "non_work"},
    ("domain", "masar.engosoft.com"): {"label": "core"},
}


# ── passive tools per role ─────────────────────────────────────────────


@pytest.mark.parametrize("ctx", [
    app("Code"), app("Visual Studio Code"), app("Cursor"), app("iTerm2", "✳ Claude Code"), app("Terminal"), app("Warp"),
    app("Windows Terminal"), app("WindowsTerminal.exe"), app("Windows PowerShell"), app("cmd.exe"),
    app("Windows Command Processor"), app("Console Window Host"), app("Claude"), app("ChatGPT"), app("PyCharm"),
    app("Xcode"), app("Android Studio"), app("Docker Desktop"),
    # A browser with no known site is judged by its window title.
    {"kind": "browser", "name": "Google Chrome", "title": "Claude", "path": "", "display": "Claude"},
    site("claude.ai"), site("chatgpt.com"), site("gemini.google.com"), site("github.com"), site("gitlab.com"),
    site("localhost"), site("127.0.0.1"), site("myapp.up.railway.app"), site("vercel.com"), site("stackoverflow.com"),
    site("developer.mozilla.org"), site("docs.python.org"), site("cursor.com"), site("www.perplexity.ai"),
])
def test_developer_passive_tools_match_apps_titles_and_sites(ctx):
    assert DEV.attended_limit_min(ctx) == 30


@pytest.mark.parametrize("ctx", [
    site("youtube.com"), site("netflix.com"), site("facebook.com"), app("Spotify"), app("Barcode Scanner"),
    # A site is judged by its domain: a video titled after a dev tool is still YouTube.
    {"kind": "domain", "name": "youtube.com", "title": "Claude Code tutorial", "path": "/watch", "display": "youtube.com"},
])
def test_non_passive_contexts_for_a_developer(ctx):
    assert DEV.attended_limit_min(ctx) is None


def test_a_word_in_a_file_name_is_not_a_meeting():
    # "teams" in a spreadsheet name: reading a document (10), not a meeting (60).
    assert DEV.attended_limit_min(app("Microsoft Excel", "Sales teams.xlsx")) == 10


def test_meeting_tools_get_the_meeting_limit_for_every_role():
    for ctx in (app("Zoom", "Zoom Meeting"), app("zoom.us"), app("Microsoft Teams", "Daily | Microsoft Teams"),
                site("meet.google.com"), site("teams.microsoft.com"), app("Webex")):
        assert all(s.attended_limit_min(ctx) == (120 if s.key == "instructor" else 60) for s in SKILLS.values()), ctx
    assert "teams" not in MEETING_TOOLS


def test_the_owner_table_of_limits():
    lms, ins, ops, hr = SKILLS["lms"], SKILLS["instructor"], SKILLS["operation"], SKILLS["hr"]
    assert lms.attended_limit_min(site("youtube.com")) == 25
    assert lms.attended_limit_min(site("masar.engosoft.com")) == 25
    assert lms.attended_limit_min(site("lms.example.edu")) == 25
    assert lms.attended_limit_min(app("Articulate Storyline 360")) == 25
    assert lms.attended_limit_min(site("docs.google.com", "/presentation/d")) == 25
    assert ins.attended_limit_min(site("masar.engosoft.com")) == 120
    assert ins.attended_limit_min(app("Microsoft PowerPoint")) == 20
    assert ops.attended_limit_min(site("engosoft-pbx.ras.yeastar.com")) == 20
    assert ops.attended_limit_min(app("WhatsApp", "Voice call")) == 20
    assert ops.attended_limit_min(site("web.whatsapp.com")) == 10
    assert ops.attended_limit_min(site("chat.engosoft.com")) == 10
    assert SKILLS["sales"].attended_limit_min(app("MicroSIP")) == 20
    assert hr.attended_limit_min(site("linkedin.com")) == 10
    for key in ("graphic_design", "video_editing"):
        for ctx in (app("Adobe Media Encoder 2025"), app("DaVinci Resolve"), app("CapCut"), site("magnific.com"),
                    site("www.midjourney.com"), site("firefly.adobe.com"), site("app.runwayml.com")):
            assert SKILLS[key].attended_limit_min(ctx) == 20, (key, ctx)
    for key in ("finance", "quality", "administration", "marketing", "media_buying", "social_media", "general"):
        assert SKILLS[key].attended_limit_min(app("Adobe Acrobat Reader", "contract.pdf")) == 10
        assert SKILLS[key].attended_limit_min(site("youtube.com")) is None
    assert SKILLS["media_buying"].attended_limit_min(site("adsmanager.facebook.com")) == 10
    assert SKILLS["quality"].attended_limit_min(site("engosoft-pbx.ras.yeastar.com")) == 20
    assert DEV.attended_limit_min(app("Microsoft Word", "spec.docx")) == 10
    assert skill_for("", "Full Stack Department").key == "developer"
    assert SKILLS["it"].attended_limit_min(app("Windows PowerShell")) == 30


def test_keywords_match_whole_words_or_domains():
    assert passive_hits(("code",), app("Visual Studio Code"))
    assert not passive_hits(("code",), app("Barcode"))
    assert passive_hits(("docs.",), site("docs.python.org"))
    assert passive_hits(("docs.google.com/presentation",), site("docs.google.com", "/presentation/d"))
    assert not passive_hits(("docs.google.com/presentation",), site("docs.google.com", "/document/d"))


# ── classifying a stretch ──────────────────────────────────────────────


def test_developer_idle_after_claude_is_attended_up_to_thirty_minutes_with_a_return():
    s = stretch(25, app("iTerm2", "✳ Claude Code"), [app("Code", "api.py")])
    assert b.classify_idle(s, LABELS, DEV) == ("attended", "")
    assert b.classify_idle(stretch(30, site("claude.ai"), [app("Code")]), LABELS, DEV)[0] == "attended"
    assert b.classify_idle(stretch(31, site("claude.ai"), [app("Code")]), LABELS, DEV) == ("away", "too_long")


def test_youtube_is_away_for_a_developer_and_review_work_for_e_learning():
    assert b.classify_idle(stretch(20, site("youtube.com"), [app("Code")]), LABELS, DEV) == ("away", "not_passive")
    lms_back = [site("masar.engosoft.com")]
    assert b.classify_idle(stretch(25, site("youtube.com"), lms_back), LABELS, SKILLS["lms"])[0] == "attended"
    assert b.classify_idle(stretch(26, site("youtube.com"), lms_back), LABELS, SKILLS["lms"]) == ("away", "too_long")


def test_an_instructor_in_a_long_live_session_is_attended():
    s = stretch(90, app("Zoom", "Zoom Meeting"), [app("Zoom", "Zoom Meeting")])
    assert b.classify_idle(s, LABELS, SKILLS["instructor"])[0] == "attended"
    assert b.classify_idle(s, LABELS, DEV) == ("away", "too_long")  # a meeting is 60 minutes for others


def test_no_return_no_context_or_non_work_return_is_away():
    assert b.classify_idle(stretch(10, app("Code")), LABELS, DEV) == ("away", "no_return")  # the day's last stretch
    assert b.classify_idle(stretch(10, None, [app("Code")]), LABELS, DEV) == ("away", "no_context")
    assert b.classify_idle(stretch(10, app("Code"), [app("Spotify")]), LABELS, DEV) == ("away", "not_work_after")
    # Neutral surfaces on the way back are skipped.
    assert b.classify_idle(stretch(10, app("Code"), [app("Finder"), app("Code")]), LABELS, DEV)[0] == "attended"
    # Returning to a passive tool that has no label yet counts as work.
    assert b.classify_idle(stretch(10, app("Code"), [app("Warp")]), LABELS, DEV)[0] == "attended"


def test_locked_or_suspended_is_never_attended():
    lock = {"kind": "lock", "name": "loginwindow", "title": "", "path": "", "display": "loginwindow"}
    assert b.classify_idle(stretch(10, lock, [app("Code")]), LABELS, DEV) == ("away", "locked")
    assert b.classify_idle(stretch(10, app("Code"), [lock, app("Code")]), LABELS, DEV) == ("away", "locked")
    assert b.classify_idle(stretch(10, app("Code"), [app("Code")], suspended_after=True), LABELS, DEV) == ("away", "suspended")


def test_idle_split_sums_and_names_the_top_contexts():
    stretches = [
        stretch(25, app("iTerm2"), [app("Code")], start=60), stretch(20, site("claude.ai"), [app("Code")], start=120),
        stretch(10, app("Code"), [app("Code")], start=200), stretch(5, app("Zoom"), [app("Code")], start=230),
        stretch(40, site("youtube.com"), [app("Code")], start=300),
    ]
    split = b.idle_split({"idle_s": 100 * 60, "idle_stretches": stretches}, LABELS, DEV)
    assert (split["raw_s"], split["attended_s"], split["away_s"]) == (6000, 3600, 2400)
    assert split["contexts"] == [{"context": "iTerm2", "minutes": 25}, {"context": "claude.ai", "minutes": 20},
                                 {"context": "Code", "minutes": 10}]
    assert split["longest_away_s"] == 2400 and split["by_hour"] == {10: 3600}
    # Facts stored before ticket 165 (no stretches): all idle is away, as before.
    old = b.idle_split({"idle_s": 600, "longest_idle_s": 300}, LABELS, DEV)
    assert (old["attended_s"], old["away_s"], old["longest_away_s"]) == (0, 600, 300)


# ── stretches from raw rows ────────────────────────────────────────────


def idle_states(start_min, minutes):
    """Idle as the agent writes it: chunks of at most five minutes."""
    out, t, end = [], at(start_min), at(start_min + minutes)
    while t < end:
        out.append({"state": "idle", "ts": t, "duration_s": min(300, end - t)})
        t += 300
    return out


def test_stretches_join_idle_chunks_and_carry_their_context():
    states = [{"state": "active", "ts": at(0), "duration_s": 600}, *idle_states(10, 20),
              {"state": "active", "ts": at(30), "duration_s": 600}, *idle_states(40, 7),
              {"state": "suspended", "ts": at(47), "duration_s": 3600}]
    samples = [
        {"app_name": "iTerm2", "window_title": "✳ Claude Code", "ts": at(0), "duration_s": 600},
        {"app_name": "Google Chrome", "window_title": "x", "ts": at(30), "duration_s": 300},
        {"app_name": "loginwindow", "window_title": "", "ts": at(32), "duration_s": 20},
        {"app_name": "Code", "window_title": "api.py — bibo", "ts": at(32) + 20, "duration_s": 460},
        {"app_name": "BiBoTracking", "window_title": "", "ts": at(45), "duration_s": 60},  # the tracker: not a context
    ]
    visits = [{"url": "http://localhost:3000/app/x?y=1", "page_title": "App", "ts": at(30), "duration_s": 300}]
    st = idle_stretches(states, samples, visits, TZ)
    assert len(st) == 2
    first, second = st
    assert (first["seconds"], first["start"], first["end"]) == (1200, at(10), at(30))
    assert first["before"]["name"] == "iTerm2" and first["before"]["title"] == "✳ Claude Code"
    assert [c["kind"] for c in first["after"]] == ["domain", "lock", "app"]
    assert first["after"][0] == {"kind": "domain", "name": "localhost", "title": "App", "path": "/app/x", "display": "localhost"}
    assert first["hours"] == {9: 1200} and not first["suspended_after"]
    assert second["before"]["name"] == "Code" and second["suspended_after"] and second["after"] == []
    # The first came back to localhost (work) before the later lock screen; the second ended in sleep.
    assert [b.classify_idle(s, LABELS, DEV) for s in st] == [("attended", ""), ("away", "suspended")]
    # Coming back through the lock screen first (an unlock) is away.
    unlocked = dict(first, after=first["after"][1:])
    assert b.classify_idle(unlocked, LABELS, DEV) == ("away", "locked")


def test_context_segments_split_browser_time_and_mark_lock_screens():
    samples = [{"app_name": "Google Chrome", "window_title": "Claude - Google Chrome", "ts": at(0), "duration_s": 120},
               {"app_name": "LockApp", "window_title": "", "ts": at(2), "duration_s": 10}]
    visits = [{"url": "https://claude.ai/chat/1", "page_title": "Claude", "ts": at(0) + 60, "duration_s": 60}]
    assert [(s[2], s[3]) for s in context_segments(samples, visits)] == [
        ("browser", "Google Chrome"), ("domain", "claude.ai"), ("lock", "LockApp")]


# ── a developer's day, end to end ──────────────────────────────────────

# (start minute, minutes, app, window title, visit url or None); idle between them.
DEV_DAY = [
    (0, 50, "Code", "api.py — bibo", None),
    (50, 10, "iTerm2", "✳ Claude Code", None),       # then 25 idle: Claude Code working → attended
    (85, 45, "Code", "api.py — bibo", None),
    (130, 10, "Google Chrome", "App", "http://localhost:3000/"),  # then 18 idle: build/tests → attended
    (158, 42, "iTerm2", "npm test", None),
    (200, 15, "Google Chrome", "Mix", "https://www.youtube.com/watch?v=1"),  # then 20 idle → away
    (235, 25, "Code", "graph.py — bibo", None),
    (260, 5, "Google Chrome", "Claude", "https://claude.ai/chat/1"),  # then 45 idle (lunch) → away, too long
    (310, 90, "Code", "graph.py — bibo", None),
    (400, 5, "iTerm2", "✳ Claude Code", None),        # then 28 idle → attended
    (433, 47, "Google Chrome", "PR #12", "https://github.com/org/repo/pull/12"),
    (480, 60, "Code", "skills.py — bibo", None),
    (540, 5, "Zoom", "Zoom Meeting", None),           # then 40 idle in a meeting → attended
    (585, 15, "Code", "skills.py — bibo", None),       # then 60 idle and no return → away
]
DEV_IDLE = [(60, 25), (140, 18), (215, 20), (265, 45), (405, 28), (545, 40), (600, 60)]
DEV_PERSON = {"user_id": "u9", "name": "D", "name_ar": "", "job": "Full Stack Developer", "department": "Full Stack Department",
              "department_path": "Board / CEO / Full Stack Department", "manager": "M"}


def dev_rows():
    samples, visits, states = [], [], []
    for start, minutes, name, title, url in DEV_DAY:
        samples.append({"app_name": name, "window_title": title, "ts": at(start), "duration_s": minutes * 60})
        states.append({"state": "active", "ts": at(start), "duration_s": minutes * 60})
        if url:
            visits.append({"url": url, "page_title": title, "ts": at(start), "duration_s": minutes * 60})
    for start, minutes in DEV_IDLE:
        states += idle_states(start, minutes)
    return states, samples, visits


class RowsDB:
    """`day_facts`'s queries answered from rows in memory."""

    def __init__(self, states, samples, visits):
        self.states, self.samples, self.visits = states, samples, visits

    async def fetch(self, sql, *args):
        if "FROM os_states" in sql:
            return sorted(self.states, key=lambda s: s["ts"])
        if "FROM activity_samples" in sql:
            return self.samples
        if "FROM browser_visits" in sql:
            return self.visits
        return []

    async def fetchrow(self, sql, *args):
        if "keystroke_buckets" in sql:
            return {"keys": 9000, "clicks": 2000, "scrolls": 3000, "mouse_px": 10**6}
        return {"at": None}


DEV_LABELS = dict(LABELS)


@pytest.fixture
async def dev_day():
    return await day_facts(RowsDB(*dev_rows()), "b", "u9", date(2026, 12, 8), TZ)


async def test_a_developer_day_counts_watching_agents_as_work(dev_day):
    f = dev_day
    assert f["idle_s"] == 236 * 60 and f["active_s"] == 424 * 60
    skill = skill_for(DEV_PERSON["job"], DEV_PERSON["department"], DEV_PERSON["department_path"])
    assert skill.key == "developer"
    split = b.idle_split(f, DEV_LABELS, skill)
    assert split["attended_s"] == (25 + 18 + 28 + 40) * 60 and split["away_s"] == (20 + 45 + 60) * 60
    assert split["contexts"] == [{"context": "iTerm2", "minutes": 53}, {"context": "Zoom", "minutes": 40},
                                 {"context": "localhost", "minutes": 18}]
    m = compute(f, DEV_LABELS, 6, "en", skill, split)
    old = compute({**f, "idle_stretches": None}, DEV_LABELS, 6, "en")  # before ticket 165: all idle is idle
    assert (old["idle_pct"], m["raw_idle_pct"], m["idle_pct"]) == (36, 36, 19)
    assert m["attended_idle_hours"] == 1.85 and m["away_idle_hours"] == m["idle_hours"] == 2.08
    assert m["raw_idle_hours"] == 3.93 and m["engaged_hours"] == round((424 + 111) / 60, 2)
    assert m["score"] > old["score"]
    beh = b.compute_metrics(f, DEV_LABELS, skill, TZ, split)
    assert (beh["idle_pct"], beh["raw_idle_pct"], beh["attended_idle_min"], beh["longest_idle_min"]) == (19, 36, 111, 60)


async def test_score_uses_away_idle_and_engaged_presence(dev_day):
    f = dev_day
    split = b.idle_split(f, DEV_LABELS, DEV)
    m = compute(f, DEV_LABELS, 10, "en", DEV, split)
    by_label = {"core": 0, "supporting": 0, "non_work": 0}
    for u in units(f):
        label = DEV_LABELS.get((u["kind"], u["name"]), {}).get("label")
        if label in by_label:
            by_label[label] += u["seconds"]
    focus = (by_label["core"] + by_label["supporting"]) / sum(by_label.values())
    idle_ratio = split["away_s"] / (f["active_s"] + f["idle_s"])
    presence = min(1, (f["active_s"] + split["attended_s"]) / (10 * 3600))
    assert m["score"] == round(100 * (0.6 * focus + 0.25 * (1 - idle_ratio) + 0.15 * presence))
    assert "unexplained" in m["basis"] and "AI agent" in m["basis"]
    assert "غير المبرَّر" in compute(f, DEV_LABELS, 6, "ar", DEV, split)["basis"]


async def test_the_model_gets_attended_idle_in_words(dev_day):
    f = dev_day
    split = b.idle_split(f, DEV_LABELS, DEV)
    m = compute(f, DEV_LABELS, 6, "ar", DEV, split)
    ctx, _ = build_context(DEV_PERSON, f, m, DEV_LABELS, DEV)
    assert ctx["attended_idle"]["time"] == "about two hours"
    assert ctx["attended_idle"]["in"] == ["iTerm2", "Zoom", "localhost"]
    assert ctx["share"]["idle"] == "low"  # away idle only (19 %); raw idle (36 %) would read "moderate"
    assert "AI coding agent" in ctx["role_guide"]
    # Without attended idle there is no block.
    none = build_context(DEV_PERSON, {**f, "idle_stretches": []}, m, DEV_LABELS, DEV)[0]
    assert "attended_idle" not in none


async def test_the_saved_report_carries_the_split(dev_day):
    saved = {}

    class DB:
        async def execute(self, sql, *args):
            saved["report"] = json.loads(args[5])

    g = DayAnalysis(SimpleNamespace(timezone=TZ, analyse_model="m", target_active_hours=6), DB(), None, None)
    st = {"business_id": "b", "user_id": "u9", "day": date(2026, 12, 8), "language": "en", "final": True,
          "person": DEV_PERSON, "facts": dev_day, "labels": DEV_LABELS, "history": [], "narrative": None, "work": None}
    st.update(await g.score(st))
    await g.save(st)
    wh = saved["report"]["work_hours"]
    assert (wh["idle_pct"], wh["raw_idle_pct"], wh["attended_idle_hours"], wh["away_idle_hours"]) == (19, 36, 1.85, 2.08)
    assert wh["idle_hours"] == wh["away_idle_hours"] and wh["engaged_hours"] == 8.92
    assert wh["attended_idle_contexts"][0] == {"context": "iTerm2", "minutes": 53}
    assert sum(h["attended_idle_min"] for h in saved["report"]["hourly"]) == 111
    assert saved["report"]["behavior"]["metrics"]["attended_idle_min"] == 111


# ── tables, profiles and stored days ───────────────────────────────────


def test_team_and_period_rows_carry_engaged_and_attended_hours():
    assert {"engaged_hours", "attended_idle_hours", "idle_pct", "idle_hours"} <= set(DAY_COLUMNS)
    row = day_row({"score": 70, "idle_pct": 12, "engaged_hours": 7.5, "attended_idle_hours": 1.2})
    assert (row["engaged_hours"], row["attended_idle_hours"], row["idle_pct"]) == (7.5, 1.2, 12)
    # A report stored before ticket 165 has no new columns: they are null, not an error.
    assert day_row({"score": 50})["engaged_hours"] is None


def test_profile_averages_engaged_hours_and_fall_back_for_old_days():
    def rep(**m):
        return {"metrics": {"score": 60, "verdict": "mixed", "first_activity": "09:00", "last_activity": "17:00", **m},
                "apps": [], "sites": [], "work": {"tasks": []}}

    reports = [(date(2026, 12, 6), rep(active_hours=5.0, idle_pct=30)),  # stored before ticket 165
               (date(2026, 12, 7), rep(active_hours=5.0, engaged_hours=7.0, idle_pct=10))]
    avg = summarise({"user_id": "u"}, reports, date(2026, 12, 8))["averages"]
    assert avg["engaged_hours"] == 6.0 and avg["idle_pct"] == 20


def test_norms_accept_stored_metrics_without_the_new_keys():
    old = {"start": "09:00", "end": "17:00", "active_min": 300, "idle_pct": 30, "longest_idle_min": 20}
    out = b.medians([old, old, dict(old, attended_idle_min=40, raw_idle_pct=45)])
    assert out["attended_idle_min"] == 40 and out["raw_idle_pct"] == 45 and out["idle_pct"] == 30
