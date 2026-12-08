"""A realistic employee-day (an operation team leader at the company), for context tests.

Built like `facts.day_facts` output: the evidence follows a real day's shape — one
long Chatwoot item, WhatsApp, PBX, OneDrive sheets, many short Odoo records — and
is filled to the evidence cap (80) with the short items such days really have.
"""

from __future__ import annotations

import pytest

from bibo_ai.scoring import compute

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
    }


@pytest.fixture
def day():
    facts = realistic_facts()
    metrics = compute(facts, LABELS, 6, "ar")
    return {"person": dict(PERSON), "facts": facts, "labels": dict(LABELS), "metrics": metrics}
