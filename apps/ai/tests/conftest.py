"""A realistic employee-day (an operation team leader at the company), for context tests.

Built like `facts.day_facts` output: the evidence follows a real day's shape — one
long Chatwoot item, WhatsApp, PBX, OneDrive sheets, many short Odoo records — and
is filled to the evidence cap (80) with the short items such days really have.
"""

from __future__ import annotations

from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

from bibo_ai import behavior
from bibo_ai.scoring import compute
from bibo_ai.skills import skill_for

TZ = ZoneInfo("Africa/Cairo")
DAY = date(2026, 12, 8)

PERSON = {
    "user_id": "u1", "name": "N", "name_ar": "", "job": "Operation Team Leader", "department": "Operation Department",
    "department_path": "Board / CEO / Sales Operation Sector / Operation Department", "manager": "M",
}

# (kind, source, title, seconds)
REAL = [
    ("site", "chat.engosoft.com", "Chatwoot", 8340),
    ("site", "web.whatsapp.com", "WhatsApp", 1440),
    ("site", "engosoft-pbx.ras.yeastar.com", "PBX", 960),
    ("site", "outlook.live.com", "Calendar - Abdelrahman Adel - Outlook", 960),
    ("site", "onedrive.live.com", "SCHEDULE REPORT - 2026.xlsx - Microsoft Excel Online", 840),
    ("site", "engosoft.com", "Odoo - Events", 360),
    ("app", "Microsoft.Notes", "Sticky Notes", 360),
    ("app", "Windows Explorer", "", 300),
    ("site", "engosoft.com", "Odoo", 300),
    ("site", "onedrive.live.com", "Productivity ( Archticture) 2026.xlsx", 300),
    ("site", "onedrive.live.com", "Productivity ( Management ) 2026.xlsx", 290),
    ("app", "Zoho Mail - Desktop", "New Mail - Zoho Mail ([email])", 240),
    ("site", "engosoft.com", "Odoo - Attendees", 240),
    ("site", "engosoft.com", "Odoo - آلاء سبع حمو", 230),
    ("site", "engosoft.com", "Odoo - Samy Kamal Elalfy", 180),
    ("site", "gemini.google.com", "ترجمة رسالة ترحيب بالعربية - Google Gemini", 170),
    ("app", "Microsoft Excel", "Journal Entry (account.move) - 2026-12-08T094055.756 - Excel", 170),
    ("app", "Microsoft Excel", "582222 - Excel", 160),
    ("site", "engosoft.com", "Odoo - Maha Mohammed Mahmoud Sutum", 120),
    ("site", "engosoft.com", "Odoo - MUJAHID ABD ALRASOUL MUSTAFA ALNAEEM", 120),
    ("app", "Zoho Mail - Desktop", "Inbox - Zoho Mail ([email])", 110),
    ("site", "engosoft.com", "Odoo - Events - 1 Message", 100),
    ("site", "engosoft.com", "Odoo - New", 100),
    ("site", "onedrive.live.com", "Operation Support Needs (1).xlsx", 95),
    ("site", "chatgpt.com", "ChatGPT: Chat, Work, Create & Code with AI", 45),
    ("site", "onedrive.live.com", "Productivity (Engineering ) 2026.xlsx", 70),
    ("app", "Windows Explorer", "Downloads", 65),
    ("site", "docs.google.com", "E- Learning 13-05-2026 - Google Sheets", 62),
    ("site", "engosoft.com", "Odoo - MUJAHID ABDALRASOUL MUSTAFA ALNAEEM", 61),
    ("site", "engosoft.com", "Odoo - S22618", 58),
]
FILLER_NAMES = [
    "Ahmed Mostafa Kamal", "Mona Adel Hassan", "Youssef Ibrahim", "سارة محمود علي", "Khaled Abdelaziz", "Nour El Din Samir",
    "محمد عبد الرحمن", "Omar Farouk", "Hager Salah", "Mariam Tarek", "Islam Gamal", "Reem Yasser",
]


def _filler() -> list[tuple]:
    out = []
    for i in range(80 - len(REAL)):
        if i % 10 == 9:
            out.append(("site", "chat.engosoft.com", f"Chatwoot - Conversation {i}", 40 + i))
        elif i % 7 == 6:
            out.append(("site", "cert-application.pmi.org", f"PMI Certification - Application review {i}", 50 + i))
        else:
            out.append(("site", "engosoft.com", f"Odoo - {FILLER_NAMES[i % len(FILLER_NAMES)]} ({i})", 31 + i))
    return out


def realistic_evidence() -> list[dict]:
    rows = sorted(REAL + _filler(), key=lambda r: -r[3])
    return [
        {"id": i, "kind": k, "source": src, "title": title, "path": "/odoo/action" if src == "engosoft.com" else None,
         "seconds": secs, "first": "09:30", "last": "18:45"}
        for i, (k, src, title, secs) in enumerate(rows, start=1)
    ]


LABELS = {
    ("domain", "chat.engosoft.com"): {"label": "core", "category": "customer chat"},
    ("domain", "web.whatsapp.com"): {"label": "core", "category": "messaging"},
    ("domain", "engosoft-pbx.ras.yeastar.com"): {"label": "core", "category": "telephony"},
    ("domain", "engosoft.com"): {"label": "core", "category": "erp"},
    ("domain", "outlook.live.com"): {"label": "supporting", "category": "email"},
    ("domain", "onedrive.live.com"): {"label": "supporting", "category": "cloud storage"},
    ("domain", "gemini.google.com"): {"label": "supporting", "category": "ai assistant"},
    ("domain", "chatgpt.com"): {"label": "supporting", "category": "ai assistant"},
    ("domain", "docs.google.com"): {"label": "supporting", "category": "documents"},
    ("domain", "cert-application.pmi.org"): {"label": "supporting", "category": "certification"},
    ("app", "Microsoft.Notes"): {"label": "supporting", "category": "notes"},
    ("app", "Windows Explorer"): {"label": "neutral", "category": "system"},
    ("app", "Zoho Mail - Desktop"): {"label": "supporting", "category": "email"},
    ("app", "Microsoft Excel"): {"label": "supporting", "category": "spreadsheet"},
}


# One working cycle of the operation lead: (kind, name, seconds), repeated through the day
# with a short idle gap after each cycle and a lunch break.
CYCLE = [
    ("domain", "chat.engosoft.com", 420), ("domain", "web.whatsapp.com", 90), ("domain", "chat.engosoft.com", 300),
    ("domain", "engosoft.com", 120), ("domain", "engosoft-pbx.ras.yeastar.com", 180), ("domain", "chat.engosoft.com", 240),
    ("domain", "onedrive.live.com", 150), ("app", "Zoho Mail - Desktop", 60), ("domain", "engosoft.com", 90),
    ("app", "Windows Explorer", 20), ("app", "Microsoft Excel", 200), ("domain", "chat.engosoft.com", 2),
    ("domain", "gemini.google.com", 45), ("browser", "Microsoft Edge", 15),
]


def realistic_timeline() -> list[list]:
    t = int(datetime(2026, 12, 8, 9, 20, tzinfo=TZ).timestamp())
    lunch = int(datetime(2026, 12, 8, 13, 30, tzinfo=TZ).timestamp())
    end = int(datetime(2026, 12, 8, 19, 7, tzinfo=TZ).timestamp())
    out = []
    while t < end:
        for kind, name, secs in CYCLE:
            out.append([t, t + secs, kind, name])
            t += secs
        t += 240  # idle: no foreground time is recorded
        if lunch <= t < lunch + 3600:
            t += 2700
    return out


def peer_history(n_peers: int = 4, days: int = 10) -> list[dict]:
    """Stored behavior metrics of other operation staff and of the person, before DAY."""
    rows = []
    emp = {"job": "Operation Specialist", "department": "Operation Department", "department_path": "Board / CEO / Operation Department"}
    for d in range(1, days + 1):
        for p in range(n_peers):
            m = {"start": "09:%02d" % (10 + p * 5), "end": "17:30", "active_min": 300 + 10 * p, "idle_pct": 30 + p,
                 "focus_blocks": 0, "longest_focus_min": 8, "deep_work_min": 0, "switches_per_hour": 70.0 + p,
                 "communication_pct": 60 + p, "production_pct": 30, "non_work_pct": 3, "longest_idle_min": 25, "peak_hour": 11}
            rows.append({"user_id": f"peer{p}", "day": DAY - timedelta(days=d), "employee": emp, "metrics": m})
        rows.append({"user_id": "u1", "day": DAY - timedelta(days=d), "employee": emp,
                     "metrics": {"start": "09:30", "end": "18:30", "active_min": 280, "idle_pct": 40, "focus_blocks": 0,
                                 "longest_focus_min": 6, "deep_work_min": 0, "switches_per_hour": 60.0, "communication_pct": 55,
                                 "production_pct": 35, "non_work_pct": 2, "longest_idle_min": 30, "peak_hour": 12}})
    return rows


def realistic_idle_stretches() -> list[dict]:
    """Idle stretches of the operation lead (ticket 165): calls on the PBX and waits on
    Chatwoot (attended), a lunch break and the end of the day (away)."""
    def ctx(kind, name):
        return {"kind": kind, "name": name, "title": "", "path": "", "display": name}

    pbx, chat, wa = ctx("domain", "engosoft-pbx.ras.yeastar.com"), ctx("domain", "chat.engosoft.com"), ctx("domain", "web.whatsapp.com")
    t = int(datetime(2026, 12, 8, 10, 0, tzinfo=TZ).timestamp())
    rows = [(0, 15, pbx, [chat]), (60, 8, chat, [chat]), (120, 18, pbx, [ctx("domain", "engosoft.com")]), (180, 9, wa, [chat]),
            (240, 45, chat, [chat]), (300, 12, ctx("domain", "outlook.live.com"), [chat]), (500, 30, chat, [])]
    return [{"start": t + a * 60, "end": t + (a + m) * 60, "seconds": m * 60, "hours": {10 + a // 60: m * 60},
             "before": before, "after": after, "suspended_after": False} for a, m, before, after in rows]


def realistic_facts() -> dict:
    evidence = realistic_evidence()
    domains: dict[str, int] = {}
    apps: dict[str, int] = {}
    for e in evidence:
        target = domains if e["kind"] == "site" else apps
        target[e["source"]] = target.get(e["source"], 0) + e["seconds"]
    hourly = [
        {"hour": h, "active_s": 1800 + 60 * h, "idle_s": 1500, "top_app": "Microsoft Edge",
         "top_domain": "chat.engosoft.com" if h % 3 else "engosoft.com"}
        for h in range(9, 20)
    ]
    return {
        "active_s": 5 * 3600, "idle_s": 4 * 3600, "span_s": 10 * 3600, "first_activity": "09:20", "last_activity": "19:07",
        "browser_unattributed_s": 0,
        "apps": [{"name": "Microsoft Edge", "seconds": 30000, "browser": True, "titles": []}]
        + [{"name": n, "seconds": s, "browser": False, "titles": []} for n, s in apps.items()],
        "domains": [{"domain": d, "seconds": s, "titles": []} for d, s in domains.items()],
        "hourly": hourly,
        "tasks": [],
        "evidence": evidence,
        "timeline": realistic_timeline(),
        "longest_idle_s": 2700,
        "idle_stretches": realistic_idle_stretches(),
    }


@pytest.fixture
def day():
    facts = realistic_facts()
    skill = skill_for(PERSON["job"], PERSON["department"], PERSON["department_path"])
    metrics = compute(facts, LABELS, 6, "ar", skill)
    beh = behavior.build(facts, LABELS, skill, "u1", peer_history(), TZ)
    return {"person": dict(PERSON), "facts": facts, "labels": dict(LABELS), "metrics": metrics, "behavior": beh}
