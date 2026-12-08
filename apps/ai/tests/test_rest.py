from datetime import date
from types import SimpleNamespace

from starlette.testclient import TestClient

from bibo_ai.mcp_server import token_hash
from bibo_ai.rest import rest_app

TOKEN = "bibo_test"
KEY = {"id": "k1", "business_id": "b1", "name": "test"}
PEOPLE = [
    {"user_id": "u1", "name": "Abdelrahman Ibrahim", "name_ar": "عبد الرحمن إبراهيم", "job": "Designer", "department": "Design", "department_path": "Design", "manager": "", "email": "a@x.com"},
    {"user_id": "u2", "name": "Ahmed One", "name_ar": "", "job": "Sales", "department": "Sales", "department_path": "Sales", "manager": "", "email": "b@x.com"},
    {"user_id": "u3", "name": "Ahmed Two", "name_ar": "", "job": "Sales", "department": "Sales", "department_path": "Sales", "manager": "", "email": "c@x.com"},
]
METRICS = {k: None for k in ("score", "verdict", "active_hours", "idle_hours", "idle_pct", "focus_pct", "core_pct", "first_activity", "last_activity", "core_hours", "non_work_hours")}


class FakeDB:
    def __init__(self):
        self.audit = []

    async def fetchrow(self, sql, *args):
        return dict(KEY) if args and args[0] == token_hash(TOKEN) else None

    async def execute(self, sql, *args):
        self.audit.append(args)


class FakeDirectory:
    async def find(self, business_id, query, limit=5):
        assert business_id == "b1"
        if query in ("u1", "u2", "u3"):
            return [p for p in PEOPLE if p["user_id"] == query]
        hits = [dict(p, match=0.9) for p in PEOPLE if query.lower() in (p["name"] + " " + p["name_ar"]).lower()]
        return hits[:limit]

    async def person(self, business_id, user_id):
        return next((p for p in PEOPLE if p["user_id"] == user_id), None)


class FakeService:
    def __init__(self):
        self.db, self.directory = FakeDB(), FakeDirectory()
        self.s = SimpleNamespace(language="ar")
        self.calls = []

    def today(self):
        return date(2026, 12, 8)

    async def now(self, business_id, user_id):
        return {"online": True}

    async def report(self, business_id, user_id, day, language=None, refresh=False, with_text=True):
        self.calls.append(("report", user_id, day, language, refresh, with_text))
        return {"day": day.isoformat(), "employee": {"user_id": user_id}, "metrics": dict(METRICS, score=70 if user_id == "u1" else 50)}

    async def profile(self, business_id, user_id, language=None, refresh=False):
        self.calls.append(("profile", user_id, language, refresh))
        return {"employee": {"user_id": user_id}, "language": language}

    async def active_users(self, business_id, day):
        return ["u2", "u1"]


def client():
    service = FakeService()
    return service, TestClient(rest_app(service), headers={"Authorization": f"Bearer {TOKEN}"})


def test_no_key_or_wrong_key_is_401():
    service = FakeService()
    c = TestClient(rest_app(service))
    assert c.get("/employees?q=ahmed").status_code == 401
    assert c.get("/employees/u1/day", headers={"Authorization": "Bearer nope"}).status_code == 401
    assert service.db.audit == []


def test_find_and_audit():
    service, c = client()
    r = c.get("/employees", params={"q": "ahmed", "user_message": "who is ahmed"})
    assert r.status_code == 200
    assert [m["user_id"] for m in r.json()["matches"]] == ["u2", "u3"]
    key_id, biz, tool, arguments, message, ok, *_ = service.db.audit[-1]
    assert (key_id, biz, tool, message, ok) == ("k1", "b1", "rest:find_employee", "who is ahmed", True)
    assert "user_message" not in arguments


def test_find_needs_a_query():
    _, c = client()
    r = c.get("/employees")
    assert r.status_code == 400 and "error" in r.json()


def test_day_resolves_an_arabic_name_and_passes_options():
    service, c = client()
    r = c.get("/employees/عبد الرحمن/day", params={"date": "2026-12-07", "language": "en", "refresh": "1"})
    assert r.status_code == 200
    assert r.json()["employee"]["user_id"] == "u1"
    assert service.calls[-1] == ("report", "u1", date(2026, 12, 7), "en", True, True)


def test_ambiguous_and_unknown_names():
    service, c = client()
    r = c.get("/employees/Ahmed/now")
    assert r.status_code == 409 and "several" in r.json()["error"]
    assert c.get("/employees/Nobody/profile").status_code == 404
    assert service.db.audit[-1][5] is False


def test_bad_or_future_date_is_400():
    _, c = client()
    assert c.get("/employees/u1/day", params={"date": "08-12-2026"}).status_code == 400
    assert c.get("/employees/u1/day", params={"date": "2026-12-09"}).status_code == 400


def test_profile_defaults_to_the_service_language():
    service, c = client()
    r = c.get("/employees/u1/profile", params={"language": "fr"})
    assert r.json() == {"employee": {"user_id": "u1"}, "language": "ar"}
    assert service.calls[-1] == ("profile", "u1", "ar", False)


def test_team_day_is_sorted_and_filtered():
    service, c = client()
    r = c.get("/team/day")
    assert [e["user_id"] for e in r.json()["employees"]] == ["u1", "u2"]
    r = c.get("/team/day", params={"department": "sales"})
    assert [e["user_id"] for e in r.json()["employees"]] == ["u2"]
    assert all(call[-1] is False for call in service.calls if call[0] == "report")


def test_now():
    _, c = client()
    r = c.get("/employees/u1/now")
    assert r.json()["now"] == {"online": True}
