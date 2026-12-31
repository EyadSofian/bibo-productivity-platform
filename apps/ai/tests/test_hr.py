from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from bibo_ai.config import load
from bibo_ai.hr import HR, attendance_days, balances_from_odoo, covered_days, leave_from_odoo

TZ = ZoneInfo("Africa/Cairo")
TODAY = date(2026, 12, 31)  # a Thursday
WORK = {6, 0, 1, 2, 3}  # Sunday to Thursday


ALL = {date(2026, 12, d) for d in range(1, 32)}


def days(punches=(), leaves=(), work=WORK, holidays=(), n=8, covered=ALL):
    return {d["date"][-2:]: d for d in attendance_days(list(punches), list(leaves), work, list(holidays), TODAY, TZ, covered, n)}


def test_each_day_says_why_there_is_no_punch():
    leave = leave_from_odoo({"id": 1, "holiday_status_id": [3, "Annual"], "request_date_from": "2026-12-28", "request_date_to": "2026-12-28", "number_of_days": 1.0, "state": "validate"})
    asked = leave | {"from": "2026-12-27", "to": "2026-12-27", "state": "waiting"}
    got = days([{"check_in": "2026-12-30 07:02:00", "check_out": "2026-12-30 15:00:00"}], [leave, asked], holidays=[(date(2026, 12, 29), date(2026, 12, 29), "Feast")])
    assert {k: v["state"] for k, v in got.items()} == {
        "31": "waiting", "30": "present", "29": "holiday", "28": "leave", "27": "none", "26": "off", "25": "off", "24": "none"}
    assert got["28"]["note"] == "Annual" and got["30"]["minutes"] == 478


def test_an_open_punch_has_no_end_and_adds_no_time():
    d = days([{"check_in": "2026-12-31 07:00:00", "check_out": "2026-12-31 10:00:00"}, {"check_in": "2026-12-31 11:00:00", "check_out": False}])["31"]
    assert (d["open"], d["last_out"], d["minutes"]) == (True, None, 180)


def test_a_punch_belongs_to_the_local_day():
    assert days([{"check_in": "2026-12-29 22:30:00", "check_out": False}])["30"]["state"] == "present"


def test_no_absence_is_claimed_without_the_working_days():
    assert {d["state"] for d in days(work=None).values()} == {"unknown"}


def test_no_absence_is_claimed_for_a_day_whose_punches_did_not_reach_odoo():
    punches = [{"employee_id": [i, "x"], "check_in": "2026-12-30 07:00:00"} for i in range(5)] + [
        {"employee_id": [1, "x"], "check_in": "2026-12-29 07:00:00"}
    ]
    covered = covered_days(punches, 20, TZ)
    assert covered == {date(2026, 12, 30)}
    got = days(covered=covered)
    assert (got["30"]["state"], got["29"]["state"]) == ("none", "unknown")


def test_balances_keep_only_what_was_allocated():
    rows = [["Annual", {"max_leaves": 21, "virtual_remaining_leaves": 12.5, "remaining_leaves": 13, "request_unit": "day"}, "yes", 1], ["Unpaid", {"max_leaves": 0}, "no", 2], "odd"]
    assert balances_from_odoo(rows) == [{"type": "Annual", "left": 12.5, "total": 21.0, "unit": "days"}]
    assert balances_from_odoo(False) == []


class FakeDb:
    def __init__(self):
        self.saved = {}

    async def fetch(self, *_):
        return [{"odoo_id": 7}, {"odoo_id": 8}]

    async def execute(self, _sql, _biz, odoo_id, data):
        self.saved[odoo_id] = data.obj


class FakeOdoo:
    def __init__(self, broken=()):
        self.broken = broken
        self.punch = (datetime.now(timezone.utc) - timedelta(days=3)).strftime("%Y-%m-%d 09:00:00")

    async def call(self, model, method, args, kwargs=None):
        if model == "hr.leave.type":
            context = kwargs["context"]
            assert (args, context["allowed_company_ids"]) == ([[]], [{7: 3, 8: 4}[context["employee_id"]]])
        if model in self.broken:
            raise RuntimeError("access denied")
        return {
            "hr.attendance": [{"employee_id": [7, "A"], "check_in": self.punch, "check_out": False}],
            "hr.employee": [{"id": 7, "resource_calendar_id": [1, "Std"], "company_id": [3, "Co"]}, {"id": 8, "resource_calendar_id": False, "company_id": [4, "Other"]}],
            "resource.calendar.attendance": [{"calendar_id": [1, "Std"], "dayofweek": str(d)} for d in range(7)],
            "hr.leave.type": [["Annual", {"max_leaves": 21, "virtual_remaining_leaves": kwargs["context"]["employee_id"]}, "yes", 1]] if model == "hr.leave.type" else [],
        }.get(model, [])


async def test_each_person_gets_only_their_own():
    db = FakeDb()
    await HR(load(), db, FakeOdoo()).sync()
    assert [db.saved[i]["balances"]["items"][0]["left"] for i in (7, 8)] == [7, 8]
    assert {d["state"] for d in db.saved[8]["attendance"]["days"]} == {"unknown"}
    assert "present" in {d["state"] for d in db.saved[7]["attendance"]["days"]}


async def test_a_refused_section_is_left_out_and_claims_no_absence():
    db = FakeDb()
    await HR(load(), db, FakeOdoo({"hr.leave", "hr.leave.type"})).sync()
    assert set(db.saved[7]) == {"attendance"}
    assert "none" not in {d["state"] for d in db.saved[7]["attendance"]["days"]}


async def test_people_get_no_days_when_no_punch_reached_odoo():
    db, odoo = FakeDb(), FakeOdoo()
    odoo.punch = False
    await HR(load(), db, odoo).sync()
    assert db.saved[8]["attendance"]["days"] == []
