import pytest

from bibo_ai.evaluate import (
    arabic_share, candidate_tasks, compare, cost, coverage, invalid_ids, jaccard, monthly_cost, parse, price_of,
    prose_numbers, reference_tasks, relation_agreement, summarise, summary_line, table,
)

EVIDENCE = [
    {"id": 1, "kind": "site", "source": "chat.engosoft.com", "title": "Chatwoot", "seconds": 6000, "first": "09:00", "last": "18:00"},
    {"id": 2, "kind": "site", "source": "engosoft.com", "title": "Odoo - Attendees", "seconds": 1200, "first": "10:00", "last": "11:00"},
    {"id": 3, "kind": "site", "source": "onedrive.live.com", "title": "SCHEDULE REPORT - 2026.xlsx", "seconds": 600, "first": "12:00", "last": "13:00"},
    {"id": 4, "kind": "site", "source": "youtube.com", "title": "Match highlights", "seconds": 600, "first": "15:00", "last": "15:10"},
]


def task(title, ids, relation="core"):
    return {"title": title, "detail": "d", "item_ids": ids, "relation": relation, "confidence": "high"}


def insight(tasks, **kw):
    return {"summary": kw.get("summary", "s"), "role_fit": "r", "highlights": kw.get("highlights", []), "concerns": [],
            "tasks": tasks, "ai_assistant_use": [], "expected_work": "e", "match": kw.get("match", "matches"), "match_reason": "m"}


REFERENCE = {
    "work": {
        "match": "matches",
        "tasks": [
            {"title": "Chats", "minutes": 100, "relation": "core", "evidence": [{"source": "chat.engosoft.com", "title": "Chatwoot - Personal"}]},
            {"title": "Attendance", "minutes": 20, "relation": "core", "evidence": [{"source": "engosoft.com", "title": "Odoo - Attendees"}]},
            {"title": "Report", "minutes": 10, "relation": "supporting", "evidence": [{"source": "onedrive.live.com", "title": "SCHEDULE REPORT - 2026.xlsx"}]},
            {"title": "Video", "minutes": 10, "relation": "non_work", "evidence": [{"source": "youtube.com", "title": "Match highlights"}]},
        ],
    }
}


def test_prices_and_cost():
    assert price_of("gpt-5.4-mini") == (0.75, 4.50)
    assert price_of("gpt-5.4-mini-2026-03-17") == (0.75, 4.50)
    assert price_of("gpt-5.5") == (5.00, 30.00)
    assert price_of("gpt-4o") is None and cost("gpt-4o", 1, 0, 1) is None
    # 2,500 tokens: 1,500 fresh + 1,000 cached at 10 %; 1,000 output.
    assert cost("gpt-5.4-mini", 2500, 1000, 1000) == pytest.approx((1500 * 0.75 + 1000 * 0.075 + 1000 * 4.5) / 1e6)
    assert monthly_cost(0.01) == pytest.approx(0.01 * 60 * 7 * 22)


def test_invalid_ids_counts_unknown_and_reused_once_per_task():
    ins = insight([task("a", [1, 2, 2, 99]), task("b", [2, 3]), task("c", [77])])
    assert invalid_ids(ins, {1, 2, 3, 4}) == {"unknown": 2, "reused": 1}


def test_coverage_is_cited_minutes_over_all_evidence_minutes():
    assert coverage([100, 20], EVIDENCE) == pytest.approx(120 / 140)
    assert coverage([500], EVIDENCE) == 1.0
    assert coverage([10], []) is None


def test_numbers_in_prose_skip_names_from_the_evidence():
    names = " ".join(e["title"] for e in EVIDENCE)
    ins = insight([], summary="Worked on SCHEDULE REPORT - 2026.xlsx for 3 hours, 45% of the day", highlights=["at 10:30"])
    assert prose_numbers(ins, names) == 4  # 3, 45, 10, 30 — not 2026
    assert prose_numbers(insight([], summary="معظم اليوم ٣ ساعات"), names) == 1  # Arabic-Indic digits count


def test_arabic_share():
    assert arabic_share({"summary": "متابعة محادثات العملاء", "highlights": ["حضور الفعاليات"]}) == 1.0
    assert 0.4 < arabic_share({"summary": "متابعة Chatwoot"}) < 0.7
    assert arabic_share({"summary": "", "highlights": []}) is None


def test_jaccard():
    assert jaccard({1, 2}, {2, 3}) == pytest.approx(1 / 3)
    assert jaccard(set(), set()) == 0.0


def test_reference_tasks_map_titles_to_ids_even_after_a_cleaning_change():
    ref = reference_tasks(REFERENCE["work"], EVIDENCE)
    assert [t["ids"] for t in ref] == [{1}, {2}, {3}, {4}]  # "Chatwoot - Personal" is cleaned to "Chatwoot"


def test_candidate_tasks_follow_finish_work():
    cand = candidate_tasks(insight([task("a", [1, 99]), task("b", [1]), task("c", [2, 3], "supporting")]), EVIDENCE)
    assert [(t["title"], t["ids"], t["minutes"]) for t in cand] == [("a", {1}, 100), ("c", {2, 3}, 30)]


def test_relation_agreement_on_the_three_biggest_reference_tasks():
    ref = reference_tasks(REFERENCE["work"], EVIDENCE)
    same = candidate_tasks(insight([task("x", [1]), task("y", [2]), task("z", [3], "supporting")]), EVIDENCE)
    assert relation_agreement(ref, same) == 1.0
    # One relation differs, one reference task has no overlapping candidate.
    other = candidate_tasks(insight([task("x", [1]), task("y", [2], "supporting")]), EVIDENCE)
    assert relation_agreement(ref, other) == pytest.approx(1 / 3)
    assert relation_agreement([], other) is None


def test_compare_and_summary():
    good = insight([task("Chats", [1]), task("Attendance", [2]), task("Report", [3], "supporting")], summary="معظم اليوم")
    m = compare(good, EVIDENCE, EVIDENCE, REFERENCE, "ar")
    assert (m["tasks"], m["ref_tasks"]) == (3, 4)
    assert m["coverage"] == pytest.approx(130 / 140)
    assert m["ref_coverage"] == pytest.approx(140 / 140)
    assert m["invalid_ids"] == {"unknown": 0, "reused": 0}
    assert m["match_agrees"] and m["relation_agreement"] == 1.0
    usage = {"input_tokens": 2400, "cached_tokens": 0, "output_tokens": 900, "cost": cost("gpt-5.4-mini", 2400, 0, 900)}
    rows = [
        {"user_id": "u1", "name": "A", "skill": "operation", "ok": True, "metrics": m, "usage": usage},
        {"user_id": "u2", "name": "B", "skill": "sales", "ok": False, "error": "TimeoutError"},
    ]
    s = summarise(rows)
    assert (s["days"], s["ok"], s["invalid_ids"]) == (2, 1, 0)
    assert s["monthly_cost"] == pytest.approx(usage["cost"] * 9240)
    out = table(rows) + "\n" + summary_line(s, "gpt-5.4-mini", "medium")
    assert "FAIL" in out and "operation" in out and "/month" in out


def test_cli_arguments():
    a = parse(["--day", "2026-12-07", "--limit", "5", "--effort", "low"])
    assert (a.day, a.limit, a.effort, a.model, a.ref_model, a.out) == ("2026-12-07", 5, "low", None, "gpt-5.5", None)
    with pytest.raises(SystemExit):
        parse(["--day", "2026-12-07", "--effort", "extreme"])
