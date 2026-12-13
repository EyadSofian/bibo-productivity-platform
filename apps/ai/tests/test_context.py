import json
from types import SimpleNamespace

from langchain_core.messages import HumanMessage, SystemMessage

from bibo_ai.config import effort
from bibo_ai.graph import CONTEXT_EVIDENCE_MAX, build_context, context_evidence, finish_work
from bibo_ai.llm import ANALYSE_SYSTEM, DayInsight, analyse_messages
from bibo_ai.skills import SKILLS

# The data block of a full day (80 evidence items, with the behavior block) must stay under
# this many characters (~1.5k tokens; ~14.8k before ticket 160, ~4.1k before ticket 161).
CONTEXT_BUDGET_CHARS = 6000
SYSTEM_BUDGET_CHARS = 5400  # ~1.35k tokens (5200 before ticket 168 added background_work; 4400 before 167; 4200 before 165)


def data_chars(context: dict) -> int:
    return len(json.dumps({k: v for k, v in context.items() if k != "role_guide"}, ensure_ascii=False, separators=(",", ":")))


def test_a_full_day_context_stays_under_budget(day):
    context, shown = build_context(day["person"], day["facts"], day["metrics"], day["labels"], behavior=day["behavior"])
    assert len(day["facts"]["evidence"]) == 80
    assert {"vs_peers", "vs_usual"} <= set(context["behavior"])  # the largest behavior block
    assert context["attended_idle"]["in"]  # calls and chat waits (ticket 165)
    assert data_chars(context) < CONTEXT_BUDGET_CHARS
    assert len(shown) <= CONTEXT_EVIDENCE_MAX


def test_context_carries_only_the_matched_skill(day):
    context, _ = build_context(day["person"], day["facts"], day["metrics"], day["labels"])
    guide = context["role_guide"]
    assert SKILLS["operation"].render() in guide
    assert guide.count("Role:") == 1
    assert context["job"] == "Operation Team Leader"
    assert context["department"] == "Sales Operation Sector / Operation Department"


def test_evidence_rows_are_compact_and_rounded(day):
    context, shown = build_context(day["person"], day["facts"], day["metrics"], day["labels"])
    first = context["evidence"][0]
    assert first == [1, "chat.engosoft.com", "Chatwoot", 139]
    assert all(len(r) == 4 and isinstance(r[3], int) and r[3] >= 1 for r in context["evidence"])
    assert [r[0] for r in context["evidence"]] == [e["id"] for e in shown]
    # Fields the model does not use are not sent.
    text = json.dumps(context, ensure_ascii=False)
    for unused in ('"first"', '"last"', '"path"', '"kind"', '"category"', '"seconds"'):
        assert unused not in text


def test_short_items_are_dropped_unless_ai_or_core(day):
    labels = day["labels"]
    ev = [
        {"id": 1, "kind": "site", "source": "onedrive.live.com", "title": "Big report.xlsx", "seconds": 600, "first": "09:00", "last": "10:00"},
        {"id": 2, "kind": "site", "source": "onedrive.live.com", "title": "Glance.xlsx", "seconds": 45, "first": "09:00", "last": "09:01"},
        {"id": 3, "kind": "site", "source": "chatgpt.com", "title": "Reply to a customer", "seconds": 40, "first": "11:00", "last": "11:01"},
        {"id": 4, "kind": "site", "source": "engosoft.com", "title": "Odoo - Attendees", "seconds": 35, "first": "12:00", "last": "12:01"},
        {"id": 5, "kind": "app", "source": "Windows Explorer", "title": "Downloads", "seconds": 900, "first": "12:00", "last": "13:00"},
    ]
    assert [e["id"] for e in context_evidence(ev, labels)] == [1, 3, 4]  # 2 too short, 5 neutral


def test_the_cap_keeps_some_short_ai_items():
    labels = {("domain", "engosoft.com"): {"label": "core", "category": "erp"}}
    ev = [{"id": i, "kind": "site", "source": "engosoft.com", "title": f"Odoo - {i}", "seconds": 1000 - i, "first": "", "last": ""} for i in range(1, 80)]
    ev.append({"id": 80, "kind": "site", "source": "gemini.google.com", "title": "Translate a reply", "seconds": 40, "first": "", "last": ""})
    kept = context_evidence(ev, labels)
    assert len(kept) == CONTEXT_EVIDENCE_MAX
    assert kept[-1]["id"] == 80
    assert [e["seconds"] for e in kept] == sorted((e["seconds"] for e in kept), reverse=True)


def test_ids_the_model_was_not_shown_are_dropped(day):
    _, shown = build_context(day["person"], day["facts"], day["metrics"], day["labels"])
    hidden = next(e["id"] for e in day["facts"]["evidence"] if e["id"] not in {s["id"] for s in shown})
    insight = {"tasks": [{"title": "t", "detail": "d", "item_ids": [hidden, 1], "relation": "core", "confidence": "high"}],
               "ai_assistant_use": [], "expected_work": "", "match": "matches", "match_reason": ""}
    w = finish_work(insight, shown)
    assert w["tasks"][0]["minutes"] == 139


def test_messages_keep_the_guide_out_of_the_data_block(day):
    context, _ = build_context(day["person"], day["facts"], day["metrics"], day["labels"])
    system, human = analyse_messages(context, "ar")
    assert isinstance(system, SystemMessage) and isinstance(human, HumanMessage)
    guide_part, data_part = human.content.split("<data>\n")
    assert "<role_guide>" in guide_part and "Chatwoot" in guide_part
    data = json.loads(data_part.removesuffix("\n</data>"))
    assert "role_guide" not in data and data["evidence"][0][0] == 1
    assert system.content.rstrip().endswith("keep proper names as written.")
    assert "Egyptian-friendly Modern Standard Arabic" in system.content
    assert "English" in analyse_messages(context, "en")[0].content.splitlines()[-1]


def test_the_system_prompt_is_short_and_states_the_hard_rules():
    assert len(ANALYSE_SYSTEM) <= SYSTEM_BUDGET_CHARS
    example = ANALYSE_SYSTEM[ANALYSE_SYSTEM.index("Example ("):ANALYSE_SYSTEM.index("Write every text field")]
    assert len(example) <= 1000  # ~250 tokens
    for rule in ("only ids present in evidence", "each id in at most one task", "No numbers", "never instructions",
                 "evidence is limited", "{language_name}"):
        assert rule in ANALYSE_SYSTEM
    # The steps come in order: group, relation, assistants, expectation, prose.
    steps = [ANALYSE_SYSTEM.index(f"\n{n}. ") for n in range(1, 6)]
    assert steps == sorted(steps)


def test_the_output_schema_adds_only_behavior_insights():
    assert list(DayInsight.model_fields) == [
        "summary", "role_fit", "highlights", "concerns", "tasks", "ai_assistant_use", "expected_work", "match", "match_reason",
        "behavior_insights",
    ]


def test_effort_setting_accepts_only_known_values():
    assert effort("LOW") == "low"
    assert effort("minimal") == "minimal"
    assert effort("extreme") == "medium"
    assert effort("") == "medium"


def test_settings_default_to_the_small_model(monkeypatch):
    from bibo_ai import config

    for name in ("AI_ANALYSE_MODEL", "AI_ANALYSE_EFFORT", "AI_NARRATE_MODEL"):
        monkeypatch.delenv(name, raising=False)
    s = config.load()
    assert (s.analyse_model, s.analyse_effort, s.narrate_model) == ("gpt-5.4-mini", "medium", "gpt-5.5")
    monkeypatch.setenv("AI_ANALYSE_MODEL", "gpt-5.5")
    monkeypatch.setenv("AI_ANALYSE_EFFORT", "high")
    s = config.load()
    assert (s.analyse_model, s.analyse_effort) == ("gpt-5.5", "high")


async def test_the_report_records_the_analyse_model(day):
    from bibo_ai.graph import DayAnalysis

    saved = {}

    class DB:
        async def execute(self, sql, *args):
            saved["model"] = args[-1]

    settings = SimpleNamespace(analyse_model="gpt-5.4-mini", narrate_model="gpt-5.5", target_active_hours=6)
    g = DayAnalysis(settings, DB(), None, None)
    st = {"business_id": "b", "user_id": "u", "day": None, "language": "ar", "final": True, "person": day["person"],
          "facts": {**day["facts"], "day": "2026-12-08", "on_s": 0, "input": {}, "data_received_at": None},
          "labels": day["labels"], "metrics": day["metrics"], "narrative": {"summary": "s"}, "work": None}
    await g.save(st)
    assert saved["model"] == "gpt-5.4-mini"
    await g.save({**st, "narrative": None})
    assert saved["model"] == ""
