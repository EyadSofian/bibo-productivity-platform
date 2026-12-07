"""Deterministic metrics for one employee-day.

The formula is fixed in code and returned with every report as `basis`, so a
manager can see exactly why a score is what it is.

    focus       = (core + supporting time) / labelled time
    idle_ratio  = idle / (active + idle)
    presence    = min(1, active hours / target active hours)
    score       = 100 × (0.60 × focus + 0.25 × (1 − idle_ratio) + 0.15 × presence)

Neutral time (lock screen, file manager, the agent itself) and browser time
with no known site are left out of `focus`: they say nothing either way.
"""

from __future__ import annotations

LABELS = ("core", "supporting", "neutral", "non_work")
MIN_ACTIVE_S = 30 * 60

BASIS = {
    "en": (
        "score = 100 × (0.60 × focus + 0.25 × (1 − idle ratio) + 0.15 × min(1, active hours ÷ {target}h)). "
        "focus = time in apps and sites that are core or supporting for the job ÷ all labelled time. "
        "Labels are decided per job by the AI layer and cached; neutral time is excluded. "
        "Idle is time with no keyboard or mouse input; calls and meetings away from the keyboard count as idle. "
        "A guide for a conversation, not a basis for pay or discipline on its own."
    ),
    "ar": (
        "الدرجة = 100 × (0.60 × التركيز + 0.25 × (1 − نسبة الخمول) + 0.15 × أقل قيمة بين 1 و(ساعات النشاط ÷ {target} ساعات)). "
        "التركيز = وقت البرامج والمواقع الأساسية أو المساعدة لوظيفته ÷ كل الوقت المصنَّف. "
        "التصنيف يتحدد لكل وظيفة بواسطة الذكاء الاصطناعي ويتخزن، والوقت المحايد مش بيتحسب. "
        "الخمول = وقت من غير كيبورد أو ماوس، والمكالمات والاجتماعات بعيد عن الجهاز بتتحسب خمول. "
        "دي مؤشر يفتح نقاش، مش أساس لوحده لمرتب أو جزاء."
    ),
}


def units(facts: dict) -> list[dict]:
    """The labelled units of a day: non-browser apps, plus websites."""
    out = [{"kind": "app", "name": a["name"], "seconds": a["seconds"], "sample": (a["titles"] or [""])[0]} for a in facts["apps"] if not a["browser"]]
    out += [{"kind": "domain", "name": d["domain"], "seconds": d["seconds"], "sample": (d["titles"] or [""])[0]} for d in facts["domains"]]
    return out


def compute(facts: dict, labels: dict[tuple[str, str], dict], target_active_hours: float, language: str = "ar") -> dict:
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
    active, idle = facts["active_s"], facts["idle_s"]
    focus = (by_label["core"] + by_label["supporting"]) / labelled if labelled else None
    idle_ratio = idle / (active + idle) if (active + idle) else None
    presence = min(1.0, active / (target_active_hours * 3600)) if target_active_hours > 0 else 1.0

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
        "idle_hours": hours(idle),
        "span_hours": hours(facts["span_s"]),
        "first_activity": facts["first_activity"],
        "last_activity": facts["last_activity"],
        "idle_pct": round(100 * idle_ratio) if idle_ratio is not None else None,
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
