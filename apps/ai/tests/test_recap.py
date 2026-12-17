from datetime import date
from types import SimpleNamespace
from unittest.mock import AsyncMock
from zoneinfo import ZoneInfo

from bibo_ai import recap
from bibo_ai.mcp_server import build


async def test_recap_tool_is_listed_and_evidence_keeps_tenant_and_raw_idle(monkeypatch):
    mock_facts = AsyncMock(return_value={
        "device_context": {
            "displays": [{"device_id": "device-a", "ts": 3, "duration_s": 3, "display_index": 1,
                          "app_name": "Editor", "window_title": "Draft"}],
            "background": [{"device_id": "device-b", "ts": 4, "duration_s": 3,
                            "process": "Codex", "kind": "ai_agent"}],
        },
        "active_s": 5, "apps": [{"name": "Editor", "seconds": 5}], "domains": [],
        "evidence": [{"id": 1, "kind": "site", "source": "example.test", "path": "/work",
                      "url": "https://example.test/work?secret=private"}],
    })
    monkeypatch.setattr(recap, "day_facts", mock_facts)
    states = [
        {"device_id": "device-a", "state": "idle", "start": 1, "end": 9},
        {"device_id": "device-b", "state": "idle", "start": 4, "end": 12},
        {"device_id": "device-a", "state": "suspended", "start": 9, "end": 30},
    ]
    db = SimpleNamespace(fetch=AsyncMock(side_effect=[states, []]))
    directory = SimpleNamespace(find=AsyncMock(return_value=[{"user_id": "person", "name": "Amina"}]))
    service = SimpleNamespace(db=db, directory=directory, today=lambda: date(2026, 12, 17),
                              s=SimpleNamespace(timezone=ZoneInfo("Africa/Cairo")))

    tools = await build(service).list_tools()
    assert "bibo_employee_recap_evidence" in {tool.name for tool in tools}
    result = await recap.employee_recap_evidence(service, "tenant", "Amina", "2026-12-16")
    directory.find.assert_awaited_once_with("tenant", "Amina")
    assert all("tenant" in call.args and "person" in call.args for call in db.fetch.await_args_list)
    assert result["no_input_seconds"] == 11
    assert len(result["idle_periods"]) == 2
    assert result["idle_periods"][0]["classification_reason"] == "no_input_threshold"
    assert result["idle_periods"][0]["reason_input_stopped"] is None
    assert result["idle_periods"][0]["evidence"] == {"device_id": "device-a", "at": 1}
    assert result["idle_periods"][0]["screens"][0]["screen"] == 2
    assert result["idle_periods"][0]["background_work_seconds"] == 0
    assert result["idle_periods"][1]["background_work_seconds"] == 3
    assert result["activity_evidence"][0]["path"] == "/work"
    assert "url" not in result["activity_evidence"][0]
