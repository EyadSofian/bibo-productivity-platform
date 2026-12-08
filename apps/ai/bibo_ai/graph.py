"""The daily analysis as a LangGraph workflow.

    load ──▶ label ──▶ score ──┬──▶ write ──▶ save
                               └──────────────▶ save   (not enough data: no model call)

It is a fixed pipeline, not an agent loop: every step is known in advance, so
it is cheaper, faster and easier to test. The model is used in two places only
(labelling new app/site names for a job, and one call that writes the text and
infers the day's tasks from the evidence items); every number comes from
`facts`, `scoring` and `finish_work` here.
"""

from __future__ import annotations

import asyncio
import json
import logging
from datetime import date
from typing import Any, TypedDict

from langgraph.graph import END, START, StateGraph
from langgraph.types import RetryPolicy

from .config import Settings
from .db import Database
from .directory import Directory
from .facts import day_facts
from .llm import LLM
from .names import normalize
from .scoring import compute, units

log = logging.getLogger(__name__)
CLASSIFY_BATCH = 40
MAX_TASKS = 8
TASK_EVIDENCE = 5
REPORT_EVIDENCE = 30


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
    narrative: dict | None
    work: dict | None
    report: dict


SYSTEM_SURFACES = (
    "bebo productivity", "bibotracking", "employeetrack", "ctracking",  # the tracker itself
    "lockapp", "loginwindow", "screensaver", "application frame host", "shell experience host",
)


def is_system_surface(name: str) -> bool:
    n = name.lower()
    return any(s in n for s in SYSTEM_SURFACES)


def role_key(person: dict) -> str:
    return normalize(person.get("job") or person.get("department") or "unknown")[:120] or "unknown"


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
        person, facts = await asyncio.gather(
            self.dir.person(st["business_id"], st["user_id"]),
            day_facts(self.db, st["business_id"], st["user_id"], st["day"], self.s.timezone),
        )
        if person is None:
            raise LookupError("employee not found in this business")
        return {"person": person, "facts": facts}

    async def label(self, st: DayState) -> dict:
        key = role_key(st["person"])
        biz = st["business_id"]
        todo = units(st["facts"])
        known = await self._labels(biz, key)
        for u in todo:
            # System surfaces and the tracker itself are neutral by rule, for every job.
            if (u["kind"], u["name"]) not in known and is_system_surface(u["name"]):
                known[(u["kind"], u["name"])] = {"label": "neutral", "category": "system"}
        missing = [u for u in todo if (u["kind"], u["name"]) not in known]
        if missing and self.llm:
            for i in range(0, len(missing), CLASSIFY_BATCH):
                batch = missing[i : i + CLASSIFY_BATCH]
                items = [{"kind": u["kind"], "name": u["name"], "sample": u["sample"]} for u in batch]
                results = await self.llm.classify(st["person"]["job"], st["person"]["department_path"] or st["person"]["department"], items)
                for r in results:
                    await self.db.execute(
                        "INSERT INTO ai.activity_labels (business_id, role_key, kind, name, label, category, reason, model) "
                        "VALUES (%s,%s,%s,%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING",
                        biz, key, r.kind, r.name, r.label, r.category[:80], r.reason[:300], self.s.classify_model,
                    )
            known = {**{k: v for k, v in known.items() if v["category"] == "system"}, **await self._labels(biz, key)}
        return {"labels": known}

    async def _labels(self, biz: str, key: str) -> dict:
        rows = await self.db.fetch(
            "SELECT kind, name, label, category FROM ai.activity_labels WHERE business_id=%s AND role_key=%s", biz, key
        )
        return {(r["kind"], r["name"]): {"label": r["label"], "category": r["category"]} for r in rows}

    async def score(self, st: DayState) -> dict:
        return {"metrics": compute(st["facts"], st["labels"], self.s.target_active_hours, st["language"])}

    def needs_text(self, st: DayState) -> str:
        wanted = st.get("with_text", True) and self.llm is not None
        return "write" if wanted and st["metrics"]["verdict"] != "insufficient_data" else "save"

    async def write(self, st: DayState) -> dict:
        m, f, p = st["metrics"], st["facts"], st["person"]
        context = {
            "employee": {"job": p["job"], "department": p["department_path"] or p["department"]},
            "verdict": m["verdict"],
            "share_of_labelled_time": {
                "core_and_supporting": "most" if (m["focus_pct"] or 0) >= 70 else "about half" if (m["focus_pct"] or 0) >= 40 else "a minority",
                "idle": "high" if (m["idle_pct"] or 0) >= 40 else "moderate" if (m["idle_pct"] or 0) >= 20 else "low",
            },
            "work_items": [{k: r[k] for k in ("kind", "name", "label", "category")} for r in m["top_work"]],
            "non_work_items": [{k: r[k] for k in ("kind", "name", "category")} for r in m["top_non_work"]],
            "day_parts": _day_parts(f["hourly"]),
            "tasks": [t["title"] for t in f["tasks"]],
            "evidence": [
                {"id": e["id"], "kind": e["kind"], "source": e["source"], "title": e["title"], "path": e["path"],
                 "minutes": round(e["seconds"] / 60), "first": e["first"], "last": e["last"]}
                for e in f["evidence"]
            ],
        }
        insight = (await self.llm.analyse_day(context, st["language"])).model_dump()  # type: ignore[union-attr]
        narrative = {"summary": insight["summary"], "role_fit": insight["role_fit"],
                     "highlights": insight["highlights"][:3], "concerns": insight["concerns"][:3]}
        return {"narrative": narrative, "work": finish_work(insight, f["evidence"])}

    async def save(self, st: DayState) -> dict:
        p, f, m = st["person"], st["facts"], st["metrics"]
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
                "idle_hours": m["idle_hours"],
                "idle_pct": m["idle_pct"],
            },
            "analysis": st.get("narrative"),
            "work": st.get("work"),
            "apps": [{"name": a["name"], "minutes": round(a["seconds"] / 60), "label": st["labels"].get(("app", a["name"]), {}).get("label", "browser" if a["browser"] else None)} for a in f["apps"][:12]],
            "sites": [{"domain": d["domain"], "minutes": round(d["seconds"] / 60), "label": st["labels"].get(("domain", d["domain"]), {}).get("label")} for d in f["domains"][:12]],
            "hourly": [{"hour": h["hour"], "active_min": round(h["active_s"] / 60), "idle_min": round(h["idle_s"] / 60), "top_app": h["top_app"], "top_site": h["top_domain"]} for h in f["hourly"]],
            "input": f["input"],
            "tasks": f["tasks"],
            "evidence": [
                {"source": e["source"], "title": e["title"], "minutes": round(e["seconds"] / 60), "first": e["first"], "last": e["last"]}
                for e in f["evidence"][:REPORT_EVIDENCE]
            ],
            "data_received_at": f["data_received_at"],
        }
        await self.db.execute(
            "INSERT INTO ai.daily_reports (business_id, user_id, day, final, language, report, model, built_at) "
            "VALUES (%s,%s,%s,%s,%s,%s::jsonb,%s,now()) ON CONFLICT (business_id, user_id, day, language) DO UPDATE SET "
            "final=EXCLUDED.final, report=EXCLUDED.report, model=EXCLUDED.model, built_at=now()",
            st["business_id"], st["user_id"], st["day"], st["final"], st["language"],
            json.dumps(report, ensure_ascii=False, default=str), self.s.narrate_model if st.get("narrative") else "",
        )
        return {"report": report}


def finish_work(insight: dict, evidence: list[dict]) -> dict:
    """The model's reading of the day, with every number computed here.

    A task keeps only the evidence ids that exist and that no earlier task has
    claimed (an item is counted once); a task left without items is dropped.
    Minutes, first and last come from the cited items, never from the model.
    """
    by_id = {e["id"]: e for e in evidence}
    used: set[int] = set()
    tasks = []
    for t in insight.get("tasks", [])[:MAX_TASKS]:
        ids = [i for i in dict.fromkeys(t.get("item_ids") or []) if i in by_id and i not in used]
        if not ids:
            continue
        used.update(ids)
        items = sorted((by_id[i] for i in ids), key=lambda e: -e["seconds"])
        tasks.append(
            {
                "title": t["title"].strip(),
                "detail": t["detail"].strip(),
                "minutes": round(sum(e["seconds"] for e in items) / 60),
                "first": min(e["first"] for e in items),
                "last": max(e["last"] for e in items),
                "relation": t["relation"],
                "confidence": t["confidence"],
                "evidence": [{"source": e["source"], "title": e["title"]} for e in items[:TASK_EVIDENCE]],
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


def _day_parts(hourly: list[dict]) -> list[dict]:
    """Hours grouped into morning / midday / afternoon / evening, in words only."""
    parts = {"morning": range(5, 11), "midday": range(11, 14), "afternoon": range(14, 18), "evening": range(18, 24)}
    out = []
    for name, hours in parts.items():
        rows = [h for h in hourly if h["hour"] in hours]
        active = sum(h["active_s"] for h in rows)
        idle = sum(h["idle_s"] for h in rows)
        if not active and not idle:
            continue
        apps = [h["top_app"] for h in rows if h["top_app"]]
        sites = [h["top_domain"] for h in rows if h["top_domain"]]
        out.append(
            {
                "part": name,
                "mostly": "active" if active >= idle * 2 else "idle" if idle >= active * 2 else "mixed",
                "main_apps": sorted(set(apps), key=apps.count, reverse=True)[:3],
                "main_sites": sorted(set(sites), key=sites.count, reverse=True)[:3],
            }
        )
    return out
