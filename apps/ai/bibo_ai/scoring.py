"""Deterministic metrics for one employee-day.

The formula is fixed in code and returned with every report as `basis`, so a
manager can see exactly why a score is what it is.

    focus       = (core + supporting time) / labelled time
    idle_ratio  = away idle / (active + idle)
    presence    = min(1, engaged hours / target active hours)
    score       = 100 × (0.60 × focus + 0.25 × (1 − idle_ratio) + 0.15 × presence)

Neutral time (lock screen, file manager, the agent itself) and browser time
with no known site are left out of `focus`: they say nothing either way.

Idle (ticket 165, `behavior.idle_split`): raw idle is time with no keyboard or mouse
input. Part of it is attended work in the job's own tools (watching an AI agent or a
build, reviewing a lesson, a meeting, a call: see `skills.Skill.passive_tools`); the
rest is away (unexplained). `idle_pct`/`idle_hours` are the away part; `raw_idle_*`
the plain no-input figures; engaged = active + background work + attended idle.

Background work (ticket 168): idle time while a known work process was using the CPU
(an AI agent such as Claude Code or Codex, a build, a render, a call, voice control) is
work, counted in full with no time cap (`background_work_hours`, with the processes in
`background_contexts`); it is neither attended nor away idle.
"""

from __future__ import annotations

from .behavior import idle_split
from .skills import Skill

LABELS = ("core", "supporting", "neutral", "non_work")
MIN_ACTIVE_S = 30 * 60

BASIS = {
    "en": (
        "score = 100 × (0.60 × focus + 0.25 × (1 − idle ratio) + 0.15 × min(1, engaged hours ÷ {target}h)). "
        "focus = time in apps and sites that are core or supporting for the job ÷ all labelled time. "
        "Labels are decided per job by the AI layer and cached; neutral time is excluded. "
        "Idle ratio = unexplained time away from the keyboard ÷ (active + idle time). Work that ran without input "
        "(an AI agent such as Claude Code or Codex, a build, a render, a call or voice control, measured by its CPU use) "
        "counts as work for as long as it ran. Other time with little input spent watching an AI agent or a build, "
        "a lesson, a meeting or a call in the job's own tools also counts as work, within a time limit set per job "
        "(engaged hours = active + both). "
        "A guide for a conversation, not a basis for pay or discipline on its own."
    ),
    "ar": (
        "الدرجة = 100 × (0.60 × التركيز + 0.25 × (1 − نسبة الخمول) + 0.15 × أقل قيمة بين 1 و(ساعات الانشغال ÷ {target} ساعات)). "
        "التركيز = وقت البرامج والمواقع الأساسية أو المساعدة لوظيفته ÷ كل الوقت المصنَّف. "
        "التصنيف يتحدد لكل وظيفة بواسطة الذكاء الاصطناعي ويتخزن، والوقت المحايد مش بيتحسب. "
        "نسبة الخمول = الوقت غير المبرَّر بعيد عن الكيبورد والماوس ÷ (وقت النشاط + الخمول). "
        "الشغل اللي بيشتغل من غير إدخال (وكيل ذكاء اصطناعي زي Claude Code أو Codex، build، رندر، مكالمة أو تحكم بالصوت، "
        "ومقاس باستهلاكه للمعالج) بيتحسب شغل طول ما هو شغال من غير حد أقصى. "
        "وباقي الوقت اللي من غير إدخال وهو بيتابع وكيل ذكاء اصطناعي أو build أو درس أو اجتماع أو مكالمة في أدوات شغله "
        "بيتحسب شغل برضه، في حدود مدة محددة لكل وظيفة (ساعات الانشغال = النشاط + الاتنين). "
        "دي مؤشر يفتح نقاش، مش أساس لوحده لمرتب أو جزاء."
    ),
}


def units(facts: dict) -> list[dict]:
    """The labelled units of a day: non-browser apps, plus websites."""
    out = [{"kind": "app", "name": a["name"], "seconds": a["seconds"], "sample": (a["titles"] or [""])[0]} for a in facts["apps"] if not a["browser"]]
    out += [{"kind": "domain", "name": d["domain"], "seconds": d["seconds"], "sample": (d["titles"] or [""])[0]} for d in facts["domains"]]
    return out


def compute(
    facts: dict, labels: dict[tuple[str, str], dict], target_active_hours: float, language: str = "ar",
    skill: Skill | None = None, idle: dict | None = None,
) -> dict:
    """The day's metrics. `idle` is the day's `behavior.idle_split` for the person's
    skill (computed here when not given)."""
    by_label = {label: 0 for label in LABELS}
    unlabelled = 0
    breakdown = []
    for u in units(facts):
        meta = labels.get((u["kind"], u["name"]))
        if meta is None:
            unlabelled += u["seconds"]
            continue
        by_label[meta["label"]] += u["seconds"]
        breakdown.append({**u, "label": meta["label"], "category": meta.get("category", "")})

    breakdown.sort(key=lambda b: -b["seconds"])
    labelled = by_label["core"] + by_label["supporting"] + by_label["non_work"]
    split = idle or idle_split(facts, labels, skill)
    active, raw_idle = facts["active_s"], split["raw_s"]
    attended, away = split["attended_s"], split["away_s"]
    background = split.get("background_s", 0)
    engaged = active + background + attended
    focus = (by_label["core"] + by_label["supporting"]) / labelled if labelled else None
    idle_ratio = away / (active + raw_idle) if (active + raw_idle) else None
    raw_ratio = raw_idle / (active + raw_idle) if (active + raw_idle) else None
    presence = min(1.0, engaged / (target_active_hours * 3600)) if target_active_hours > 0 else 1.0

    enough = active >= MIN_ACTIVE_S and focus is not None
    score = round(100 * (0.60 * focus + 0.25 * (1 - (idle_ratio or 0)) + 0.15 * presence)) if enough else None
    if not enough:
        verdict = "insufficient_data"
    elif score >= 70 and focus >= 0.7:
        verdict = "on_track"
    elif score < 45 or focus < 0.4:
        verdict = "off_track"
    else:
        verdict = "mixed"

    def hours(s: int) -> float:
        return round(s / 3600, 2)

    return {
        "score": score,
        "verdict": verdict,
        "active_hours": hours(active),
        # Away (unexplained) idle; the plain no-input figures are raw_idle_* (ticket 165).
        "idle_hours": hours(away),
        "span_hours": hours(facts["span_s"]),
        "first_activity": facts["first_activity"],
        "last_activity": facts["last_activity"],
        "idle_pct": round(100 * idle_ratio) if idle_ratio is not None else None,
        "raw_idle_pct": round(100 * raw_ratio) if raw_ratio is not None else None,
        "raw_idle_hours": hours(raw_idle),
        "attended_idle_hours": hours(attended),
        "away_idle_hours": hours(away),
        "engaged_hours": hours(engaged),
        "attended_idle_contexts": split["contexts"],
        # Idle covered by work running without input (ticket 168): no cap.
        "background_work_hours": hours(background),
        "background_contexts": split.get("background_contexts") or [],
        "focus_pct": round(100 * focus) if focus is not None else None,
        # Share of labelled time in the job's own main tools, a stricter view than focus.
        "core_pct": round(100 * by_label["core"] / labelled) if labelled else None,
        "core_hours": hours(by_label["core"]),
        "supporting_hours": hours(by_label["supporting"]),
        "neutral_hours": hours(by_label["neutral"]),
        "non_work_hours": hours(by_label["non_work"]),
        "unlabelled_hours": hours(unlabelled + facts["browser_unattributed_s"]),
        "top_work": [_row(b) for b in breakdown if b["label"] in ("core", "supporting")][:8],
        # A glance under two minutes is not a pattern worth raising.
        "top_non_work": [_row(b) for b in breakdown if b["label"] == "non_work" and b["seconds"] >= 120][:5],
        "basis": BASIS.get(language, BASIS["en"]).replace("{target}", f"{target_active_hours:g}"),
    }


def _row(b: dict) -> dict:
    return {"kind": b["kind"], "name": b["name"], "minutes": round(b["seconds"] / 60), "label": b["label"], "category": b["category"]}
