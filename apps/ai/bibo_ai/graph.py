"""The daily analysis as a LangGraph workflow.

    load ──▶ label ──▶ score ──┬──▶ write ──▶ save
                               └──────────────▶ save   (not enough data: no model call)

It is a fixed pipeline, not an agent loop: every step is known in advance, so
it is cheaper, faster and easier to test. The model is used in two places only
(labelling new app/site names for a job, and one call that writes the text and
infers the day's tasks from the evidence items); every number comes from
`facts`, `scoring` and `finish_work` here.

The analysis call gets a compact context (`build_context`, ticket 160): the
role skill matching the person's job, and only the evidence worth reading, so a
small model can do it well and cheaply.

Behavior (ticket 161, `behavior.py`): how the day was worked (focus blocks,
switching, communication share, pattern) is computed in `score` from the
foreground timeline and the labels, set against peers in the same role and the
person's own previous days (medians of stored reports, read in `load`), and given
to the same single model call in words; the model returns `behavior_insights`.

Idle (ticket 165): `score` splits the day's idle into attended low-input work in the
job's own tools and away time (`behavior.idle_split`, by the person's skill); the
score, the metrics and the model's words count only away time as idle.

Screens (ticket 166): the report's `screens` says how many monitors the day used and
what the secondary ones showed (`secondary_top`, ≤5 apps by minutes); the model gets
the same in words ("a meeting was open on the second screen for most of the
afternoon"), and idle explained by a second screen is credited "(screen 2)".

Background work (ticket 168): idle time a known work process covered (Claude Code,
Codex, a build, a render, a call, voice control; measured by the agent from CPU use)
is work with no time cap: `work_hours.background_work_hours`, the processes in
`background_contexts`, `hourly[].background_work_min`, and in the model's words
("Claude Code ran in the background for about three hours while input was low").

AI tools are work (ticket 167): the company's people work through ChatGPT, Claude,
Codex, Gemini and the like in every department, so an AI assistant is never labelled
non-work or neutral (`with_ai_tools_as_work`, applied to cached labels too), and a
concern or "watch" reading that names one is dropped (`drop_ai_blame`).
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from collections import defaultdict
from datetime import date, timedelta
from typing import Any, TypedDict

from langgraph.graph import END, START, StateGraph
from langgraph.types import RetryPolicy

from . import behavior as behavior_mod
from .config import Settings
from .db import Database
from .directory import Directory
from .facts import clean_prose, day_facts, is_browser
from .llm import LLM
from .names import normalize
from .scoring import compute, units
from .shared import AIUnavailable
from .skills import CALL_TOOLS, MEETING_TOOLS, Skill, passive_hits, role_guide, skill_for

log = logging.getLogger(__name__)
CLASSIFY_BATCH = 40
MAX_TASKS = 8
TASK_EVIDENCE = 10
MAX_BEHAVIOR_INSIGHTS = 4
REPORT_EVIDENCE = 30
# Evidence sent to the analysis model: items shorter than this are left out unless
# they are an AI assistant or one of the job's core tools, and at most this many.
CONTEXT_MIN_S = 60
CONTEXT_EVIDENCE_MAX = 60
AI_ASSISTANTS = (
    "chatgpt", "openai.com", "gemini", "claude", "copilot", "perplexity", "deepseek", "codex",
    "aistudio.google", "notebooklm", "grok", "poe.com", "manus.im",
)


class DayState(TypedDict, total=False):
    business_id: str
    user_id: str
    day: date
    language: str
    final: bool
    with_text: bool
    person: dict
    facts: dict
    labels: dict
    metrics: dict
    history: list
    behavior: dict | None
    idle: dict
    narrative: dict | None
    work: dict | None
    report: dict
    ai_error: str | None


SYSTEM_SURFACES = (
    "bebo productivity", "bibotracking", "employeetrack", "ctracking",  # the tracker itself
    "lockapp", "loginwindow", "screensaver", "application frame host", "shell experience host",
)


def ai_failure(exc: Exception, step: str, st: DayState) -> str:
    """The model is optional for a report: log why it failed and carry on with the numbers."""
    if isinstance(exc, AIUnavailable):  # already logged once, with its cause
        return exc.code
    log.error("%s failed for %s on %s", step, st["user_id"], st["day"], exc_info=exc)
    return "failed"


def is_system_surface(name: str) -> bool:
    n = name.lower()
    return any(s in n for s in SYSTEM_SURFACES)


def person_skill(person: dict) -> Skill:
    return skill_for(person.get("job"), person.get("department"), person.get("department_path"))


def role_key(person: dict) -> str:
    return normalize(person.get("job") or person.get("department") or "unknown")[:120] or "unknown"


AI_WORDS_AR = ("الذكاء الاصطناعي", "شات جي بي تي", "جي بي تي", "كلود", "كودكس", "جيميناي", "جيمناي")


def with_ai_tools_as_work(labels: dict) -> dict:
    """AI assistants and agents are work tools in every job here (ticket 167): a cached
    label of non_work or neutral for one is raised to supporting; core stays core."""
    out = dict(labels)
    for (kind, name), meta in labels.items():
        if is_ai_assistant(name) and meta.get("label") not in ("core", "supporting"):
            out[(kind, name)] = {**meta, "label": "supporting", "category": "AI assistant"}
    return out


def names_ai_tool(text: str) -> bool:
    t = (text or "").lower()
    return is_ai_assistant(t) or any(w in t for w in AI_WORDS_AR)


def drop_ai_blame(narrative: dict, insights: list[dict]) -> tuple[dict, list[dict]]:
    """Concerns and "watch" readings that name an AI tool are dropped (ticket 167): using
    them is how this company works, so the small model's habit of counting them as time
    outside the work tools must not reach the manager."""
    concerns = [c for c in narrative.get("concerns") or [] if not names_ai_tool(c)]
    kept = [i for i in insights if not (i["kind"] == "watch" and names_ai_tool(f"{i['title']} {i['detail']}"))]
    return {**narrative, "concerns": concerns}, kept


SWITCH_TALK = re.compile(
    r"التبديل|التنقل|تنقل|تبديل|تبدل|كتل(?:ة)? عمل|دفعات عمل|switch|jumping between|fragment|long(?:er)? blocks", re.I)
# Breaks out of work per hour from which a word on switching may stand ("frequent" in the model's words).
SWITCH_BLAME_MIN = 10


def drop_switch_blame(narrative: dict, insights: list[dict], behavior: dict | None) -> tuple[dict, list[dict]]:
    """Concerns and "watch" readings about switching or missing long blocks are dropped
    unless the day really was broken up (ticket 167): the fragmented pattern, or frequent
    breaks out of the work. Moving between the job's own tools is the work."""
    m = (behavior or {}).get("metrics") or {}
    breaks = m.get("interruptions_per_hour")
    if breaks is None or (behavior or {}).get("pattern") == "fragmented" or breaks >= SWITCH_BLAME_MIN:
        return narrative, insights
    concerns = [c for c in narrative.get("concerns") or [] if not SWITCH_TALK.search(c)]
    kept = [i for i in insights if not (i["kind"] == "watch" and SWITCH_TALK.search(f"{i['title']} {i['detail']}"))]
    return {**narrative, "concerns": concerns}, kept


def with_system_labels(known: dict, todo: list[dict]) -> dict:
    """System surfaces and the tracker itself are neutral by rule, for every job."""
    for u in todo:
        if (u["kind"], u["name"]) not in known and is_system_surface(u["name"]):
            known[(u["kind"], u["name"])] = {"label": "neutral", "category": "system"}
    return known


class DayAnalysis:
    def __init__(self, settings: Settings, db: Database, directory: Directory, llm: LLM | None) -> None:
        self.s, self.db, self.dir, self.llm = settings, db, directory, llm
        retry = RetryPolicy(max_attempts=2)
        g = StateGraph(DayState)
        g.add_node("load", self.load)
        g.add_node("label", self.label, retry_policy=retry)
        g.add_node("score", self.score)
        g.add_node("write", self.write, retry_policy=retry)
        g.add_node("save", self.save)
        g.add_edge(START, "load")
        g.add_edge("load", "label")
        g.add_edge("label", "score")
        g.add_conditional_edges("score", self.needs_text, {"write": "write", "save": "save"})
        g.add_edge("write", "save")
        g.add_edge("save", END)
        self.graph = g.compile()

    async def run(self, business_id: str, user_id: str, day: date, language: str, final: bool, with_text: bool = True) -> dict:
        state = await self.graph.ainvoke(
            {"business_id": business_id, "user_id": user_id, "day": day, "language": language, "final": final, "with_text": with_text}
        )
        return state["report"]

    # ── nodes ──────────────────────────────────────────────────────────

    async def load(self, st: DayState) -> dict:
        person, facts, history = await asyncio.gather(
            self.dir.person(st["business_id"], st["user_id"]),
            day_facts(self.db, st["business_id"], st["user_id"], st["day"], self.s.timezone),
            self._history(st["business_id"], st["day"], st["language"]),
        )
        if person is None:
            raise LookupError("employee not found in this business")
        return {"person": person, "facts": facts, "history": history}

    async def _history(self, biz: str, day: date, language: str) -> list[dict]:
        """Everyone's stored behavior metrics of the NORM_DAYS final days before `day`, one
        row per person and day (the report's language preferred), for `behavior.norms`."""
        return await self.db.fetch(
            "SELECT DISTINCT ON (user_id, day) user_id::text AS user_id, day, report->'employee' AS employee, "
            "report->'behavior'->'metrics' AS metrics FROM ai.daily_reports "
            "WHERE business_id=%s AND day>=%s AND day<%s AND final "
            "AND jsonb_typeof(report->'behavior'->'metrics')='object' "
            "ORDER BY user_id, day, (language=%s) DESC",
            biz, day - timedelta(days=behavior_mod.NORM_DAYS), day, language,
        )

    async def label(self, st: DayState) -> dict:
        key = role_key(st["person"])
        biz = st["business_id"]
        todo = units(st["facts"])
        known = with_system_labels(await self._labels(biz, key), todo)
        ai_error = None
        missing = [u for u in todo if (u["kind"], u["name"]) not in known]
        if missing and self.llm:
            for i in range(0, len(missing), CLASSIFY_BATCH):
                batch = missing[i : i + CLASSIFY_BATCH]
                items = [{"kind": u["kind"], "name": u["name"], "sample": u["sample"]} for u in batch]
                try:
                    results = await self.llm.classify(st["person"]["job"], st["person"]["department_path"] or st["person"]["department"], items)
                except Exception as exc:
                    ai_error = ai_failure(exc, "label", st)
                    break
                for r in results:
                    await self.db.execute(
                        "INSERT INTO ai.activity_labels (business_id, role_key, kind, name, label, category, reason, model) "
                        "VALUES (%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING",
                        biz, key, r.kind, r.name, r.label, r.category[:80], r.reason[:300], self.s.classify_model,
                    )
            known = {**{k: v for k, v in known.items() if v["category"] == "system"}, **await self._labels(biz, key)}
        return {"labels": with_ai_tools_as_work(known), "ai_error": ai_error}

    async def _labels(self, biz: str, key: str) -> dict:
        rows = await self.db.fetch(
            "SELECT kind, name, label, category FROM ai.activity_labels WHERE business_id=%s AND role_key=%s", biz, key
        )
        return {(r["kind"], r["name"]): {"label": r["label"], "category": r["category"]} for r in rows}

    async def score(self, st: DayState) -> dict:
        skill = person_skill(st["person"])
        idle = behavior_mod.idle_split(st["facts"], st["labels"], skill)
        metrics = compute(st["facts"], st["labels"], self.s.target_active_hours, st["language"], skill, idle)
        return {"metrics": metrics, "idle": idle, "behavior": self._behavior(st, st["labels"], metrics, idle)}

    def _behavior(self, st: DayState, labels: dict, metrics: dict, idle: dict | None = None) -> dict | None:
        """The day's behavior, or None when the day has too little data (as the score)."""
        if metrics["verdict"] == "insufficient_data":
            return None
        skill = person_skill(st["person"])
        return behavior_mod.build(st["facts"], labels, skill, st["user_id"], st.get("history") or [], self.s.timezone, idle)

    def needs_text(self, st: DayState) -> str:
        wanted = st.get("with_text", True) and self.llm is not None
        return "write" if wanted and st["metrics"]["verdict"] != "insufficient_data" else "save"

    async def write(self, st: DayState) -> dict:
        context, shown = build_context(st["person"], st["facts"], st["metrics"], st["labels"], behavior=st.get("behavior"))
        try:
            insight = (await self.llm.analyse_day(context, st["language"])).model_dump()  # type: ignore[union-attr]
        except Exception as exc:
            return {"ai_error": ai_failure(exc, "write", st)}
        narrative = {"summary": clean_prose(insight["summary"]), "role_fit": clean_prose(insight["role_fit"]),
                     "highlights": [clean_prose(x) for x in insight["highlights"][:3]],
                     "concerns": [clean_prose(x) for x in insight["concerns"][:3]]}
        narrative, insights = drop_ai_blame(narrative, behavior_insights(insight))
        narrative, insights = drop_switch_blame(narrative, insights, st.get("behavior"))
        out: dict = {"narrative": narrative, "work": finish_work(insight, shown)}
        if st.get("behavior"):
            out["behavior"] = {**st["behavior"], "insights": insights}
        return out

    async def prepare(self, business_id: str, user_id: str, day: date, language: str) -> dict:
        """Read-only: the analysis context of a day as `write` would build it, from the
        labels already cached (nothing is classified or saved). For evaluation."""
        st: DayState = {"business_id": business_id, "user_id": user_id, "day": day, "language": language}
        st.update(await self.load(st))  # type: ignore[typeddict-item]
        labels = with_ai_tools_as_work(with_system_labels(await self._labels(business_id, role_key(st["person"])), units(st["facts"])))
        p = st["person"]
        skill = person_skill(p)
        idle = behavior_mod.idle_split(st["facts"], labels, skill)
        metrics = compute(st["facts"], labels, self.s.target_active_hours, language, skill, idle)
        behavior = self._behavior(st, labels, metrics, idle)
        context, shown = build_context(p, st["facts"], metrics, labels, skill, behavior)
        return {"person": p, "facts": st["facts"], "labels": labels, "metrics": metrics, "skill": skill.key,
                "behavior": behavior, "context": context, "shown": shown}

    async def save(self, st: DayState) -> dict:
        p, f, m = st["person"], st["facts"], st["metrics"]
        attended_by_hour = (st.get("idle") or {}).get("by_hour") or {}
        background_by_hour = (st.get("idle") or {}).get("background_by_hour") or {}
        report: dict[str, Any] = {
            "employee": {k: p[k] for k in ("user_id", "name", "name_ar", "job", "department", "department_path", "manager")},
            "day": f["day"],
            "final": st["final"],
            "metrics": m,
            "work_hours": {
                "first_activity": f["first_activity"],
                "last_activity": f["last_activity"],
                "span_hours": m["span_hours"],
                "on_hours": round(f["on_s"] / 3600, 2),
                "active_hours": m["active_hours"],
                # idle_* = away (unexplained) idle; raw_idle_* = no input at all (ticket 165).
                "idle_hours": m["idle_hours"],
                "idle_pct": m["idle_pct"],
                "raw_idle_hours": m.get("raw_idle_hours"),
                "raw_idle_pct": m.get("raw_idle_pct"),
                "attended_idle_hours": m.get("attended_idle_hours"),
                "away_idle_hours": m.get("away_idle_hours"),
                "engaged_hours": m.get("engaged_hours"),
                "attended_idle_contexts": m.get("attended_idle_contexts") or [],
                # Work that ran without input (ticket 168), counted in engaged_hours.
                "background_work_hours": m.get("background_work_hours"),
                "background_contexts": m.get("background_contexts") or [],
            },
            "screens": screens_report(f),
            "analysis": st.get("narrative"),
            "work": st.get("work"),
            "behavior": st.get("behavior"),
            "apps": [{"name": a["name"], "minutes": round(a["seconds"] / 60), "label": st["labels"].get(("app", a["name"]), {}).get("label", "browser" if a["browser"] else None)} for a in f["apps"][:12]],
            "sites": [{"domain": d["domain"], "minutes": round(d["seconds"] / 60), "label": st["labels"].get(("domain", d["domain"]), {}).get("label")} for d in f["domains"][:12]],
            "hourly": [{"hour": h["hour"], "active_min": round(h["active_s"] / 60), "idle_min": round(h["idle_s"] / 60),
                        "attended_idle_min": round(attended_by_hour.get(h["hour"], 0) / 60),
                        "background_work_min": round(background_by_hour.get(h["hour"], 0) / 60),
                        "top_app": h["top_app"], "top_site": h["top_domain"]} for h in f["hourly"]],
            "input": f["input"],
            "tasks": f["tasks"],
            "evidence": [
                {"source": e["source"], "title": e["title"], "minutes": round(e["seconds"] / 60), "first": e["first"], "last": e["last"],
                 "kind": e["kind"], "url": e.get("url") if e["kind"] == "site" else None}
                for e in f["evidence"][:REPORT_EVIDENCE]
            ],
            "data_received_at": f["data_received_at"],
        }
        if st.get("ai_error"):  # built without (part of) the model: rebuilt once it answers again
            report["ai_error"] = st["ai_error"]
        await self.db.execute(
            "INSERT INTO ai.daily_reports (business_id, user_id, day, final, language, report, model, built_at) "
            "VALUES (%s,%s,%s,%s,%s,%s::jsonb,%s,now()) ON CONFLICT (business_id, user_id, day, language) DO UPDATE SET "
            "final=EXCLUDED.final, report=EXCLUDED.report, model=EXCLUDED.model, built_at=now()",
            st["business_id"], st["user_id"], st["day"], st["final"], st["language"],
            json.dumps(report, ensure_ascii=False, default=str), self.s.analyse_model if st.get("narrative") else "",
        )
        return {"report": report}


def claim_items(tasks: list[dict], by_id: dict[int, dict]) -> list[tuple[dict, list[int]]]:
    """The model's tasks (at most MAX_TASKS) with the evidence ids each may keep: ids
    that exist and that no earlier task has claimed (an item is counted once).
    A task left without ids is dropped."""
    used: set[int] = set()
    out = []
    for t in tasks[:MAX_TASKS]:
        ids = [i for i in dict.fromkeys(t.get("item_ids") or []) if i in by_id and i not in used]
        if ids:
            used.update(ids)
            out.append((t, ids))
    return out


def evidence_item(e: dict) -> dict:
    """One evidence item as a report shows it under a task. `url` (site items only) is
    the URL of the item's longest visit, as stored, to match page screenshots."""
    return {
        "kind": e["kind"],
        "source": e["source"],
        "title": e["title"],
        "minutes": round(e["seconds"] / 60),
        "first": e.get("first") or None,
        "last": e.get("last") or None,
        "url": e.get("url") if e["kind"] == "site" else None,
    }


def behavior_insights(insight: dict) -> list[dict]:
    """The model's behavior readings, cleaned, at most MAX_BEHAVIOR_INSIGHTS."""
    out = []
    for b in insight.get("behavior_insights") or []:
        title, detail = clean_prose(b.get("title")), clean_prose(b.get("detail"))
        if title or detail:
            out.append({"kind": b.get("kind") if b.get("kind") in ("strength", "watch", "neutral") else "neutral",
                        "title": title, "detail": detail})
    return out[:MAX_BEHAVIOR_INSIGHTS]


def finish_work(insight: dict, evidence: list[dict]) -> dict:
    """The model's reading of the day, with every number computed here.

    `evidence` is what the model was shown. A task keeps only the evidence ids
    that exist and that no earlier task has claimed (an item is counted once); a
    task left without items is dropped. Minutes, first and last come from the
    cited items, never from the model. Titles and details are cleaned of raw file
    names, URL-encoded text and redaction placeholders (`facts.clean_prose`).
    """
    by_id = {e["id"]: e for e in evidence}
    tasks = []
    for t, ids in claim_items(insight.get("tasks", []), by_id):
        items = sorted((by_id[i] for i in ids), key=lambda e: -e["seconds"])
        tasks.append(
            {
                "title": clean_prose(t["title"]) or t["title"].strip(),
                "detail": clean_prose(t["detail"]),
                "minutes": round(sum(e["seconds"] for e in items) / 60),
                "first": min(e["first"] for e in items),
                "last": max(e["last"] for e in items),
                "relation": t["relation"],
                "confidence": t["confidence"],
                "evidence": [evidence_item(e) for e in items[:TASK_EVIDENCE]],
            }
        )
    tasks.sort(key=lambda t: -t["minutes"])
    return {
        "tasks": tasks,
        "ai_assistant_use": [
            {"tool": a["tool"].strip(), "topics": [x.strip() for x in a["topics"] if x.strip()][:8]}
            for a in insight.get("ai_assistant_use", [])
            if a["tool"].strip()
        ],
        "expected_work": insight.get("expected_work", "").strip(),
        "match": insight.get("match", "not_enough_data"),
        "match_reason": insight.get("match_reason", "").strip(),
    }


def is_ai_assistant(source: str) -> bool:
    s = (source or "").lower()
    return any(a in s for a in AI_ASSISTANTS)


def _label_of(labels: dict, item: dict) -> str | None:
    kind = "domain" if item["kind"] == "site" else "app"
    return (labels.get((kind, item["source"])) or {}).get("label")


def context_evidence(evidence: list[dict], labels: dict) -> list[dict]:
    """The evidence items worth the model's attention, biggest first.

    Left out: items of a neutral surface (file manager, settings, lock screen),
    and items under a minute unless they are an AI assistant or a core tool of
    the job. At most CONTEXT_EVIDENCE_MAX items; ids stay as built.
    """
    keep = []
    for e in evidence:
        label = _label_of(labels, e)
        if label == "neutral":
            continue
        if e["seconds"] < CONTEXT_MIN_S and label != "core" and not is_ai_assistant(e["source"]):
            continue
        keep.append(e)
    if len(keep) > CONTEXT_EVIDENCE_MAX:
        # Short AI-assistant items are the smallest; keep a few so their topics survive the cap.
        ai = [e for e in keep[CONTEXT_EVIDENCE_MAX:] if is_ai_assistant(e["source"])][: CONTEXT_EVIDENCE_MAX // 6]
        keep = keep[: CONTEXT_EVIDENCE_MAX - len(ai)] + ai
    return keep


def _department(person: dict) -> str:
    """The unit and its parent: "Board / CEO / Sales Sector / Operation" → "Sales Sector / Operation"."""
    path = [p.strip() for p in (person.get("department_path") or "").split("/") if p.strip()]
    return " / ".join(path[-2:]) if path else (person.get("department") or "unknown")


def build_context(
    person: dict, facts: dict, metrics: dict, labels: dict, skill: Skill | None = None, behavior: dict | None = None
) -> tuple[dict, list[dict]]:
    """The analysis call's input, and the evidence items it shows (for `finish_work`).

    `role_guide` is our own text (the company's systems, the job's skill and its work
    rhythm); the rest is measured data. Evidence rows are [id, source, title, minutes].
    `behavior` (the day's, from `behavior.build`) is sent in words only.
    """
    m = metrics
    skill = skill or person_skill(person)
    shown = context_evidence(facts["evidence"], labels)
    split = behavior_mod.idle_split(facts, labels, skill)
    # idle_pct is the away (unexplained) share only (ticket 165).
    focus, idle = m["focus_pct"] or 0, m["idle_pct"] or 0
    context = {
        "role_guide": role_guide(skill),
        "job": person.get("job") or "unknown",
        "department": _department(person),
        "verdict": m["verdict"],
        "share": {
            "work_tools": "most" if focus >= 70 else "about half" if focus >= 40 else "a minority",
            "idle": "high" if idle >= 40 else "moderate" if idle >= 20 else "low",
        },
        "apps_sites": {
            label: names
            for label in ("core", "supporting", "non_work")
            if (names := [r["name"] for r in m["top_work"] + m["top_non_work"] if r["label"] == label])
        },
        "day_parts": _day_parts(facts["hourly"], engaged_idle_by_hour(split)),
        "logged_tasks": [t["title"] for t in facts["tasks"]],
        "evidence": [[e["id"], e["source"], e["title"], max(1, round(e["seconds"] / 60))] for e in shown],
    }
    if background := background_words(split):
        context["background_work"] = background
    if attended := attended_idle_words(split):
        context["attended_idle"] = attended
    if screens := screen_words(facts):
        context["screens"] = screens
    if words := behavior_mod.context(behavior, skill):
        context["behavior"] = words
    return context, shown


ATTENDED_WORDS_MIN = 5
SCREEN_REPORT_TOP = 5
SCREEN_WORDS_MIN = 15  # minutes on a secondary screen before the model is told
SCREEN_WORDS_MAX = 3
PARTS = {"morning": range(5, 11), "midday": range(11, 14), "afternoon": range(14, 18), "evening": range(18, 24)}
ORDINALS = {1: "second", 2: "third", 3: "fourth"}


def screens_report(facts: dict) -> dict:
    """The report's `screens`: {count (monitors seen; 0 = no display data, e.g. an older
    agent), secondary_top: [{app, minutes}] (what the non-primary screens showed, ≤5)}."""
    screens = facts.get("screens") or {}
    per: dict[str, int] = {}
    for e in screens.get("secondary") or []:
        per[e["app"]] = per.get(e["app"], 0) + int(e["seconds"])
    top = sorted(per.items(), key=lambda kv: (-kv[1], kv[0]))[:SCREEN_REPORT_TOP]
    return {"count": int(screens.get("count") or 0),
            "secondary_top": [{"app": a, "minutes": round(s / 60)} for a, s in top if round(s / 60) > 0]}


def _screen_thing(entry: dict) -> str:
    ctx = {"kind": "browser" if is_browser(entry["app"]) else "app", "name": entry["app"], "title": entry.get("title") or ""}
    if passive_hits(MEETING_TOOLS, ctx):
        return "a meeting"
    if passive_hits(CALL_TOOLS, ctx):
        return "a call"
    return entry["app"]


def screen_words(facts: dict) -> list[str]:
    """What the secondary screens showed, in words for the model (no digits): one line
    per app shown there at least SCREEN_WORDS_MIN minutes (≤3), with the part of the day
    it was open most and how much of the time the computer was on then."""
    screens = facts.get("screens") or {}
    on_by_hour = {h["hour"]: h["active_s"] + h["idle_s"] for h in facts.get("hourly") or []}
    out = []
    for e in screens.get("secondary") or []:
        if e["seconds"] < SCREEN_WORDS_MIN * 60 or len(out) >= SCREEN_WORDS_MAX:
            continue
        by_part = {p: sum(int(e["by_hour"].get(h, e["by_hour"].get(str(h), 0))) for h in hours) for p, hours in PARTS.items()}
        part = max(by_part, key=lambda p: by_part[p])
        if not by_part[part]:
            continue
        on = sum(on_by_hour.get(h, 0) for h in PARTS[part])
        share = by_part[part] / on if on else 0
        how = (f"for most of the {part}" if share >= 0.5 else f"for part of the {part}" if share >= 0.25
               else f"for {behavior_mod.duration_words(by_part[part] / 60)} in the {part}")
        screen = f"the {ORDINALS[e['display_index']]} screen" if e["display_index"] in ORDINALS else "another screen"
        out.append(f"{_screen_thing(e)} was open on {screen} {how}")
    return out


BACKGROUND_WORDS_MIN = 5
BACKGROUND_WORDS_MAX = 3
_HOURS_WORDS = {2: "two", 3: "three", 4: "four", 5: "five", 6: "six", 7: "seven", 8: "eight", 9: "nine",
                10: "ten", 11: "eleven", 12: "twelve"}


def hours_words(minutes: float) -> str:
    """A span in words with no digits, finer than `behavior.duration_words` for long
    spans: "about an hour", "about three hours", "most of the day"."""
    if minutes < 75:
        return behavior_mod.duration_words(minutes)
    if minutes < 105:
        return "about an hour and a half"
    hours = round(minutes / 60)
    return f"about {_HOURS_WORDS[hours]} hours" if hours in _HOURS_WORDS else "most of the day"


def background_words(split: dict) -> list[str]:
    """Background work for the model, in words (no digits): one line per process that
    covered at least BACKGROUND_WORDS_MIN minutes of low-input time (≤3), e.g. "Claude
    Code ran in the background for about three hours while input was low"."""
    out = []
    for c in split.get("background_contexts") or []:
        if c["minutes"] < BACKGROUND_WORDS_MIN or len(out) >= BACKGROUND_WORDS_MAX:
            continue
        verb = {"call": "was on", "voice": "was in use", "render": "was rendering"}.get(c["kind"], "ran in the background")
        what = c["process"] if c["kind"] != "call" else f"a call ({c['process']})"
        out.append(f"{what} {verb} for {hours_words(c['minutes'])} while input was low")
    return out


def engaged_idle_by_hour(split: dict) -> dict:
    """Idle seconds per hour that were work: background work plus attended idle."""
    out: dict = defaultdict(int)
    for source in (split.get("by_hour") or {}, split.get("background_by_hour") or {}):
        for hour, secs in source.items():
            out[int(hour)] += secs
    return dict(out)


def attended_idle_words(split: dict) -> dict | None:
    """Attended idle for the model, in words: how long, and in which tools (≤3)."""
    minutes = split["attended_s"] / 60
    if minutes < ATTENDED_WORDS_MIN:
        return None
    return {"time": behavior_mod.duration_words(minutes), "in": [c["context"] for c in split["contexts"]]}


def _day_parts(hourly: list[dict], attended_by_hour: dict | None = None) -> list[dict]:
    """Hours grouped into morning / midday / afternoon / evening, in words only.
    Attended idle and background work (`behavior.idle_split`) count as engaged, not idle."""
    attended_by_hour = attended_by_hour or {}
    parts = {"morning": range(5, 11), "midday": range(11, 14), "afternoon": range(14, 18), "evening": range(18, 24)}
    out = []
    for name, hours in parts.items():
        rows = [h for h in hourly if h["hour"] in hours]
        attended = sum(min(h["idle_s"], attended_by_hour.get(h["hour"], 0)) for h in rows)
        active = sum(h["active_s"] for h in rows) + attended
        idle = sum(h["idle_s"] for h in rows) - attended
        if not active and not idle:
            continue
        # The browser's own name says nothing; its site does.
        main = [x for h in rows for x in (h["top_app"], h["top_domain"]) if x and not is_browser(x) and not is_system_surface(x)]
        out.append(
            {
                "part": name,
                "mostly": "active" if active >= idle * 2 else "idle" if idle >= active * 2 else "mixed",
                "main": sorted(set(main), key=lambda x: (-main.count(x), main.index(x)))[:3],
            }
        )
    return out
