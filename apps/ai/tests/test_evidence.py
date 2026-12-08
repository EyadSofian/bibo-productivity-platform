from datetime import datetime
from zoneinfo import ZoneInfo

from bibo_ai.facts import EVIDENCE_MAX, build_evidence, clean_title, url_path

TZ = ZoneInfo("Africa/Cairo")


def ts(hh: int, mm: int = 0) -> int:
    return int(datetime(2026, 12, 8, hh, mm, tzinfo=TZ).timestamp())


def sample(app, title, at, secs):
    return {"app_name": app, "window_title": title, "ts": at, "duration_s": secs}


def visit(url, title, at, secs):
    return {"url": url, "page_title": title, "ts": at, "duration_s": secs}


# ── title cleaning ─────────────────────────────────────────────────────


def test_browser_suffixes_are_stripped():
    assert clean_title("Q4 budget - Google Sheets - Google Chrome") == "Q4 budget - Google Sheets"
    assert clean_title("Inbox — Mozilla Firefox") == "Inbox"
    assert clean_title("Campaign brief - Microsoft​ Edge") == "Campaign brief"
    assert clean_title("Campaign brief - Microsoft Edge") == "Campaign brief"
    assert clean_title("Docs - Brave") == "Docs"
    assert clean_title("Docs - Opera") == "Docs"
    assert clean_title("Apple – Safari") == "Apple"
    assert clean_title("Report - Google Chrome - Work") == "Report"
    assert clean_title("Sales deck and 3 more pages - Personal - Microsoft​ Edge") == "Sales deck"


def test_unread_counter_and_whitespace_go():
    assert clean_title("(3) WhatsApp Business") == "WhatsApp Business"
    assert clean_title("(12+)   Inbox \n  team ") == "Inbox team"
    assert clean_title("Figma ​ file") == "Figma file"


def test_emails_and_long_numbers_are_redacted():
    assert clean_title("Re: offer - ahmed.ali+x@example.co.uk - Gmail") == "Re: offer - [email] - Gmail"
    assert clean_title("Order 123456789 for client 01012345678") == "Order [number] for client [number]"
    # Short numbers are names, not identifiers.
    assert clean_title("Q4 2026 budget v12") == "Q4 2026 budget v12"
    assert clean_title("طلب رقم ٠١٠١٢٣٤٥٦٧٨") == "طلب رقم [number]"


def test_titles_are_capped():
    t = clean_title("x" * 300)
    assert len(t) == 120 and t.endswith("…")
    assert clean_title(None) == ""


def test_url_path_keeps_two_segments_without_query():
    assert url_path("https://docs.google.com/spreadsheets/d/1AbC/edit?usp=sharing#gid=0") == "/spreadsheets/d"
    assert url_path("https://chatgpt.com/") is None
    assert url_path("https://example.com/orders/123456789") == "/orders/[number]"


# ── evidence builder ───────────────────────────────────────────────────


def test_items_merge_by_kind_source_and_title_and_keep_first_last():
    samples = [
        sample("Figma", "Logo for Nile Co - Figma", ts(9), 600),
        sample("Figma", "Logo  for Nile Co - Figma", ts(11), 300),
        sample("Slack", "general", ts(10), 20),  # under 30 s: dropped
    ]
    ev = build_evidence(samples, [], TZ)
    assert len(ev) == 1
    e = ev[0]
    assert e == {"id": 1, "kind": "app", "source": "Figma", "title": "Logo for Nile Co - Figma", "path": None,
                 "seconds": 900, "first": "09:00", "last": "11:05", "url": None}


def test_sites_come_from_visits_and_browser_windows_are_skipped():
    samples = [sample("Google Chrome", "Q4 budget - Google Sheets - Google Chrome", ts(9), 1200),
               sample("Adobe Illustrator", "logo.ai @ 100%", ts(10), 900)]
    visits = [visit("https://docs.google.com/spreadsheets/d/abc/edit", "Q4 budget - Google Sheets", ts(9), 1200)]
    ev = build_evidence(samples, visits, TZ)
    assert [(e["kind"], e["source"]) for e in ev] == [("site", "docs.google.com"), ("app", "Adobe Illustrator")]
    assert ev[0]["path"] == "/spreadsheets/d"
    assert ev[0]["title"] == "Q4 budget - Google Sheets"
    assert [e["id"] for e in ev] == [1, 2]


def test_browser_windows_are_used_when_the_day_has_no_visits():
    samples = [sample("Google Chrome", "(2) ChatGPT - Google Chrome", ts(14), 400)]
    ev = build_evidence(samples, [], TZ)
    assert ev[0]["kind"] == "app" and ev[0]["source"] == "Google Chrome" and ev[0]["title"] == "ChatGPT"


def test_items_are_sorted_capped_and_numbered():
    samples = [sample("App", f"doc {i}", ts(8) + i * 100, 31 + i) for i in range(EVIDENCE_MAX + 20)]
    ev = build_evidence(samples, [], TZ)
    assert len(ev) == EVIDENCE_MAX
    assert [e["id"] for e in ev] == list(range(1, EVIDENCE_MAX + 1))
    secs = [e["seconds"] for e in ev]
    assert secs == sorted(secs, reverse=True)
    assert ev[0]["title"] == f"doc {EVIDENCE_MAX + 19}"


def test_same_title_on_two_sites_stays_two_items():
    visits = [visit("https://a.com/x", "Home", ts(9), 60), visit("https://b.com/x", "Home", ts(9), 60)]
    assert len(build_evidence([], visits, TZ)) == 2


def test_tracker_and_lock_screen_are_not_evidence():
    from zoneinfo import ZoneInfo
    from bibo_ai.facts import build_evidence
    samples = [
        {"app_name": "Bebo Productivity", "window_title": "Bebo Productivity", "ts": 1_800_000_000, "duration_s": 600},
        {"app_name": "LockApp", "window_title": "", "ts": 1_800_000_600, "duration_s": 600},
        {"app_name": "Figma", "window_title": "Poster", "ts": 1_800_001_200, "duration_s": 600},
    ]
    items = build_evidence(samples, [], ZoneInfo("Africa/Cairo"))
    assert [i["source"] for i in items] == ["Figma"]


def test_browser_profile_name_is_dropped():
    from bibo_ai.facts import clean_title
    assert clean_title("Chatwoot - Personal - Microsoft\u200b Edge") == "Chatwoot"
    assert clean_title("Odoo - Events - Work") == "Odoo - Events"
    assert clean_title("Personal finance - Google Chrome") == "Personal finance"
