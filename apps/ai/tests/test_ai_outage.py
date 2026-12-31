"""An AI provider outage must not take the reports down (ticket 180)."""

import asyncio
import json
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import httpx2 as httpx
import openai
import pytest
from starlette.testclient import TestClient

from bibo_ai import graph as graph_mod
from bibo_ai import llm as llm_mod
from bibo_ai import shared
from bibo_ai.graph import DayAnalysis
from bibo_ai.llm import LLM, outage_code
from bibo_ai.service import Service, has_text, today_needs_rebuild
from bibo_ai.shared import AIUnavailable

from conftest import PERSON, realistic_facts

SETTINGS = SimpleNamespace(
    openai_api_key="test", classify_model="m", analyse_model="m", analyse_effort="low", target_active_hours=6,
    timezone=ZoneInfo("Africa/Cairo"), language="ar", today_refresh_minutes=120,
)


def error(cls, status, message, code=None):
    response = httpx.Response(status, request=httpx.Request("POST", "https://api.openai.com/v1/chat/completions"))
    return cls(message, response=response, body={"message": message, "code": code})


NO_CREDITS = error(openai.RateLimitError, 429, "You have no credits remaining. Add credits to continue")


class FakeRunnable:
    def __init__(self, exc):
        self.exc, self.calls = exc, 0

    async def ainvoke(self, _messages):
        self.calls += 1
        raise self.exc


def fake_model(exc):
    runnable = FakeRunnable(exc)
    return SimpleNamespace(with_structured_output=lambda *a, **k: runnable, model_name="m"), runnable


def test_outage_codes():
    assert outage_code(NO_CREDITS) == "no_credits"
    assert outage_code(error(openai.RateLimitError, 429, "Slow down", "rate_limit_exceeded")) == "unavailable"
    assert outage_code(error(openai.InternalServerError, 500, "oops")) == "unavailable"
    assert outage_code(error(openai.BadRequestError, 400, "bad schema")) is None
    assert outage_code(ValueError("x")) is None


def test_a_failed_provider_is_not_asked_again_until_the_pause_ends(monkeypatch):
    llm = LLM(SETTINGS)
    model, runnable = fake_model(NO_CREDITS)
    for _ in range(3):
        with pytest.raises(AIUnavailable) as e:
            asyncio.run(llm._structured(model, None, [], "t"))
        assert e.value.code == "no_credits" and e.value.status == 503
    assert runnable.calls == 1 and not llm.available
    later = llm_mod.time.monotonic() + llm_mod.OUTAGE_PAUSE_S + 1
    monkeypatch.setattr(llm_mod.time, "monotonic", lambda: later)
    assert llm.available


def test_a_bad_request_does_not_pause_the_provider():
    llm = LLM(SETTINGS)
    model, _ = fake_model(error(openai.BadRequestError, 400, "bad schema"))
    with pytest.raises(openai.BadRequestError):
        asyncio.run(llm._structured(model, None, [], "t"))
    assert llm.available


class ReportDB:
    def __init__(self):
        self.saved = []

    async def fetch(self, _sql, *_args):
        return []

    async def execute(self, sql, *args):
        assert "ai.daily_reports" in sql
        self.saved.append(json.loads(args[5]))


class DownLLM:
    async def classify(self, *_a):
        raise AIUnavailable("no_credits")

    analyse_day = classify


@pytest.mark.parametrize("with_text", [True, False])
def test_the_report_is_built_from_the_numbers_when_the_model_is_down(monkeypatch, with_text):
    facts = realistic_facts() | {"day": "2026-12-08", "data_received_at": "x", "on_s": 9 * 3600, "input": {}}

    async def load(self, st):
        return {"person": dict(PERSON), "facts": facts, "history": []}

    monkeypatch.setattr(DayAnalysis, "load", load)
    monkeypatch.setattr(graph_mod, "screens_report", lambda _f: None)
    db = ReportDB()
    report = asyncio.run(DayAnalysis(SETTINGS, db, None, DownLLM()).run("b1", "u1", date(2026, 12, 8), "ar", True, with_text))
    assert report["ai_error"] == "no_credits" and report["analysis"] is None
    assert report["metrics"]["active_hours"] == 5
    assert db.saved[0]["ai_error"] == "no_credits"
    assert not has_text(report) and today_needs_rebuild(report, "x")


@pytest.mark.parametrize("available,rebuilt", [(False, False), (True, True)])
def test_a_partial_report_is_rebuilt_only_once_the_model_answers(available, rebuilt):
    s = Service.__new__(Service)
    row = {"report": {"ai_error": "no_credits"}, "final": True, "built_at": datetime.now(timezone.utc) - timedelta(minutes=1)}

    async def fetchrow(*_a):
        return row

    async def run(*_a):
        return {"rebuilt": True}

    s.s, s._locks = SETTINGS, {}
    s.db, s.llm, s.analysis = SimpleNamespace(fetchrow=fetchrow), SimpleNamespace(available=available), SimpleNamespace(run=run)
    out = asyncio.run(s.report("b1", "u1", date(2026, 12, 8), with_text=False))
    assert bool(out.get("rebuilt")) is rebuilt


def test_team_day_answers_with_a_warning():
    from test_rest import client

    service, http = client()
    plain = http.get("/team/day").json()
    assert "warning" not in plain
    original = service.report

    async def report(business_id, user_id, *a, **k):
        r = await original(business_id, user_id, *a, **k)
        return r | {"ai_error": "no_credits"} if user_id == "u1" else r

    service.report = report
    body = http.get("/team/day").json()
    assert len(body["employees"]) == 2 and body["warning"] == shared.PARTIAL_WARNING.format(n=1)


def test_a_profile_during_an_outage_says_why():
    from test_rest import client

    service, http = client()

    async def profile(*_a, **_k):
        raise AIUnavailable("no_credits")

    service.profile = profile
    r = http.get("/employees/u1/profile")
    assert r.status_code == 503 and "out of credits" in r.json()["error"]
    assert isinstance(http, TestClient)
