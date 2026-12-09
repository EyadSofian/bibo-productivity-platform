"""Ticket 167: AI tools are work, and moving between the job's own tools is not lost focus."""

from datetime import datetime
from types import SimpleNamespace
from zoneinfo import ZoneInfo

from bibo_ai import behavior as b
from bibo_ai.graph import DayAnalysis, drop_ai_blame, names_ai_tool, with_ai_tools_as_work
from bibo_ai.llm import ANALYSE_SYSTEM, CLASSIFY_SYSTEM, DayInsight
from bibo_ai.skills import SKILLS

TZ = ZoneInfo("Africa/Cairo")
T0 = int(datetime(2026, 12, 8, 9, 0, tzinfo=TZ).timestamp())
DEV_LABELS = {
    ("app", "Code"): {"label": "core"},
    ("app", "iTerm2"): {"label": "core"},
    ("domain", "localhost"): {"label": "core"},
    ("domain", "qodo-production.up.railway.app"): {"label": "supporting"},
    ("domain", "chatgpt.com"): {"label": "supporting"},
    ("domain", "youtube.com"): {"label": "non_work"},
    ("domain", "web.whatsapp.com"): {"label": "supporting"},
    ("domain", "chat.engosoft.com"): {"label": "core"},
    ("domain", "engosoft.com"): {"label": "core"},
}


def seg(start_min, minutes, kind, name):
    s = T0 + int(start_min * 60)
    return [s, s + int(minutes * 60), kind, name]


def facts(timeline):
    active = sum(e - s for s, e, *_ in timeline)
    return {"timeline": timeline, "active_s": active, "idle_s": 0, "first_activity": "09:00", "last_activity": "17:00",
            "hourly": [], "longest_idle_s": 0}


def dev_loop(rounds: int) -> list:
    """Edit → terminal → preview → internal page → ChatGPT, every minute, for `rounds` minutes."""
    loop = ("app", "Code"), ("app", "iTerm2"), ("domain", "localhost"), ("domain", "qodo-production.up.railway.app"), ("domain", "chatgpt.com")
    return [seg(i * 0.25, 0.25, *loop[i % len(loop)]) for i in range(rounds * 4)]


# ── switching inside the work is not an interruption ───────────────────


def test_a_developers_edit_preview_loop_switches_a_lot_but_is_not_interrupted():
    m = b.compute_metrics(facts(dev_loop(120)), DEV_LABELS, SKILLS["developer"])
    assert m["switches_per_hour"] >= 200  # the raw figure stays, as before
    assert m["interruptions_per_hour"] == 0.0
    assert m["longest_focus_min"] == 120 and m["production_pct"] == 100
    assert b.pattern_of(m, SKILLS["developer"]) == "deep_focus"
    assert b.today_in_words(m)["breaks_from_work"] == "few"
    assert "switching" not in b.today_in_words(m)


def test_breaks_out_to_chat_or_non_work_are_interruptions():
    tl = [seg(0, 10, "app", "Code"), seg(10, 1, "domain", "web.whatsapp.com"), seg(11, 10, "app", "Code"),
          seg(21, 2, "domain", "youtube.com"), seg(23, 10, "app", "Code"), seg(33, 0.02, "domain", "youtube.com"),
          seg(33.02, 27, "app", "Code")]
    segments = b.classify(tl, DEV_LABELS, SKILLS["developer"])
    assert b.interruptions(segments, SKILLS["developer"]) == 2  # WhatsApp and YouTube; the 1-second glance is a flicker
    # For a reactive job chat is the work: only YouTube leaves it.
    assert b.interruptions(b.classify(tl, DEV_LABELS, SKILLS["sales"]), SKILLS["sales"]) == 1


def test_a_reactive_jobs_crm_and_chat_loop_is_not_interrupted():
    tl = [seg(i, 1, *(("domain", "chat.engosoft.com") if i % 2 else ("domain", "engosoft.com"))) for i in range(120)]
    m = b.compute_metrics(facts(tl), DEV_LABELS, SKILLS["operation"])
    assert m["switches_per_hour"] == 59.5 and m["interruptions_per_hour"] == 0.0


def test_fragmented_reads_interruptions_and_old_days_keep_the_old_rule():
    base = {"start": "09:00", "end": "17:00", "active_min": 360, "idle_pct": 10, "focus_blocks": 0, "longest_focus_min": 10,
            "deep_work_min": 0, "switches_per_hour": 120.0, "communication_pct": 20, "production_pct": 70, "non_work_pct": 5,
            "longest_idle_min": 10, "peak_hour": 11}
    dev = SKILLS["developer"]
    assert b.pattern_of({**base, "interruptions_per_hour": 3.0}, dev) == "steady"
    assert b.pattern_of({**base, "interruptions_per_hour": 15.0}, dev) == "fragmented"
    assert b.pattern_of(base, dev) == "fragmented"  # stored before ticket 167: raw switches


def test_the_model_and_the_comparisons_read_breaks_not_raw_switches():
    m = b.compute_metrics(facts(dev_loop(120)), DEV_LABELS, SKILLS["developer"])
    old_days = {"days": 5, **{k: v for k, v in m.items() if k != "interruptions_per_hour"}, "switches_per_hour": 20.0}
    words = b.context({"pattern": "deep_focus", "metrics": m, "role_norm": None, "baseline": old_days}, SKILLS["developer"])
    assert "switching" not in words["today"] and words["today"]["breaks_from_work"] == "few"
    assert "breaks_from_work" not in words.get("vs_usual", {})  # no stored figure to compare with
    assert "interruptions_per_hour" in b.METRIC_KEYS
    assert b.medians([{"interruptions_per_hour": 2.04}, {"interruptions_per_hour": 2.0}])["interruptions_per_hour"] == 2.0


def test_a_day_stored_before_ticket_167_has_no_breaks_word():
    m = {"start": "09:00", "end": "17:00", "active_min": 360, "idle_pct": 10, "focus_blocks": 2, "longest_focus_min": 50,
         "deep_work_min": 120, "switches_per_hour": 30.0, "communication_pct": 20, "production_pct": 70, "non_work_pct": 5,
         "longest_idle_min": 10, "peak_hour": 11}
    words = b.context({"pattern": "steady", "metrics": m, "role_norm": None, "baseline": None}, SKILLS["developer"])
    assert "breaks_from_work" not in words["today"] and "switching" not in words["today"]


# ── AI tools are work ──────────────────────────────────────────────────


def test_ai_tools_are_never_non_work_or_neutral():
    labels = {
        ("domain", "chatgpt.com"): {"label": "non_work", "category": "chatbot"},
        ("app", "ChatGPT"): {"label": "neutral", "category": "app"},
        ("domain", "gemini.google.com"): {"label": "non_work", "category": "chatbot"},
        ("app", "Claude"): {"label": "core", "category": "AI coding agent"},
        ("domain", "youtube.com"): {"label": "non_work", "category": "video streaming"},
    }
    out = with_ai_tools_as_work(labels)
    assert out[("domain", "chatgpt.com")]["label"] == "supporting"
    assert out[("app", "ChatGPT")]["label"] == "supporting"
    assert out[("domain", "gemini.google.com")]["label"] == "supporting"
    assert out[("app", "Claude")] == labels[("app", "Claude")]  # core stays core
    assert out[("domain", "youtube.com")]["label"] == "non_work"
    assert labels[("domain", "chatgpt.com")]["label"] == "non_work"  # the input is not changed


def test_concerns_and_watch_readings_that_blame_ai_tools_are_dropped():
    narrative = {"summary": "s", "role_fit": "r", "highlights": ["Used ChatGPT to draft the API"],
                 "concerns": ["وجدت فترات انشغال خارج الأدوات الإنتاجية الأساسية، خاصة في ChatGPT وYouTube",
                              "اعتماد كبير على أدوات الذكاء الاصطناعي",
                              "فترة مشاهدة فيديوهات ترفيهية على YouTube"]}
    insights = [{"kind": "watch", "title": "تنقل بين Claude وCode", "detail": "d"},
                {"kind": "strength", "title": "استخدام Codex في بناء الميزة", "detail": "d"},
                {"kind": "watch", "title": "خمول طويل بعد الظهر", "detail": "d"}]
    out, kept = drop_ai_blame(narrative, insights)
    assert out["concerns"] == ["فترة مشاهدة فيديوهات ترفيهية على YouTube"]
    assert out["highlights"] == narrative["highlights"]
    assert [i["title"] for i in kept] == ["استخدام Codex في بناء الميزة", "خمول طويل بعد الظهر"]
    assert not names_ai_tool("Updating SCHEDULE REPORT - 2026.xlsx")


async def test_the_write_step_drops_ai_blame_from_the_models_answer(day):
    class LLM:
        async def analyse_day(self, context, language):
            return DayInsight.model_validate({
                "summary": "s", "role_fit": "r", "highlights": [],
                "concerns": ["Time on ChatGPT without a clear link to work", "Entertainment videos on YouTube"],
                "tasks": [], "ai_assistant_use": [], "expected_work": "e", "match": "matches", "match_reason": "m",
                "behavior_insights": [{"kind": "watch", "title": "Heavy Gemini use", "detail": "d"},
                                      {"kind": "neutral", "title": "Chat-heavy day", "detail": "d"}],
            })

    g = DayAnalysis(SimpleNamespace(timezone=TZ, analyse_model="m", target_active_hours=6), None, None, LLM())
    st = {"person": day["person"], "facts": day["facts"], "labels": day["labels"], "metrics": day["metrics"],
          "behavior": day["behavior"], "language": "en"}
    out = await g.write(st)
    assert out["narrative"]["concerns"] == ["Entertainment videos on YouTube"]
    assert [i["title"] for i in out["behavior"]["insights"]] == ["Chat-heavy day"]


def test_the_prompts_say_ai_tools_and_the_work_loop_are_work():
    for rule in ("R10. AI tools are work in every job", "R11. A concern needs evidence", "R12. Moving between the job's own tools"):
        assert rule in ANALYSE_SYSTEM
    assert "never neutral or non_work" in CLASSIFY_SYSTEM


def test_switching_blame_is_dropped_unless_the_day_was_broken_up():
    from bibo_ai.graph import drop_switch_blame

    narrative = {"concerns": ["التنقل بين Zoho Mail وOdoo كان موجودًا لكنه لم يتحول إلى كتلة عمل واضحة",
                              "البيانات تُظهر اعتمادًا كبيرًا على التبديل السريع بين الأدوات",
                              "فترة مشاهدة فيديوهات ترفيهية على YouTube"]}
    insights = [{"kind": "watch", "title": "Frequent switching", "detail": "d"},
                {"kind": "strength", "title": "تنقل سريع بين العملاء", "detail": "d"}]
    calm = {"pattern": "steady", "metrics": {"interruptions_per_hour": 0.0}}
    out, kept = drop_switch_blame(narrative, insights, calm)
    assert out["concerns"] == ["فترة مشاهدة فيديوهات ترفيهية على YouTube"]
    assert [i["kind"] for i in kept] == ["strength"]
    for broken in ({"pattern": "fragmented", "metrics": {"interruptions_per_hour": 4.0}},
                   {"pattern": "mixed", "metrics": {"interruptions_per_hour": 16.3}},
                   {"pattern": "steady", "metrics": {"switches_per_hour": 90.0}}):  # stored before ticket 167
        assert drop_switch_blame(narrative, insights, broken) == (narrative, insights)
