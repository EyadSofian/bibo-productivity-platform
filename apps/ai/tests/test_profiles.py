from datetime import date

from bibo_ai.profiles import count_themes, median_clock, pick_reports, summarise, tasks_by_day

BY_DAY = {
    "2026-12-06": [{"title": "Nile poster", "minutes": 120, "relation": "core"}, {"title": "Email", "minutes": 20, "relation": "supporting"}],
    "2026-12-07": [{"title": "Nile poster v2", "minutes": 90, "relation": "core"}],
}


def test_themes_are_counted_from_their_references():
    themes = [
        {"theme": "Nile campaign", "detail": "d", "source_refs": [{"day": "2026-12-06", "index": 0}, {"day": "2026-12-07", "index": 0}]},
        {"theme": "Mail", "detail": "d", "source_refs": [{"day": "2026-12-06", "index": 1}]},
    ]
    out = count_themes(themes, BY_DAY)
    assert out[0] == {"theme": "Nile campaign", "detail": "d", "days": 2, "minutes": 210, "relation": "core",
                      "examples": ["Nile poster", "Nile poster v2"]}
    assert (out[1]["theme"], out[1]["days"], out[1]["minutes"]) == ("Mail", 1, 20)


def test_bad_or_repeated_references_are_dropped():
    themes = [
        {"theme": "A", "detail": "", "source_refs": [{"day": "2026-12-06", "index": 0}]},
        {"theme": "B", "detail": "", "source_refs": [{"day": "2026-12-06", "index": 0}, {"day": "2026-12-01", "index": 0}, {"day": "2026-12-07", "index": 5}]},
    ]
    assert [t["theme"] for t in count_themes(themes, BY_DAY)] == ["A"]


def test_median_clock():
    assert median_clock(["09:00", "10:00", None, "09:30"]) == "09:30"
    assert median_clock(["09:00", "10:00"]) == "09:30"
    assert median_clock([None]) is None


def report(score, first="09:00", last="17:00", tasks=None, apps=None):
    return {
        "metrics": {"score": score, "verdict": "mixed", "active_hours": 5.0, "idle_pct": 20, "focus_pct": 70, "first_activity": first, "last_activity": last},
        "apps": apps or [{"name": "Figma", "minutes": 100, "label": "core"}],
        "sites": [],
        "work": {"tasks": tasks or []},
    }


def test_profile_summary_uses_the_requested_language_and_measured_values():
    rows = [
        {"day": date(2026, 12, 1), "language": "ar", "report": report(50)},
        {"day": date(2026, 12, 1), "language": "en", "report": report(60)},
        {"day": date(2026, 12, 7), "language": "ar", "report": report(80, "10:00", "18:00", tasks=[{"title": "T", "minutes": 5, "relation": "core"}])},
    ]
    reports = pick_reports(rows, "en")
    assert [r["metrics"]["score"] for _, r in reports] == [60, 80]
    p = summarise({"user_id": "u", "name": "N", "job": "Designer"}, reports, date(2026, 12, 8))
    assert p["days_with_data"] == 2
    assert p["averages"]["score"] == 70
    assert p["typical_day"] == {"first_activity": "09:30", "last_activity": "17:30"}
    assert p["top_apps"] == [{"name": "Figma", "minutes": 200, "days": 2, "label": "core"}]
    assert [t["day"] for t in p["trend"]] == ["2026-12-07"]  # 12-01 is outside the last 7 days
    assert tasks_by_day(reports) == {"2026-12-07": [{"title": "T", "minutes": 5, "relation": "core"}]}
