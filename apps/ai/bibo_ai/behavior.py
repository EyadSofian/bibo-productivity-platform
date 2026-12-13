"""How a day was worked: focus, switching, communication and rhythm, computed in code.

Every number here comes from the day's foreground timeline (`facts.foreground_timeline`:
`activity_samples`, which only records active time, with browser time split into the
sites of `browser_visits`), `os_states` and the job labels (core / supporting /
neutral / non_work). The model never produces a number: it gets the day in words
(`context`) and writes `insights` that read it for the job.

Definitions (all pure functions, unit-tested):

- communication: a segment whose app or site matches `COMMUNICATION` (chat, mail,
  calls, meetings) unless the job's skill lists it in `not_communication` (the page
  inbox of a social-media moderator is production). It wins over the label, so the
  shares below never overlap.
- production: a core or supporting segment that is not communication.
- focus block: a stretch of production segments where no non-work segment occurs, no
  gap between production segments (idle, other apps, communication) exceeds
  FOCUS_GAP_S and no communication interruption exceeds COMM_BREAK_S (a quick reply
  is not a break; a conversation is), worth at least FOCUS_BLOCK_MIN minutes of
  production time.
  `longest_focus_min` is the longest such stretch even when shorter than a block;
  `deep_work_min` is the production time inside blocks.
- switches: changes of the app or site in front, ignoring segments under FLICKER_S
  (alt-tab passing through), per active hour. Kept as a raw figure only: moving between
  the job's own tools (editor → terminal → AI agent → local preview; CRM → chat for
  support) is one workflow, not a lack of focus.
- interruptions (ticket 167): the switches that leave the work, into a non-work item, or
  into chat/mail/calls for a job whose rhythm is not reactive (for a reactive job talking
  IS the work). `interruptions_per_hour` is what the pattern, the model's words and the
  comparisons read as switching.
- shares (communication / production / non_work) are of foreground time, which is
  active time (the agent records no foreground time while idle).
- idle (ticket 165, `idle_split`): each idle stretch of the day (`facts.idle_stretches`)
  is `attended` when all of these hold, else `away`:
  1. the context in front when input stopped is one of the job's passive tools
     (`Skill.attended_limit_min`: an AI agent or terminal for a developer, a lesson for
     e-learning, a meeting, a call…), and not a lock or login screen;
  2. the stretch is no longer than that tool's limit for the job;
  3. the person came back to work: the first thing in front within RETURN_S after it
     (skipping neutral surfaces) is a core or supporting item or a passive tool of the
     job, with no lock or login screen before it (no unlock), and the computer did not
     go to sleep right after it. The day's last stretch with no return is away.
  Second screens (ticket 166): a stretch is ALSO attended when, during it, one display
  showed the job's passive tools for most of it (DISPLAY_MAJORITY; `display_evidence`
  over `stretch["displays"]`, no lock screen on any display), within the limit of the
  tool shown most and with the same return rule. When both routes hold, the display
  evidence names the context, marked "(screen N)" when it was not the primary display.
  Background work (ticket 168) comes first and is strong evidence with NO time cap:
  the idle seconds of a stretch that a known work process covered (an AI agent such as
  Claude Code or Codex, a build or test run, a render, a call, voice control; the agent
  measures their CPU, `facts.stretch_background`) are `background` work, engaged and not
  idle, whatever the job, the context in front, a lock screen or the return. Only the
  rest of the stretch goes through the rules above, judged on its uncovered length; the
  per-role limits stay, for that weak (circumstantial) evidence only.
  `idle_pct` is the away (unexplained) share of active + idle time; `raw_idle_pct` the
  plain no-input share; `attended_idle_min` the attended time; `background_work_min`
  the background work; `longest_idle_min` the longest away stretch.

`pattern_of` names the day by fixed rules whose thresholds follow the job's work
rhythm (`skills.Skill.rhythm`): see `THRESHOLDS`.

`norms` turns stored reports' `behavior.metrics` into the medians of peers in the
same role (`role_norm`) and of the person's own previous days (`baseline`), so it
costs no query over raw data.
"""

from __future__ import annotations

from collections import defaultdict
from datetime import datetime
from statistics import median
from zoneinfo import ZoneInfo

from .skills import SKILLS, Skill, skill_for

# ── definitions ─────────────────────────────────────────────────────────

COMMUNICATION = (
    "chat.engosoft.com", "chatwoot",  # customer chats
    "whatsapp", "telegram", "messenger", "discord", "slack",
    "teams", "zoom", "meet.google.com",
    "zoho mail", "mail.zoho", "outlook", "mail.google.com", "gmail",
    "yeastar", "linkus",  # the PBX and its softphone
)
FOCUS_GAP_S = 120
COMM_BREAK_S = 30
FOCUS_BLOCK_MIN = 20
FLICKER_S = 3
MIN_DAYS = 3  # fewer stored days than this: no role_norm / baseline
NORM_DAYS = 14

METRIC_KEYS = (
    "start", "end", "active_min", "idle_pct", "focus_blocks", "longest_focus_min", "deep_work_min",
    "switches_per_hour", "communication_pct", "production_pct", "non_work_pct", "longest_idle_min", "peak_hour",
    "attended_idle_min", "raw_idle_pct", "interruptions_per_hour", "background_work_min",
)
CLOCK_KEYS = ("start", "end")

# Pattern rules, first match wins:
#   light_day     active_min < LIGHT_DAY_MIN
#   communicator  communication_pct >= COMMUNICATOR_PCT
#   deep_focus    deep_work_min / active_min >= deep_share and longest_focus_min >= DEEP_LONGEST_MIN
#   fragmented    interruptions_per_hour >= fragmented_interruptions and longest_focus_min < FRAGMENTED_LONGEST_MAX
#                 (a day stored before ticket 167 has no interruptions: switches_per_hour >= fragmented_switches)
#   steady        production_pct + communication_pct >= STEADY_WORK_PCT and non_work_pct < STEADY_NON_WORK_MAX
#   mixed         anything else
# A reactive job (sales, operation, moderation, help desk, administration) switches and
# talks by design, so it must switch far more before the day reads as fragmented, and
# less unbroken time makes a deep-focus day; a maker job (design, video, LMS, developers)
# is the opposite.
LIGHT_DAY_MIN = 90
COMMUNICATOR_PCT = 50
DEEP_LONGEST_MIN = 45
FRAGMENTED_LONGEST_MAX = 20
STEADY_WORK_PCT = 60
STEADY_NON_WORK_MAX = 15
THRESHOLDS = {
    # A reactive job's interruptions are non-work only, so fewer of them already say a lot.
    "reactive": {"fragmented_switches": 90, "fragmented_interruptions": 10, "deep_share": 0.35},
    "mixed": {"fragmented_switches": 60, "fragmented_interruptions": 20, "deep_share": 0.45},
    "maker": {"fragmented_switches": 40, "fragmented_interruptions": 12, "deep_share": 0.50},
}
# Patterns that are this rhythm's normal day (the model is told; the rest read as unusual).
EXPECTED = {
    "reactive": {"communicator", "steady", "deep_focus"},
    "mixed": {"steady", "deep_focus", "communicator"},
    "maker": {"deep_focus", "steady"},
}


def is_communication(name: str, skill: Skill | None = None) -> bool:
    n = (name or "").lower()
    if skill and any(x in n for x in skill.not_communication):
        return False
    return any(x in n for x in COMMUNICATION)


def _label(labels: dict, kind: str, name: str) -> str | None:
    if kind == "browser":  # browser time with no known site is not labelled
        return None
    return (labels.get(("domain" if kind == "domain" else "app", name)) or {}).get("label")


def classify(timeline: list, labels: dict, skill: Skill | None = None) -> list[tuple[int, int, str, str]]:
    """Each segment as (start, end, key, class): class is communication, production,
    non_work or other (neutral, unlabelled, browser time with no site)."""
    out = []
    for start, end, kind, name in timeline:
        if is_communication(name, skill):
            cls = "communication"
        else:
            label = _label(labels, kind, name)
            cls = "production" if label in ("core", "supporting") else "non_work" if label == "non_work" else "other"
        out.append((int(start), int(end), f"{kind}:{name}", cls))
    return out


def focus_stretches(segments: list[tuple[int, int, str, str]]) -> list[int]:
    """Production seconds of each focus stretch, in time order (blocks and shorter ones)."""
    stretches: list[int] = []
    worked, last_end, chat = 0, None, 0
    for start, end, _, cls in segments:
        if cls == "communication":
            chat += end - start
        if cls == "non_work" or (cls == "communication" and chat > COMM_BREAK_S):
            if worked:
                stretches.append(worked)
            worked, last_end = 0, None
        elif cls == "production":
            if last_end is not None and start - last_end > FOCUS_GAP_S:
                stretches.append(worked)
                worked = 0
            worked += end - start
            last_end = end if last_end is None else max(last_end, end)
            chat = 0
    if worked:
        stretches.append(worked)
    return stretches


def switches(segments: list[tuple[int, int, str, str]]) -> int:
    keys = [key for start, end, key, _ in segments if end - start >= FLICKER_S]
    return sum(1 for a, b in zip(keys, keys[1:]) if a != b)


def interruptions(segments: list[tuple[int, int, str, str]], skill: Skill | None = None) -> int:
    """Switches that leave the work (ticket 167): into a non-work item, or into
    communication unless the job is reactive (chat, mail and calls are its work). A move
    between two of the job's tools, or through a neutral surface, is not one."""
    leaving = {"non_work"} if skill and skill.rhythm == "reactive" else {"non_work", "communication"}
    kept = [(key, cls) for start, end, key, cls in segments if end - start >= FLICKER_S]
    return sum(1 for (a, _), (b, cls) in zip(kept, kept[1:]) if a != b and cls in leaving)


# ── attended vs away idle (ticket 165) ──────────────────────────────────

ATTENDED, AWAY = "attended", "away"
TOP_CONTEXTS = 3


def _item_label(labels: dict, ctx: dict) -> str | None:
    if ctx["kind"] not in ("app", "domain"):
        return None
    return (labels.get((ctx["kind"], ctx["name"])) or {}).get("label")


def came_back_to_work(stretch: dict, labels: dict, skill: Skill) -> tuple[bool, str]:
    """Whether the person returned to work right after the stretch, and why not."""
    if stretch.get("suspended_after"):
        return False, "suspended"
    for ctx in stretch.get("after") or []:
        if ctx["kind"] == "lock":
            return False, "locked"  # they had to unlock the screen
        label = _item_label(labels, ctx)
        if label == "neutral":
            continue  # the desktop or file manager on the way back
        if label in ("core", "supporting") or skill.attended_limit_min(ctx) is not None:
            return True, ""
        return False, "not_work_after"
    return False, "no_return"


# A display must show the job's passive tools for at least this share of a stretch.
DISPLAY_MAJORITY = 0.5


def screen_label(ctx: dict, display_index: int, is_primary: bool) -> str:
    """How an attended context is named: "Zoom", or "Zoom (screen 2)" off the primary."""
    name = ctx.get("display") or ctx["name"]
    return name if is_primary else f"{name} (screen {display_index + 1})"


def display_evidence(stretch: dict, skill: Skill) -> dict | None:
    """The display that showed the job's passive tools for most of the stretch:
    {context, limit, display_index, is_primary, seconds}, or None. Contexts of a display
    that match a passive tool are added up (a meeting's title changes); the one shown
    longest names it and sets the limit. A lock screen on any display means none."""
    shown = stretch.get("displays") or []
    if any(d["kind"] == "lock" for d in shown):
        return None
    per: dict[int, dict] = {}
    for d in shown:
        limit = skill.attended_limit_min(d)
        if limit is None:
            continue
        e = per.setdefault(d["display_index"], {"display_index": d["display_index"], "is_primary": d["is_primary"],
                                                "seconds": 0, "context": d, "limit": limit, "top": 0})
        e["seconds"] += d["seconds"]
        if d["seconds"] > e["top"]:
            e["context"], e["limit"], e["top"] = d, limit, d["seconds"]
    # Of the displays that qualify, one whose tool's limit covers the stretch wins (a
    # meeting on screen 2 explains what the editor on screen 1 cannot), then the longest.
    qualifying = [e for e in per.values() if e["seconds"] >= DISPLAY_MAJORITY * stretch["seconds"]]
    best = max(qualifying, default=None, key=lambda e: (
        stretch["seconds"] <= e["limit"] * 60, e["seconds"], e["is_primary"], -e["display_index"]))
    if not best:
        return None
    return {k: best[k] for k in ("context", "limit", "display_index", "is_primary", "seconds")}


def judge_idle(stretch: dict, labels: dict, skill: Skill) -> tuple[str, str, str | None]:
    """(attended | away, reason, the context it is credited to) for one idle stretch of
    `facts.idle_stretches`. The display route (ticket 166) is tried first; the context
    in front when input stopped is the fallback."""
    before = stretch.get("before")
    if before and before["kind"] == "lock":
        return AWAY, "locked", None
    evidence = display_evidence(stretch, skill)
    display_why = None
    if evidence:
        if stretch["seconds"] > evidence["limit"] * 60:
            display_why = "too_long"
        else:
            back, why = came_back_to_work(stretch, labels, skill)
            if not back:
                return AWAY, why, None  # the return rule is the same for both routes
            return ATTENDED, "", screen_label(evidence["context"], evidence["display_index"], evidence["is_primary"])
    if not before:
        return AWAY, display_why or "no_context", None
    limit = skill.attended_limit_min(before)
    if limit is None:
        return AWAY, display_why or "not_passive", None
    if stretch["seconds"] > limit * 60:
        return AWAY, "too_long", None
    back, why = came_back_to_work(stretch, labels, skill)
    return (ATTENDED, "", before.get("display") or before["name"]) if back else (AWAY, why, None)


def classify_idle(stretch: dict, labels: dict, skill: Skill) -> tuple[str, str]:
    """(attended | away, reason) for one idle stretch of `facts.idle_stretches`."""
    cls, reason, _ = judge_idle(stretch, labels, skill)
    return cls, reason


BACKGROUND_TOP = 5


def idle_split(facts: dict, labels: dict, skill: Skill | None = None) -> dict:
    """The day's idle time split into background work, attended and away:
    {raw_s, background_s, attended_s, away_s, longest_away_s,
    background_contexts: [{process, kind, minutes}] (top BACKGROUND_TOP by covered idle
    time), background_by_hour: {hour: seconds}, contexts: [{context, minutes}] (the top
    TOP_CONTEXTS of attended time), by_hour: {hour: attended seconds}}.

    Background work (ticket 168) is taken first and in full; the attended / away rules
    judge only what it left uncovered. Facts without `idle_stretches` (stored before
    ticket 165) count all idle as away."""
    skill = skill or SKILLS["general"]
    raw = int(facts.get("idle_s") or 0)
    stretches = facts.get("idle_stretches")
    if stretches is None:
        longest = int(facts.get("longest_idle_s") or 0)
        return {"raw_s": raw, "background_s": 0, "attended_s": 0, "away_s": raw, "longest_away_s": longest,
                "background_contexts": [], "background_by_hour": {}, "contexts": [], "by_hour": {}}
    background = attended = longest_away = 0
    contexts: dict[str, int] = defaultdict(int)
    processes: dict[tuple[str, str], int] = defaultdict(int)
    by_hour: dict[int, int] = defaultdict(int)
    bg_by_hour: dict[int, int] = defaultdict(int)
    for st in stretches:
        covered = min(int(st.get("background_s") or 0), st["seconds"])
        if covered:
            background += covered
            for p in st.get("background") or []:
                processes[(p["process"], p["kind"])] += p["seconds"]
            for hour, secs in (st.get("background_hours") or {}).items():
                bg_by_hour[int(hour)] += secs
        rest = st["seconds"] - covered
        if rest <= 0:
            continue
        # Only the uncovered part is weak evidence, judged by the usual rules on its length.
        part = st if not covered else {**st, "seconds": rest}
        cls, _, credited = judge_idle(part, labels, skill)
        if cls == ATTENDED:
            attended += rest
            contexts[credited or "unknown"] += rest
            bg_hours = (st.get("background_hours") or {}) if covered else {}
            for hour, secs in (st.get("hours") or {}).items():
                by_hour[int(hour)] += max(0, secs - int(bg_hours.get(hour, bg_hours.get(str(hour), 0))))
        else:
            longest_away = max(longest_away, min(rest, int(st.get("longest_uncovered_s") or rest)) if covered else rest)
    background = min(background, raw)
    attended = min(attended, raw - background)
    top = sorted(contexts.items(), key=lambda kv: (-kv[1], kv[0]))[:TOP_CONTEXTS]
    top_bg = sorted(processes.items(), key=lambda kv: (-kv[1], kv[0]))[:BACKGROUND_TOP]
    return {
        "raw_s": raw, "background_s": background, "attended_s": attended, "away_s": raw - background - attended,
        "longest_away_s": longest_away,
        "background_contexts": [{"process": p, "kind": k, "minutes": round(secs / 60)}
                                for (p, k), secs in top_bg if round(secs / 60) > 0],
        "background_by_hour": dict(bg_by_hour),
        "contexts": [{"context": c, "minutes": round(secs / 60)} for c, secs in top if round(secs / 60) > 0],
        "by_hour": dict(by_hour),
    }


def _pct(part: float, whole: float) -> int:
    return round(100 * part / whole) if whole else 0


def peak_hour(facts: dict, timeline: list, tz: ZoneInfo | None) -> int | None:
    hourly = {h["hour"]: h["active_s"] for h in facts.get("hourly") or [] if h.get("active_s")}
    if not hourly and timeline and tz is not None:
        per = defaultdict(int)
        for start, end, *_ in timeline:
            per[datetime.fromtimestamp(start, tz).hour] += end - start
        hourly = dict(per)
    return max(sorted(hourly), key=lambda h: hourly[h]) if hourly else None


def compute_metrics(
    facts: dict, labels: dict, skill: Skill | None = None, tz: ZoneInfo | None = None, idle: dict | None = None
) -> dict:
    """The day's behavior metrics (the contract's `behavior.metrics`). `idle` is the
    day's `idle_split` (computed here when not given)."""
    timeline = facts.get("timeline") or []
    segments = classify(timeline, labels, skill)
    total = sum(end - start for start, end, _, _ in segments)
    by_class: dict[str, int] = defaultdict(int)
    for start, end, _, cls in segments:
        by_class[cls] += end - start
    stretches = focus_stretches(segments)
    blocks = [s for s in stretches if s >= FOCUS_BLOCK_MIN * 60]
    active_s = int(facts.get("active_s") or 0)
    idle = idle or idle_split(facts, labels, skill)
    idle_s = idle["raw_s"]
    return {
        "start": facts.get("first_activity"),
        "end": facts.get("last_activity"),
        "active_min": round(active_s / 60),
        # Unexplained idle: time away from the job's tools (ticket 165).
        "idle_pct": _pct(idle["away_s"], active_s + idle_s),
        "focus_blocks": len(blocks),
        "longest_focus_min": round(max(stretches, default=0) / 60),
        "deep_work_min": round(sum(blocks) / 60),
        "switches_per_hour": round(switches(segments) / (active_s / 3600), 1) if active_s else 0.0,
        "interruptions_per_hour": round(interruptions(segments, skill) / (active_s / 3600), 1) if active_s else 0.0,
        "communication_pct": _pct(by_class["communication"], total),
        "production_pct": _pct(by_class["production"], total),
        "non_work_pct": _pct(by_class["non_work"], total),
        "longest_idle_min": round(idle["longest_away_s"] / 60),
        "peak_hour": peak_hour(facts, timeline, tz),
        "attended_idle_min": round(idle["attended_s"] / 60),
        "raw_idle_pct": _pct(idle_s, active_s + idle_s),
        # Idle covered by real work running without input (ticket 168).
        "background_work_min": round(idle.get("background_s", 0) / 60),
    }


def pattern_of(m: dict, skill: Skill) -> str:
    t = THRESHOLDS.get(skill.rhythm, THRESHOLDS["mixed"])
    active = m["active_min"] or 0
    if active < LIGHT_DAY_MIN:
        return "light_day"
    if m["communication_pct"] >= COMMUNICATOR_PCT:
        return "communicator"
    if m["deep_work_min"] / active >= t["deep_share"] and m["longest_focus_min"] >= DEEP_LONGEST_MIN:
        return "deep_focus"
    if m.get("interruptions_per_hour") is not None:
        scattered = m["interruptions_per_hour"] >= t["fragmented_interruptions"]
    else:  # stored before ticket 167
        scattered = m["switches_per_hour"] >= t["fragmented_switches"]
    if scattered and m["longest_focus_min"] < FRAGMENTED_LONGEST_MAX:
        return "fragmented"
    if m["production_pct"] + m["communication_pct"] >= STEADY_WORK_PCT and m["non_work_pct"] < STEADY_NON_WORK_MAX:
        return "steady"
    return "mixed"


# ── medians of stored days ──────────────────────────────────────────────


def _minutes(clock: str) -> int:
    h, m = clock.split(":")
    return int(h) * 60 + int(m)


def medians(rows: list[dict]) -> dict:
    """The median of each metric over stored days; clocks stay "HH:MM", the rest are
    numbers (switches_per_hour to one decimal, the others whole). None when no day has it."""
    out: dict = {}
    for k in METRIC_KEYS:
        values = [r.get(k) for r in rows if r.get(k) is not None]
        if k in CLOCK_KEYS:
            mins = [_minutes(v) for v in values if isinstance(v, str) and ":" in v]
            m = round(median(mins)) if mins else None
            out[k] = f"{m // 60:02d}:{m % 60:02d}" if m is not None else None
        elif not values:
            out[k] = None
        elif k in ("switches_per_hour", "interruptions_per_hour"):
            out[k] = round(float(median(values)), 1)
        else:
            out[k] = round(median(values))
    return out


def norms(history: list[dict], user_id: str, skill: Skill) -> tuple[dict | None, dict | None]:
    """(role_norm, baseline) from stored days before the report's day.

    history: [{user_id, day, employee: {job, department, department_path}, metrics}],
    one row per person and day. role_norm: other people whose skill is this one;
    baseline: the person's own days. Each is None under MIN_DAYS days.
    """
    skills: dict[str, str] = {}
    peers, own = [], []
    for r in history:
        m = r.get("metrics")
        if not isinstance(m, dict):
            continue
        uid = str(r["user_id"])
        if uid == str(user_id):
            own.append(m)
            continue
        if uid not in skills:
            e = r.get("employee") or {}
            skills[uid] = skill_for(e.get("job"), e.get("department"), e.get("department_path")).key
        if skills[uid] == skill.key:
            peers.append((uid, m))
    role_norm = baseline = None
    if len(peers) >= MIN_DAYS:
        role_norm = {"skill": skill.key, "peers": len({u for u, _ in peers}), **medians([m for _, m in peers])}
    if len(own) >= MIN_DAYS:
        baseline = {"days": len(own), **medians(own)}
    return role_norm, baseline


def build(
    facts: dict, labels: dict, skill: Skill, user_id: str, history: list[dict], tz: ZoneInfo | None = None,
    idle: dict | None = None,
) -> dict:
    """The report's `behavior`, without the model's insights (empty until written)."""
    m = compute_metrics(facts, labels, skill, tz, idle)
    role_norm, baseline = norms(history, user_id, skill)
    return {"pattern": pattern_of(m, skill), "metrics": m, "role_norm": role_norm, "baseline": baseline, "insights": []}


# ── the model's view: words only ────────────────────────────────────────

# What the model is told, and the metric each comparison reads.
COMPARED = {
    "focus": "deep_work_min",
    "longest_focus": "longest_focus_min",
    # Breaks out of the work only; moving between the job's own tools is not counted (ticket 167).
    "breaks_from_work": "interruptions_per_hour",
    "communication": "communication_pct",
    "production": "production_pct",
    "non_work": "non_work_pct",
    "idle": "idle_pct",
    "active_time": "active_min",
    "start": "start",
}
PCT_NEAR, PCT_FAR = 8, 20  # percentage points
RATIO_NEAR, RATIO_FAR = 1.15, 1.5
ABS_NEAR = {"deep_work_min": 15, "longest_focus_min": 10, "active_min": 30, "switches_per_hour": 5, "interruptions_per_hour": 3}
CLOCK_NEAR, CLOCK_FAR = 20, 60  # minutes


def compare(key: str, today, ref) -> str | None:
    """Today against a reference median, in words: "well above", "above", "similar",
    "below", "well below" (for the start time: "much earlier" … "much later")."""
    if today is None or ref is None:
        return None
    if key in CLOCK_KEYS:
        d = _minutes(today) - _minutes(ref)
        if abs(d) < CLOCK_NEAR:
            return "similar"
        return ("much " if abs(d) >= CLOCK_FAR else "") + ("later" if d > 0 else "earlier")
    if key.endswith("_pct"):
        d = today - ref
        if abs(d) < PCT_NEAR:
            return "similar"
        return ("well " if abs(d) >= PCT_FAR else "") + ("above" if d > 0 else "below")
    if abs(today - ref) < ABS_NEAR.get(key, 0) or (today == ref):
        return "similar"
    ratio = today / ref if ref else float("inf")
    if ratio >= RATIO_FAR:
        return "well above"
    if ratio >= RATIO_NEAR:
        return "above"
    if ratio <= 1 / RATIO_FAR:
        return "well below"
    if ratio <= 1 / RATIO_NEAR:
        return "below"
    return "similar"


def _share(pct: int) -> str:
    return "most" if pct >= 50 else "a large part" if pct >= 30 else "some" if pct >= 10 else "little"


def _part_of_day(hour: int | None) -> str | None:
    if hour is None:
        return None
    return "morning" if hour < 11 else "midday" if hour < 14 else "afternoon" if hour < 18 else "evening"


def today_in_words(m: dict) -> dict:
    blocks = m["focus_blocks"]
    longest = m["longest_focus_min"]
    breaks = m.get("interruptions_per_hour")
    return {
        "focus_blocks": "none" if not blocks else "one" if blocks == 1 else "a few" if blocks <= 3 else "many",
        "longest_focus": "none" if longest < 5 else "short" if longest < FOCUS_BLOCK_MIN else "moderate" if longest < 45
        else "long" if longest < 90 else "very long",
        # Leaving the work for chat (non-reactive jobs) or non-work; a move between the job's
        # own tools is not a break (ticket 167). Unknown for a day stored before it.
        "breaks_from_work": None if breaks is None else "few" if breaks < 4 else "some" if breaks < 10
        else "frequent" if breaks < 20 else "very frequent",
        "communication": _share(m["communication_pct"]),
        "production": _share(m["production_pct"]),
        "non_work": _share(m["non_work_pct"]),
        # Away (unexplained) idle only; attended idle is work (ticket 165).
        "idle": "high" if m["idle_pct"] >= 40 else "moderate" if m["idle_pct"] >= 20 else "low",
        "longest_idle": "short" if m["longest_idle_min"] < 15 else "moderate" if m["longest_idle_min"] < 45 else "long",
        "peak": _part_of_day(m["peak_hour"]),
    }


def duration_words(minutes: int | float) -> str:
    """A span of time in words, no digits: "a few minutes" … "several hours"."""
    if minutes < 15:
        return "a few minutes"
    if minutes < 40:
        return "about half an hour"
    if minutes < 75:
        return "about an hour"
    if minutes < 150:
        return "about two hours"
    return "several hours"


def comparisons(m: dict, ref: dict | None) -> dict | None:
    if not ref:
        return None
    out = {name: w for name, key in COMPARED.items() if (w := compare(key, m.get(key), ref.get(key)))}
    return out or None


def context(behavior: dict | None, skill: Skill) -> dict | None:
    """The day's behavior for the analysis model: the pattern, whether it is usual for
    the job, the day in words, and words against peers and the person's usual days."""
    if not behavior:
        return None
    m, pattern = behavior["metrics"], behavior["pattern"]
    out = {
        "pattern": pattern,
        "fit": "neutral" if pattern in ("light_day", "mixed")
        else "usual for this job" if pattern in EXPECTED.get(skill.rhythm, set()) else "unusual for this job",
        "today": {k: v for k, v in today_in_words(m).items() if v is not None},
    }
    if peers := comparisons(m, behavior.get("role_norm")):
        out["vs_peers"] = peers
    if usual := comparisons(m, behavior.get("baseline")):
        out["vs_usual"] = usual
    return out
