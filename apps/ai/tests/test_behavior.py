import json
import re
from datetime import date, datetime
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest

from bibo_ai import behavior as b
from bibo_ai.facts import build_evidence, clean_prose, clean_title, foreground_timeline, longest_idle_s
from bibo_ai.profiles import behavior_baseline
from bibo_ai.skills import RHYTHMS, SKILLS, role_guide

TZ = ZoneInfo("Africa/Cairo")
T0 = int(datetime(2026, 12, 8, 9, 0, tzinfo=TZ).timestamp())
LABELS = {
    ("app", "Figma"): {"label": "core"},
    ("app", "Photoshop"): {"label": "core"},
    ("domain", "docs.google.com"): {"label": "supporting"},
    ("domain", "youtube.com"): {"label": "non_work"},
    ("domain", "web.whatsapp.com"): {"label": "supporting"},
    ("domain", "chat.engosoft.com"): {"label": "core"},
    ("domain", "facebook.com"): {"label": "core"},
    ("app", "Windows Explorer"): {"label": "neutral"},
}


def seg(start_min, minutes, kind, name):
    s = T0 + int(start_min * 60)
    return [s, s + int(minutes * 60), kind, name]


def facts(timeline, active_min=None, idle_min=0, **kw):
    active = active_min if active_min is not None else sum(e - s for s, e, *_ in timeline) / 60
    return {"timeline": timeline, "active_s": int(active * 60), "idle_s": idle_min * 60, "first_activity": "09:00",
            "last_activity": "17:00", "hourly": [], "longest_idle_s": 0, **kw}


# ── timeline from raw rows ─────────────────────────────────────────────


def test_browser_time_is_split_into_the_sites_visited():
    samples = [
        {"app_name": "Google Chrome", "window_title": "x", "ts": T0, "duration_s": 60},
        {"app_name": "Google Chrome", "window_title": "x", "ts": T0 + 60, "duration_s": 60},
        {"app_name": "Figma", "window_title": "Poster", "ts": T0 + 120, "duration_s": 60},
        {"app_name": "LockApp", "window_title": "", "ts": T0 + 180, "duration_s": 60},
    ]
    visits = [
        {"url": "https://docs.google.com/d/1", "page_title": "Doc", "ts": T0 + 10, "duration_s": 40},
        {"url": "https://www.youtube.com/watch?v=1", "page_title": "V", "ts": T0 + 50, "duration_s": 50},
    ]
    assert foreground_timeline(samples, visits) == [
        [T0, T0 + 10, "browser", "Google Chrome"],
        [T0 + 10, T0 + 50, "domain", "docs.google.com"],
        [T0 + 50, T0 + 100, "domain", "youtube.com"],
        [T0 + 100, T0 + 120, "browser", "Google Chrome"],
        [T0 + 120, T0 + 180, "app", "Figma"],  # the lock screen is left out
    ]
    # Without any visit (no extension) a browser stays an app; adjacent chunks join.
    assert foreground_timeline(samples[:2], []) == [[T0, T0 + 120, "app", "Google Chrome"]]


def test_longest_idle_joins_consecutive_idle_intervals():
    states = [
        {"state": "idle", "ts": T0, "duration_s": 300},
        {"state": "idle", "ts": T0 + 300, "duration_s": 300},
        {"state": "active", "ts": T0 + 600, "duration_s": 60},
        {"state": "idle", "ts": T0 + 660, "duration_s": 500},
    ]
    assert longest_idle_s(states) == 600


# ── metrics ────────────────────────────────────────────────────────────


def test_focus_blocks_allow_short_gaps_and_break_on_non_work_or_long_gaps():
    tl = [
        seg(0, 15, "app", "Figma"), seg(15, 1, "app", "Windows Explorer"), seg(16, 15, "app", "Figma"),  # 30 min, one block
        seg(31, 0.5, "domain", "youtube.com"),  # non-work ends it
        seg(31.5, 10, "app", "Photoshop"),
        seg(44.5, 15, "app", "Photoshop"),  # 3-minute gap: a new stretch
        seg(59.5, 0.4, "domain", "web.whatsapp.com"), seg(59.9, 10.1, "app", "Photoshop"),  # a quick reply: same stretch
        seg(70, 1.5, "domain", "web.whatsapp.com"), seg(71.5, 25, "app", "Photoshop"),  # a conversation: a new stretch
    ]
    m = b.compute_metrics(facts(tl), LABELS, SKILLS["graphic_design"])
    assert b.focus_stretches(b.classify(tl, LABELS, SKILLS["graphic_design"])) == [1800, 600, 1506, 1500]
    assert (m["focus_blocks"], m["longest_focus_min"], m["deep_work_min"]) == (3, 30, 80)


def test_switches_per_active_hour_ignore_flickers_and_same_app_chunks():
    tl = [seg(0, 10, "app", "Figma"), seg(10, 10, "app", "Figma"), seg(20, 0.02, "app", "Photoshop"),
          seg(20.02, 10, "domain", "docs.google.com"), seg(30.02, 30, "app", "Figma")]
    segments = b.classify(tl, LABELS)
    assert b.switches(segments) == 2  # Figma → Docs → Figma; the 1-second Photoshop is a flicker
    m = b.compute_metrics(facts(tl, active_min=30), LABELS)
    assert m["switches_per_hour"] == 4.0


def test_shares_of_foreground_time_and_communication_list():
    tl = [seg(0, 30, "domain", "chat.engosoft.com"), seg(30, 10, "domain", "web.whatsapp.com"), seg(40, 40, "app", "Figma"),
          seg(80, 10, "domain", "youtube.com"), seg(90, 10, "app", "Windows Explorer")]
    m = b.compute_metrics(facts(tl), LABELS, SKILLS["operation"])
    # Communication wins over the label: Chatwoot is core for operation but still communication.
    assert (m["communication_pct"], m["production_pct"], m["non_work_pct"]) == (40, 40, 10)
    assert m["active_min"] == 100 and m["idle_pct"] == 0


def test_a_skill_can_count_a_communication_tool_as_production():
    tl = [seg(0, 60, "domain", "chat.engosoft.com"), seg(60, 20, "domain", "facebook.com")]
    assert b.compute_metrics(facts(tl), LABELS, SKILLS["social_media"])["communication_pct"] == 0
    assert b.compute_metrics(facts(tl), LABELS, SKILLS["sales"])["communication_pct"] == 75
    for name in ("Zoom", "Microsoft Teams", "mail.google.com", "outlook.office.com", "web.telegram.org", "Slack",
                 "engosoft-pbx.ras.yeastar.com", "Zoho Mail - Desktop", "messenger.com", "discord.com", "meet.google.com"):
        assert b.is_communication(name), name
    for name in ("Figma", "docs.google.com", "google.com", "engosoft.com"):
        assert not b.is_communication(name), name


def test_peak_hour_and_empty_day():
    assert b.peak_hour({"hourly": [{"hour": 10, "active_s": 100}, {"hour": 14, "active_s": 900}]}, [], TZ) == 14
    tl = [seg(0, 10, "app", "Figma"), seg(180, 50, "app", "Figma")]  # 09:00 and 12:00
    assert b.peak_hour({"hourly": []}, tl, TZ) == 12
    m = b.compute_metrics(facts([], active_min=0), {})
    assert m["switches_per_hour"] == 0.0 and m["peak_hour"] is None and m["communication_pct"] == 0


# ── pattern rules ──────────────────────────────────────────────────────


def metrics(**kw):
    base = {"start": "09:00", "end": "17:00", "active_min": 360, "idle_pct": 20, "focus_blocks": 0, "longest_focus_min": 10,
            "deep_work_min": 0, "switches_per_hour": 30.0, "communication_pct": 20, "production_pct": 60, "non_work_pct": 5,
            "longest_idle_min": 10, "peak_hour": 11}
    return base | kw


@pytest.mark.parametrize(
    "skill,kw,pattern",
    [
        ("sales", {"active_min": 80, "communication_pct": 90}, "light_day"),
        ("sales", {"communication_pct": 70}, "communicator"),
        ("graphic_design", {"communication_pct": 55}, "communicator"),
        ("graphic_design", {"deep_work_min": 200, "longest_focus_min": 90, "focus_blocks": 3}, "deep_focus"),
        # The same focus time is not deep for a maker job (share 0.39 < 0.50) but is for a reactive one (>= 0.35).
        ("graphic_design", {"deep_work_min": 140, "longest_focus_min": 60}, "steady"),
        ("operation", {"deep_work_min": 140, "longest_focus_min": 60}, "deep_focus"),
        # 50 switches an hour with no focus: fragmented for a designer, not for telesales or a mixed job.
        ("graphic_design", {"switches_per_hour": 50.0}, "fragmented"),
        ("sales", {"switches_per_hour": 50.0}, "steady"),
        ("hr", {"switches_per_hour": 50.0}, "steady"),
        ("sales", {"switches_per_hour": 95.0}, "fragmented"),
        ("developer", {"production_pct": 30, "non_work_pct": 30}, "mixed"),
    ],
)
def test_pattern_rules_follow_the_role(skill, kw, pattern):
    assert b.pattern_of(metrics(**kw), SKILLS[skill]) == pattern


def test_every_skill_has_a_known_rhythm_and_the_guide_states_it():
    assert {s.rhythm for s in SKILLS.values()} <= set(b.THRESHOLDS) == set(RHYTHMS)
    assert SKILLS["sales"].rhythm == SKILLS["operation"].rhythm == "reactive"
    assert {SKILLS[k].rhythm for k in ("graphic_design", "video_editing", "lms", "developer")} == {"maker"}
    assert role_guide(SKILLS["sales"]).endswith(RHYTHMS["reactive"])


# ── norms ──────────────────────────────────────────────────────────────

OPS = {"job": "Operation Specialist", "department": "Operation Department", "department_path": ""}
DESIGN = {"job": "Graphic Designer", "department": "", "department_path": ""}


def row(user, day, emp, **kw):
    return {"user_id": user, "day": date(2026, 12, day), "employee": emp, "metrics": metrics(**kw)}


def test_role_norm_is_the_median_of_other_people_in_the_same_skill():
    history = [
        row("p1", 1, OPS, switches_per_hour=60.0, start="09:00"), row("p1", 2, OPS, switches_per_hour=70.0, start="09:30"),
        row("p2", 1, OPS, switches_per_hour=80.0, start="10:00", peak_hour=None),
        row("d1", 1, DESIGN, switches_per_hour=5.0), row("me", 1, OPS, switches_per_hour=999.0),
    ]
    role_norm, baseline = b.norms(history, "me", SKILLS["operation"])
    assert role_norm["skill"] == "operation" and role_norm["peers"] == 2
    assert role_norm["switches_per_hour"] == 70.0 and role_norm["start"] == "09:30" and role_norm["peak_hour"] == 11
    assert set(role_norm) == {"skill", "peers", *b.METRIC_KEYS}
    assert baseline is None  # one day of their own


def test_fewer_than_three_days_give_no_norm():
    history = [row("p1", 1, OPS), row("p1", 2, OPS), row("me", 1, OPS), row("me", 2, OPS), row("me", 3, OPS, idle_pct=50)]
    role_norm, baseline = b.norms(history, "me", SKILLS["operation"])
    assert role_norm is None
    assert baseline["days"] == 3 and baseline["idle_pct"] == 20 and set(baseline) == {"days", *b.METRIC_KEYS}


def test_medians_round_and_skip_missing_values():
    out = b.medians([{"active_min": 301, "switches_per_hour": 10.04, "start": "08:59"}, {"active_min": 300, "switches_per_hour": 10.0}])
    assert out["active_min"] == 300 and out["switches_per_hour"] == 10.0 and out["start"] == "08:59" and out["end"] is None


def test_profile_baseline_needs_three_days():
    days = [{"behavior": {"metrics": metrics(active_min=a)}} for a in (100, 200, 300)]
    assert behavior_baseline(days)["active_min"] == 200
    assert behavior_baseline(days[:2] + [{"behavior": None}, {}]) is None


# ── the model's view ───────────────────────────────────────────────────


def test_comparisons_in_words():
    assert b.compare("communication_pct", 70, 50) == "well above"
    assert b.compare("communication_pct", 55, 50) == "similar"
    assert b.compare("idle_pct", 30, 40) == "below"
    assert b.compare("deep_work_min", 100, 50) == "well above"
    assert b.compare("deep_work_min", 10, 0) == "similar"  # within the absolute tolerance
    assert b.compare("switches_per_hour", 40.0, 30.0) == "above"
    assert b.compare("active_min", 200, 360) == "well below"
    assert b.compare("start", "10:30", "09:00") == "much later"
    assert b.compare("start", "08:30", "09:00") == "earlier"
    assert b.compare("start", None, "09:00") is None


def test_context_is_words_only_and_marks_the_fit_for_the_job(day):
    ctx = b.context(day["behavior"], SKILLS["operation"])
    assert ctx["pattern"] == "communicator" and ctx["fit"] == "usual for this job"
    assert not re.search(r"\d", json.dumps(ctx))
    maker = b.context({**day["behavior"], "role_norm": None, "baseline": None}, SKILLS["graphic_design"])
    assert maker["fit"] == "unusual for this job" and "vs_peers" not in maker and "vs_usual" not in maker
    assert b.context(None, SKILLS["sales"]) is None


# ── evidence and sanitizing ────────────────────────────────────────────


def test_a_site_item_carries_the_url_of_its_longest_visit():
    visits = [
        {"url": "https://engosoft.com/odoo/action-1?id=5", "page_title": "Odoo - Events", "ts": T0, "duration_s": 60},
        {"url": "https://engosoft.com/odoo/action-1?id=9#x", "page_title": "Odoo - Events", "ts": T0 + 100, "duration_s": 300},
        {"url": "https://engosoft.com/odoo/action-1?id=7", "page_title": "Odoo - Events", "ts": T0 + 500, "duration_s": 120},
    ]
    samples = [{"app_name": "Figma", "window_title": "Poster", "ts": T0, "duration_s": 100}]
    ev = build_evidence(samples, visits, TZ)
    site = next(e for e in ev if e["kind"] == "site")
    assert site["url"] == "https://engosoft.com/odoo/action-1?id=9#x"  # as stored, unmodified
    assert next(e for e in ev if e["kind"] == "app")["url"] is None


JUNK = "ATC_EM12345678_Revit_Architecture_5775_5776_8_.pdf-filename*=UTF-8''ATC%20EM%20Revit.pdf"


def test_titles_lose_filename_parameters_and_url_encoding():
    assert clean_title(JUNK) == "ATC_EM[number]_Revit_Architecture_5775_5776_8_.pdf"
    assert clean_title("ATC_EM[number]_Revit.pdf-filename*=.") == "ATC_EM[number]_Revit.pdf"
    assert clean_title("Report%20Q4%20final.xlsx") == "Report Q4 final.xlsx"
    assert clean_title("%D9%85%D9%84%D9%81 Revit") == "ملف Revit"
    assert clean_title("bad %FF%FE bytes") == "bad bytes"
    assert clean_title("Progress 100% done") == "Progress 100% done"


def test_prose_loses_raw_names_placeholders_and_encoding():
    raw = "مراجعة ملف ATC_EM[number]_Revit_Architecture_5775_5776_8_.pdf-filename*=. مع العميل [email]."
    assert clean_prose(raw) == "مراجعة ملف ATC EM Revit Architecture مع العميل."
    assert clean_prose("Opened https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz/edit for the plan") == \
        "Opened docs.google.com for the plan"
    assert clean_prose("Call with [number] (customer)") == "Call with (customer)"
    assert clean_prose("Order ([number]) - [email] - follow-up") == "Order - follow-up"
    # Ordinary text and short names stay as written.
    for ok in ("متابعة حضور الفعاليات في Odoo", "Updating SCHEDULE REPORT - 2026.xlsx", "Q4 budget v12.xlsx"):
        assert clean_prose(ok) == ok
    assert clean_prose(None) == ""


# ── the graph ──────────────────────────────────────────────────────────


async def test_one_model_call_writes_tasks_and_behavior_insights(day):
    from bibo_ai.graph import DayAnalysis
    from bibo_ai.llm import DayInsight

    calls = []

    class LLM:
        async def analyse_day(self, context, language):
            calls.append(context)
            return DayInsight.model_validate({
                "summary": "s [number]", "role_fit": "r", "highlights": [], "concerns": [],
                "tasks": [{"title": "Chats", "detail": f"Reviewed {JUNK}", "item_ids": [1, 2], "relation": "core", "confidence": "high"}],
                "ai_assistant_use": [], "expected_work": "e", "match": "matches", "match_reason": "m",
                "behavior_insights": [{"kind": "strength", "title": f"t{i}", "detail": "d"} for i in range(6)],
            })

    facts = {**day["facts"], "evidence": [dict(e, url="https://chat.engosoft.com/app/1" if e["kind"] == "site" else None)
                                          for e in day["facts"]["evidence"]]}
    settings = SimpleNamespace(timezone=TZ, analyse_model="m", target_active_hours=6)
    g = DayAnalysis(settings, None, None, LLM())
    st = {"person": day["person"], "facts": facts, "labels": day["labels"], "metrics": day["metrics"],
          "behavior": day["behavior"], "language": "ar"}
    out = await g.write(st)
    assert len(calls) == 1 and calls[0]["behavior"]["pattern"] == "communicator"
    assert out["narrative"]["summary"] == "s"
    assert len(out["behavior"]["insights"]) == 4 and out["behavior"]["metrics"] == day["behavior"]["metrics"]
    task = out["work"]["tasks"][0]
    assert task["detail"] == "Reviewed ATC EM Revit Architecture"
    assert task["evidence"][0] == {"kind": "site", "source": "chat.engosoft.com", "title": "Chatwoot", "minutes": 139,
                                   "first": "09:30", "last": "18:45", "url": "https://chat.engosoft.com/app/1"}


async def test_the_saved_report_has_behavior_and_enriched_evidence(day):
    from bibo_ai.graph import DayAnalysis

    saved = {}

    class DB:
        async def execute(self, sql, *args):
            saved["report"] = json.loads(args[5])

    settings = SimpleNamespace(timezone=TZ, analyse_model="m", target_active_hours=6)
    g = DayAnalysis(settings, DB(), None, None)
    facts = {**day["facts"], "day": "2026-12-08", "on_s": 0, "input": {}, "data_received_at": None,
             "evidence": [dict(e, url="https://x.test/p" if e["kind"] == "site" else None) for e in day["facts"]["evidence"]]}
    st = {"business_id": "b", "user_id": "u1", "day": date(2026, 12, 8), "language": "ar", "final": True, "person": day["person"],
          "facts": facts, "labels": day["labels"], "metrics": day["metrics"], "history": [], "narrative": None, "work": None}
    st.update(await g.score(st))
    await g.save(st)
    r = saved["report"]
    assert r["behavior"]["pattern"] == "communicator" and r["behavior"]["insights"] == []
    assert set(r["behavior"]["metrics"]) == set(b.METRIC_KEYS)
    assert r["behavior"]["role_norm"] is None and r["behavior"]["baseline"] is None  # no stored days given
    ev = r["evidence"][0]
    assert ev["kind"] == "site" and ev["url"] == "https://x.test/p" and {"source", "title", "minutes", "first", "last"} <= set(ev)
    assert next(e for e in r["evidence"] if e["kind"] == "app")["url"] is None
    # Too little data: no behavior, as no score.
    st.update(await g.score({**st, "facts": {**facts, "active_s": 600}}))
    assert st["behavior"] is None
