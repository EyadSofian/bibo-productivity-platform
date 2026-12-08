"""Compare a candidate model's daily analysis with stored reference reports (ticket 160).

    python -m bibo_ai.evaluate --day 2026-12-07 --limit 10 [--model gpt-5.4-mini] [--effort medium]
                               [--ref-model gpt-5.5] [--business <uuid>] [--out /tmp/eval-2026-12-07.json]

Reads up to N reports of that day from ai.daily_reports that have a `work`
section and were written by the reference model, rebuilds each day's context
exactly as the daily analysis does (facts, cached labels, role skill), calls
`analyse_day` with the candidate model and compares. It never writes
ai.daily_reports or any other table: labels are read from the cache only, and
token usage is kept in memory instead of ai.llm_usage.

Per employee-day: ok, tasks (candidate / reference), evidence coverage (minutes of
cited evidence ÷ minutes of all evidence), invalid ids (unknown or reused, before
`finish_work` cleans them), numbers in prose, Arabic share of letters (language
ar), match agreement, relation agreement on the reference's three biggest tasks,
tokens and cost. All candidate outputs go to --out for a human to read.
"""

from __future__ import annotations

import argparse
import asyncio
import contextvars
import dataclasses
import json
import logging
import re
import sys
from datetime import date

from .config import EFFORTS
from .facts import clean_title
from .graph import TASK_EVIDENCE, claim_items, finish_work
from .usage import counts

# USD per million tokens: (input, output). Cached input is billed at CACHED_SHARE of input.
PRICES = {"gpt-5.4-mini": (0.75, 4.50), "gpt-5.5": (5.00, 30.00)}
CACHED_SHARE = 0.10
# The monthly projection: employees × analyses per employee per day × working days.
EMPLOYEES, RUNS_PER_DAY, WORK_DAYS = 60, 7, 22
TOP_REF_TASKS = 3
PROSE_FIELDS = ("summary", "role_fit", "highlights", "concerns", "match_reason", "behavior_insights")

_NUMBER = re.compile(r"\d+(?:[.,]\d+)?")
_ARABIC_LETTER = re.compile("[ء-يٱ-ۓۺ-ۿ]")
_LATIN_LETTER = re.compile("[A-Za-z]")


# ── metrics (pure) ──────────────────────────────────────────────────────


def price_of(model: str) -> tuple[float, float] | None:
    """Prices for a model id, also for dated ids ("gpt-5.4-mini-2026-03-01")."""
    for name in sorted(PRICES, key=len, reverse=True):
        if model == name or model.startswith(name + "-"):
            return PRICES[name]
    return None


def cost(model: str, input_tokens: int, cached_tokens: int, output_tokens: int) -> float | None:
    """USD for one call; output tokens include reasoning tokens. None for an unknown model."""
    p = price_of(model)
    if p is None:
        return None
    fresh = max(0, input_tokens - cached_tokens)
    return (fresh * p[0] + cached_tokens * p[0] * CACHED_SHARE + output_tokens * p[1]) / 1_000_000


def monthly_cost(cost_per_call: float) -> float:
    return cost_per_call * EMPLOYEES * RUNS_PER_DAY * WORK_DAYS


def invalid_ids(insight: dict, shown_ids: set[int]) -> dict:
    """Ids the model cited that `finish_work` will drop: unknown, or already used by an earlier task."""
    unknown = reused = 0
    seen: set[int] = set()
    for t in insight.get("tasks") or []:
        for i in dict.fromkeys(t.get("item_ids") or []):
            if i not in shown_ids:
                unknown += 1
            elif i in seen:
                reused += 1
            seen.add(i)
    return {"unknown": unknown, "reused": reused}


def coverage(task_minutes: list[int | float], evidence: list[dict]) -> float | None:
    """Share of the day's evidence minutes that the tasks account for."""
    total = sum(e["seconds"] for e in evidence) / 60
    return min(1.0, sum(task_minutes) / total) if total else None


def prose(insight: dict) -> list[str]:
    out = []
    for f in PROSE_FIELDS:
        v = insight.get(f)
        for x in v if isinstance(v, list) else [v or ""]:
            out += [x.get("title") or "", x.get("detail") or ""] if isinstance(x, dict) else [x]
    return [x for x in out if x]


def prose_numbers(insight: dict, names: str = "") -> int:
    """Numbers written in the prose fields, except those that are part of a name in the
    evidence ("SCHEDULE REPORT - 2026.xlsx", "Q4"): they are allowed."""
    return sum(1 for text in prose(insight) for n in _NUMBER.findall(text) if n not in names)


def arabic_share(insight: dict) -> float | None:
    """Arabic letters ÷ (Arabic + Latin letters) in the prose fields; None when there are no letters."""
    text = " ".join(prose(insight))
    ar, latin = len(_ARABIC_LETTER.findall(text)), len(_LATIN_LETTER.findall(text))
    return ar / (ar + latin) if ar + latin else None


def jaccard(a: set, b: set) -> float:
    return len(a & b) / len(a | b) if a | b else 0.0


def reference_tasks(work: dict, evidence: list[dict]) -> list[dict]:
    """The reference's tasks with the ids of their evidence titles in today's evidence.

    A stored task keeps its biggest TASK_EVIDENCE items as (source, title); titles are
    cleaned again so a report built before a cleaning change still matches."""
    by_key = {(e["source"], clean_title(e["title"])): e["id"] for e in evidence}
    out = []
    for t in (work or {}).get("tasks") or []:
        ids = {by_key[k] for ev in t.get("evidence") or [] if (k := (ev["source"], clean_title(ev["title"]))) in by_key}
        out.append({"title": t["title"], "relation": t.get("relation"), "minutes": t.get("minutes") or 0, "ids": ids})
    return out


def candidate_tasks(insight: dict, shown: list[dict]) -> list[dict]:
    """The candidate's tasks as `finish_work` keeps them, each with its biggest
    TASK_EVIDENCE ids (the same cut the reference was stored with)."""
    by_id = {e["id"]: e for e in shown}
    out = []
    for t, ids in claim_items(insight.get("tasks") or [], by_id):
        top = sorted(ids, key=lambda i: -by_id[i]["seconds"])[:TASK_EVIDENCE]
        out.append({"title": t["title"], "relation": t["relation"], "minutes": round(sum(by_id[i]["seconds"] for i in ids) / 60), "ids": set(top)})
    return out


def relation_agreement(ref: list[dict], cand: list[dict], top: int = TOP_REF_TASKS) -> float | None:
    """For the reference's biggest tasks, the share whose best-overlapping candidate task
    (by Jaccard of cited ids) has the same relation. No overlap counts as disagreement."""
    biggest = sorted(ref, key=lambda t: -t["minutes"])[:top]
    if not biggest:
        return None
    agree = 0
    for r in biggest:
        best = max(cand, key=lambda c: jaccard(r["ids"], c["ids"]), default=None)
        if best is not None and jaccard(r["ids"], best["ids"]) > 0 and best["relation"] == r["relation"]:
            agree += 1
    return agree / len(biggest)


def compare(insight: dict, shown: list[dict], evidence: list[dict], reference: dict, language: str) -> dict:
    """Every per-day metric of a candidate insight against the stored reference report."""
    ref_work = reference.get("work") or {}
    work = finish_work(insight, shown)
    names = " ".join(e["title"] for e in evidence)
    ref_tasks = reference_tasks(ref_work, evidence)
    return {
        "tasks": len(work["tasks"]),
        "ref_tasks": len(ref_work.get("tasks") or []),
        "coverage": coverage([t["minutes"] for t in work["tasks"]], evidence),
        "ref_coverage": coverage([t.get("minutes") or 0 for t in ref_work.get("tasks") or []], evidence),
        "invalid_ids": invalid_ids(insight, {e["id"] for e in shown}),
        "prose_numbers": prose_numbers(insight, names),
        "arabic_share": arabic_share(insight) if language == "ar" else None,
        "match": insight.get("match"),
        "ref_match": ref_work.get("match"),
        "match_agrees": insight.get("match") == ref_work.get("match"),
        "relation_agreement": relation_agreement(ref_tasks, candidate_tasks(insight, shown)),
    }


def _mean(values: list) -> float | None:
    values = [v for v in values if v is not None]
    return sum(values) / len(values) if values else None


def summarise(rows: list[dict]) -> dict:
    ok = [r for r in rows if r["ok"]]
    m = [r["metrics"] for r in ok]
    costs = [r["usage"]["cost"] for r in ok]
    avg_cost = _mean(costs)
    return {
        "days": len(rows),
        "ok": len(ok),
        "tasks": _mean([x["tasks"] for x in m]),
        "ref_tasks": _mean([x["ref_tasks"] for x in m]),
        "coverage": _mean([x["coverage"] for x in m]),
        "ref_coverage": _mean([x["ref_coverage"] for x in m]),
        "invalid_ids": sum(x["invalid_ids"]["unknown"] + x["invalid_ids"]["reused"] for x in m),
        "prose_numbers": _mean([x["prose_numbers"] for x in m]),
        "arabic_share": _mean([x["arabic_share"] for x in m]),
        "match_agreement": _mean([1.0 if x["match_agrees"] else 0.0 for x in m]),
        "relation_agreement": _mean([x["relation_agreement"] for x in m]),
        "input_tokens": _mean([r["usage"]["input_tokens"] for r in ok]),
        "cached_tokens": _mean([r["usage"]["cached_tokens"] for r in ok]),
        "output_tokens": _mean([r["usage"]["output_tokens"] for r in ok]),
        "cost_per_call": avg_cost,
        "monthly_cost": monthly_cost(avg_cost) if avg_cost is not None else None,
    }


def _f(v, pattern: str = "{:.2f}") -> str:
    return "-" if v is None else pattern.format(v)


def table(rows: list[dict]) -> str:
    head = f"{'employee':<22} {'skill':<14} {'ok':<4} {'tasks':>6} {'cover':>10} {'bad':>4} {'num':>4} {'ar':>5} {'match':>6} {'rel':>5} {'in':>6} {'out':>6} {'usd':>8}"
    lines = [head, "-" * len(head)]
    for r in rows:
        name = (r.get("name") or r["user_id"])[:22]
        if not r["ok"]:
            lines.append(f"{name:<22} {r.get('skill', ''):<14} {'FAIL':<4} {r.get('error', '')}")
            continue
        m, u = r["metrics"], r["usage"]
        lines.append(
            f"{name:<22} {r['skill']:<14} {'ok':<4} {m['tasks']:>2}/{m['ref_tasks']:<3} "
            f"{_f(m['coverage']):>4}/{_f(m['ref_coverage']):<5} {m['invalid_ids']['unknown'] + m['invalid_ids']['reused']:>4} "
            f"{m['prose_numbers']:>4} {_f(m['arabic_share']):>5} {'yes' if m['match_agrees'] else 'no':>6} "
            f"{_f(m['relation_agreement']):>5} {u['input_tokens']:>6} {u['output_tokens']:>6} {_f(u['cost'], '{:.4f}'):>8}"
        )
    return "\n".join(lines)


def summary_line(s: dict, model: str, effort: str) -> str:
    return (
        f"{model} ({effort}): ok {s['ok']}/{s['days']} | tasks {_f(s['tasks'], '{:.1f}')} vs ref {_f(s['ref_tasks'], '{:.1f}')} | "
        f"coverage {_f(s['coverage'])} vs ref {_f(s['ref_coverage'])} | invalid ids {s['invalid_ids']} | "
        f"numbers in prose {_f(s['prose_numbers'], '{:.1f}')} | arabic {_f(s['arabic_share'])} | "
        f"match agree {_f(s['match_agreement'])} | relation agree {_f(s['relation_agreement'])} | "
        f"tokens in {_f(s['input_tokens'], '{:.0f}')} (cached {_f(s['cached_tokens'], '{:.0f}')}) out {_f(s['output_tokens'], '{:.0f}')} | "
        f"${_f(s['cost_per_call'], '{:.4f}')}/call → ${_f(s['monthly_cost'], '{:.0f}')}/month "
        f"({EMPLOYEES} employees × {RUNS_PER_DAY}/day × {WORK_DAYS} days)"
    )


# ── run ─────────────────────────────────────────────────────────────────

_usage: contextvars.ContextVar[dict] = contextvars.ContextVar("eval_usage")

REFERENCE_SQL = (
    "SELECT business_id::text AS business_id, user_id::text AS user_id, language, final, report, model "
    "FROM ai.daily_reports WHERE day=%s AND model=%s AND report ? 'work' AND report->'work' <> 'null'::jsonb "
)


async def _capture(purpose: str, model: str, usage: dict | None) -> None:
    """The LLM's usage sink during an evaluation: kept in memory, never written."""
    store = _usage.get(None)
    if store is not None:
        store.update(counts(usage), model=model)


async def evaluate_one(analysis, llm, row: dict, day: date, model: str) -> dict:
    report = row["report"]
    out = {"user_id": row["user_id"], "name": (report.get("employee") or {}).get("name"), "language": row["language"], "ok": False}
    _usage.set({})
    try:
        prep = await analysis.prepare(row["business_id"], row["user_id"], day, row["language"])
        out["skill"] = prep["skill"]
        insight = (await llm.analyse_day(prep["context"], row["language"])).model_dump()
        u = _usage.get()
        out.update(
            ok=True,
            metrics=compare(insight, prep["shown"], prep["facts"]["evidence"], report, row["language"]),
            usage={
                "model": u.get("model", model),
                "input_tokens": u.get("input_tokens", 0),
                "cached_tokens": u.get("cached_tokens", 0),
                "output_tokens": u.get("output_tokens", 0),
                "reasoning_tokens": u.get("reasoning_tokens", 0),
                "cost": cost(u.get("model", model), u.get("input_tokens", 0), u.get("cached_tokens", 0), u.get("output_tokens", 0)),
            },
            job=prep["person"].get("job"),
            context_chars=len(json.dumps({k: v for k, v in prep["context"].items() if k != "role_guide"}, ensure_ascii=False)),
            candidate={"insight": insight, "work": finish_work(insight, prep["shown"])},
            reference={"analysis": report.get("analysis"), "work": report.get("work")},
        )
    except Exception as exc:  # one failing day must not stop the evaluation
        out["error"] = f"{type(exc).__name__}: {str(exc)[:160]}"
    return out


async def run(args: argparse.Namespace) -> int:
    from . import config
    from .db import Database
    from .directory import Directory
    from .graph import DayAnalysis
    from .llm import LLM

    base = config.load()
    if not base.openai_api_key:
        print("OPENAI_API_KEY is not set", file=sys.stderr)
        return 2
    settings = dataclasses.replace(
        base,
        analyse_model=args.model or base.analyse_model,
        analyse_effort=args.effort or base.analyse_effort,
    )
    day = date.fromisoformat(args.day)
    db = Database(settings.database_url)
    await db.open()
    directory = Directory(settings, db, None)
    try:
        llm = LLM(settings)
        llm.sink = _capture
        analysis = DayAnalysis(settings, db, directory, llm)
        sql, params = REFERENCE_SQL, [day, args.ref_model]
        if args.business:
            sql += "AND business_id=%s "
            params.append(args.business)
        rows = await db.fetch(sql + "ORDER BY final DESC, user_id LIMIT %s", *params, args.limit)
        if not rows:
            print(f"no {args.ref_model} reports with work on {day}")
            return 1
        gate = asyncio.Semaphore(max(1, args.concurrency))

        async def one(row: dict) -> dict:
            async with gate:
                return await evaluate_one(analysis, llm, row, day, settings.analyse_model)

        results = await asyncio.gather(*(one(r) for r in rows))
        s = summarise(results)
        print(table(results))
        print(summary_line(s, settings.analyse_model, settings.analyse_effort))
        ref = await _reference_cost(db, args.ref_model)
        if ref:
            print(ref)
        out = args.out or f"/tmp/eval-{day.isoformat()}.json"
        with open(out, "w", encoding="utf-8") as fh:
            json.dump(
                {"day": day.isoformat(), "model": settings.analyse_model, "effort": settings.analyse_effort,
                 "reference_model": args.ref_model, "summary": s, "days": results},
                fh, ensure_ascii=False, indent=1, default=str,
            )
        print(f"outputs: {out}")
        return 0
    finally:
        if directory.odoo:
            await directory.odoo.aclose()
        await db.close()


async def _reference_cost(db, model: str) -> str | None:
    """The reference model's measured average analyse_day cost, from ai.llm_usage (read only)."""
    try:
        row = await db.fetchrow(
            "SELECT count(*) AS n, avg(input_tokens) AS i, avg(cached_tokens) AS c, avg(output_tokens) AS o "
            "FROM ai.llm_usage WHERE purpose='analyse_day' AND model=%s",
            model,
        )
    except Exception:
        return None
    if not row or not row["n"]:
        return None
    per_call = cost(model, float(row["i"]), float(row["c"]), float(row["o"]))
    if per_call is None:
        return None
    return (
        f"reference {model}: {row['n']} logged calls, tokens in {float(row['i']):.0f} (cached {float(row['c']):.0f}) "
        f"out {float(row['o']):.0f} | ${per_call:.4f}/call → ${monthly_cost(per_call):.0f}/month"
    )


def parse(argv: list[str]) -> argparse.Namespace:
    p = argparse.ArgumentParser(prog="python -m bibo_ai.evaluate", description=__doc__.split("\n\n")[0])
    p.add_argument("--day", required=True, help="YYYY-MM-DD")
    p.add_argument("--limit", type=int, default=10, help="employee-days to evaluate")
    p.add_argument("--model", help="candidate model (default AI_ANALYSE_MODEL)")
    p.add_argument("--effort", choices=EFFORTS, help="reasoning effort (default AI_ANALYSE_EFFORT)")
    p.add_argument("--ref-model", default="gpt-5.5", help="model of the stored reference reports")
    p.add_argument("--business", help="only this business id")
    p.add_argument("--concurrency", type=int, default=3)
    p.add_argument("--out", help="JSON file for all outputs (default /tmp/eval-<day>.json)")
    return p.parse_args(argv)


def main() -> int:
    logging.basicConfig(level=logging.WARNING, format="%(levelname)s %(name)s: %(message)s")
    return asyncio.run(run(parse(sys.argv[1:])))


if __name__ == "__main__":
    sys.exit(main())
