from bibo_ai.graph import finish_work

EVIDENCE = [
    {"id": 1, "kind": "app", "source": "Figma", "title": "Nile Co poster", "path": None, "seconds": 3600, "first": "09:10", "last": "12:00"},
    {"id": 2, "kind": "site", "source": "behance.net", "title": "Poster ideas", "path": "/search", "seconds": 600, "first": "08:50", "last": "09:05"},
    {"id": 3, "kind": "site", "source": "chatgpt.com", "title": "Slogans for Nile Co", "path": "/c", "seconds": 900, "first": "13:00", "last": "13:40"},
    {"id": 4, "kind": "site", "source": "youtube.com", "title": "Match highlights", "path": "/watch", "seconds": 300, "first": "15:00", "last": "15:05"},
]


def task(title, ids, relation="core", confidence="high"):
    return {"title": title, "detail": "d", "item_ids": ids, "relation": relation, "confidence": confidence}


def insight(tasks, **kw):
    return {"tasks": tasks, "ai_assistant_use": kw.get("ai", []), "expected_work": "Designs.", "match": "matches", "match_reason": "Yes."}


def test_minutes_and_times_come_from_the_cited_items():
    w = finish_work(insight([task("Poster", [1, 2])]), EVIDENCE)
    t = w["tasks"][0]
    assert t["minutes"] == 70
    assert (t["first"], t["last"]) == ("08:50", "12:00")
    assert t["evidence"] == [{"source": "Figma", "title": "Nile Co poster"}, {"source": "behance.net", "title": "Poster ideas"}]


def test_invalid_ids_are_dropped_and_empty_tasks_removed():
    w = finish_work(insight([task("Ghost", [99, 100]), task("Slogans", [3, 42])]), EVIDENCE)
    assert [t["title"] for t in w["tasks"]] == ["Slogans"]
    assert w["tasks"][0]["minutes"] == 15


def test_an_item_counts_for_one_task_only():
    w = finish_work(insight([task("Poster", [1]), task("Poster again", [1]), task("Fun", [4, 4], "non_work")]), EVIDENCE)
    assert [t["title"] for t in w["tasks"]] == ["Poster", "Fun"]
    assert w["tasks"][1]["minutes"] == 5


def test_tasks_are_capped_and_sorted_by_minutes():
    w = finish_work(insight([task(f"t{i}", [i]) for i in (4, 3, 2, 1)] + [task("x", [1])] * 10), EVIDENCE)
    assert [t["title"] for t in w["tasks"]] == ["t1", "t3", "t2", "t4"]


def test_assistant_use_and_match_pass_through_cleaned():
    w = finish_work(insight([], ai=[{"tool": "ChatGPT", "topics": ["Slogans for Nile Co", " "]}, {"tool": " ", "topics": []}]), EVIDENCE)
    assert w["ai_assistant_use"] == [{"tool": "ChatGPT", "topics": ["Slogans for Nile Co"]}]
    assert w["match"] == "matches" and w["expected_work"] == "Designs."
    assert w["tasks"] == []
