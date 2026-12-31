"""What Odoo knows about each linked employee's attendance and time off, for their own bubble.

Every section is read, and kept, on its own: when one fails its last good answer stays,
with the time it was read. Read-only, like everything that talks to Odoo.
"""

from __future__ import annotations

import logging
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from psycopg.types.json import Jsonb

from .config import Settings
from .db import Database
from .odoo import Odoo

log = logging.getLogger(__name__)

DAYS = 28
LEAVE_BACK, LEAVE_AHEAD = 60, 120
BALANCE_EVERY = timedelta(hours=1)
# A day's punches are in Odoo once this share of the people have one. Below it, a missing
# punch says something about the import, not about the person.
COVERAGE = 0.25
LEAVE_STATES = {"confirm": "waiting", "validate1": "waiting", "validate": "approved", "refuse": "refused"}


def _utc(value: object) -> datetime | None:
    """Odoo sends naive UTC strings, or False."""
    if not isinstance(value, str) or not value:
        return None
    return datetime.strptime(value[:19], "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)


def _rel(value: object) -> int | None:
    return value[0] if isinstance(value, (list, tuple)) and value else None


def _name(value: object) -> str:
    return str(value[1]) if isinstance(value, (list, tuple)) and len(value) > 1 else ""


def leave_from_odoo(row: dict) -> dict:
    return {
        "id": row["id"],
        "type": _name(row.get("holiday_status_id")),
        "from": row.get("request_date_from") or None,
        "to": row.get("request_date_to") or None,
        "days": round(float(row.get("number_of_days") or 0), 2),
        "state": LEAVE_STATES.get(str(row.get("state")), "waiting"),
    }


def covered_days(punches: list[dict], people: int, tz: ZoneInfo) -> set[date]:
    """The days whose punches really reached Odoo."""
    who: dict[date, set[int | None]] = defaultdict(set)
    for p in punches:
        if start := _utc(p.get("check_in")):
            who[start.astimezone(tz).date()].add(_rel(p.get("employee_id")))
    return {day for day, ids in who.items() if len(ids) >= people * COVERAGE}


def attendance_days(
    punches: list[dict], leaves: list[dict], workdays: set[int] | None, holidays: list[tuple[date, date, str]], today: date, tz: ZoneInfo, covered: set[date], days: int = DAYS
) -> list[dict]:
    """One row a day, newest first. `none` (a working day with no punch and no leave) is only
    said when the person's working days are known and that day's punches reached Odoo; it is
    `unknown` otherwise."""
    by_day: dict[date, list[tuple[datetime, datetime | None]]] = defaultdict(list)
    for p in punches:
        start = _utc(p.get("check_in"))
        if start:
            by_day[start.astimezone(tz).date()].append((start, _utc(p.get("check_out"))))
    out = []
    for back in range(days):
        day = today - timedelta(days=back)
        rows = sorted(by_day.get(day, []), key=lambda r: r[0])
        iso = day.isoformat()
        leave = next((l for l in leaves if l["state"] == "approved" and l["from"] and l["to"] and l["from"] <= iso <= l["to"]), None)
        holiday = next((name for a, b, name in holidays if a <= day <= b), None)
        if rows:
            state = "present"
        elif leave:
            state = "leave"
        elif holiday is not None:
            state = "holiday"
        elif workdays is None:
            state = "unknown"
        elif day.weekday() not in workdays:
            state = "off"
        else:
            state = "waiting" if day == today else "none" if day in covered else "unknown"
        still_in = bool(rows) and rows[-1][1] is None
        ends = [r[1] for r in rows if r[1]]
        out.append({
            "date": iso,
            "state": state,
            "first_in": rows[0][0].isoformat() if rows else None,
            "last_out": max(ends).isoformat() if ends and not still_in else None,
            # Closed punches only: an open one has no length yet.
            "minutes": int(sum((b - a).total_seconds() for a, b in rows if b) // 60),
            "open": still_in,
            "note": (leave["type"] if state == "leave" and leave else holiday if state == "holiday" else "") or "",
        })
    return out


def balances_from_odoo(rows: object) -> list[dict]:
    """hr.leave.type.get_allocation_data_request: [name, numbers, requires_allocation, id]."""
    out = []
    for row in rows if isinstance(rows, list) else []:
        if not isinstance(row, (list, tuple)) or len(row) < 3 or not isinstance(row[1], dict):
            continue
        numbers = row[1]
        total = float(numbers.get("max_leaves") or 0)
        if row[2] not in ("yes", True) or total <= 0:
            continue
        left = numbers.get("virtual_remaining_leaves", numbers.get("remaining_leaves"))
        if left is None:
            continue
        out.append({
            "type": str(row[0]), "left": round(float(left), 2), "total": round(total, 2),
            "unit": "hours" if numbers.get("request_unit") == "hour" else "days",
        })
    return out


class HR:
    def __init__(self, settings: Settings, db: Database, odoo: Odoo) -> None:
        self.s, self.db, self.odoo = settings, db, odoo
        self._balances_at: datetime | None = None

    async def _all(self, model: str, domain: list, fields: list[str], order: str = "id") -> list[dict]:
        rows = await self.odoo.call(model, "search_read", [domain], {"fields": fields, "order": order})
        return rows  # type: ignore[return-value]

    async def _calendars(self, ids: list[int]) -> tuple[dict[int, set[int]], dict[int, int]]:
        people = await self._all("hr.employee", [["id", "in", ids]], ["resource_calendar_id"])
        calendar = {p["id"]: c for p in people if (c := _rel(p.get("resource_calendar_id")))}
        lines = await self._all("resource.calendar.attendance", [["calendar_id", "in", sorted(set(calendar.values()))]], ["calendar_id", "dayofweek"])
        days: dict[int, set[int]] = defaultdict(set)
        for line in lines:
            if (c := _rel(line.get("calendar_id"))) is not None:
                days[c].add(int(line["dayofweek"]))  # 0 is Monday, as in Python
        return dict(days), calendar

    async def _companies(self, ids: list[int]) -> dict[int, int]:
        people = await self._all("hr.employee", [["id", "in", ids]], ["company_id"])
        return {p["id"]: c for p in people if (c := _rel(p.get("company_id")))}

    async def _holidays(self, since: date) -> list[tuple[int | None, date, date, str]]:
        rows = await self._all(
            "resource.calendar.leaves", [["resource_id", "=", False], ["date_to", ">=", f"{since} 00:00:00"]], ["name", "calendar_id", "date_from", "date_to"]
        )
        out = []
        for r in rows:
            a, b = _utc(r.get("date_from")), _utc(r.get("date_to"))
            if a and b:
                out.append((_rel(r.get("calendar_id")), a.astimezone(self.s.timezone).date(), b.astimezone(self.s.timezone).date(), str(r.get("name") or "")))
        return out

    async def _try(self, what: str, coro):
        try:
            return await coro
        except Exception as exc:
            log.warning("hr sync: %s failed: %s", what, exc)
            return None

    async def sync(self) -> dict:
        biz = self.s.odoo_business_id
        ids = sorted({r["odoo_id"] for r in await self.db.fetch("SELECT odoo_id FROM ai.employee_links WHERE business_id=%s", biz)})
        if not ids:
            return {}
        now = datetime.now(timezone.utc)
        today = now.astimezone(self.s.timezone).date()
        since = today - timedelta(days=DAYS)
        punches = await self._try("attendance", self._all(
            "hr.attendance", [["employee_id", "in", ids], ["check_in", ">=", f"{since} 00:00:00"]], ["employee_id", "check_in", "check_out"], "check_in"))
        leave_rows = await self._try("time off", self._all(
            "hr.leave",
            [["employee_id", "in", ids], ["state", "in", list(LEAVE_STATES)],
             ["request_date_to", ">=", str(today - timedelta(days=LEAVE_BACK))], ["request_date_from", "<=", str(today + timedelta(days=LEAVE_AHEAD))]],
            ["employee_id", "holiday_status_id", "request_date_from", "request_date_to", "number_of_days", "state"], "request_date_from desc"))
        calendars = await self._try("working days", self._calendars(ids))
        holidays = await self._try("public holidays", self._holidays(since)) if calendars else None

        by_person: dict[int, list[dict]] = defaultdict(list)
        for p in punches or []:
            by_person[_rel(p["employee_id"]) or 0].append(p)
        leaves: dict[int, list[dict]] = defaultdict(list)
        for row in leave_rows or []:
            leaves[_rel(row["employee_id"]) or 0].append(leave_from_odoo(row))

        with_balances = self._balances_at is None or now - self._balances_at >= BALANCE_EVERY
        # Odoo lists the leave types of the companies named in the call.
        companies = (await self._try("companies", self._companies(ids)) or {}) if with_balances else {}
        covered = covered_days(punches or [], len(ids), self.s.timezone)
        counts = {"people": len(ids), "covered_days": len(covered), "punches": len(punches or []), "leaves": len(leave_rows or []), "balances": 0}
        for odoo_id in ids:
            data: dict = {}
            # Without the leaves or the holidays, a day off would read as a missing punch.
            if punches is not None:
                calendar = calendars[1].get(odoo_id) if calendars else None
                known = calendars and calendar and leave_rows is not None and holidays is not None
                data["attendance"] = {
                    "at": now.isoformat(),
                    # Nothing of theirs and no covered day: the bubble says the data did not arrive.
                    "days": [] if not covered and not by_person[odoo_id] else attendance_days(
                        by_person[odoo_id], leaves[odoo_id], calendars[0].get(calendar) if known else None,  # type: ignore[index]
                        [(a, b, name) for c, a, b, name in holidays or [] if c in (None, calendar)], today, self.s.timezone, covered,
                    ),
                }
            if leave_rows is not None:
                data["leaves"] = {"at": now.isoformat(), "items": leaves[odoo_id][:20]}
            if with_balances and odoo_id in companies:
                rows = await self._try("balance", self.odoo.call("hr.leave.type", "get_allocation_data_request", [[]],
                    {"context": {"employee_id": odoo_id, "allowed_company_ids": [companies[odoo_id]]}}))
                if rows is None:
                    with_balances = False  # one refusal is an answer for everyone
                else:
                    items = balances_from_odoo(rows)
                    counts["balances"] += bool(items)
                    data["balances"] = {"at": now.isoformat(), "items": items}
            if data:
                await self.db.execute(
                    "INSERT INTO ai.employee_hr (business_id, odoo_id, data) VALUES (%s,%s,%s) "
                    "ON CONFLICT (business_id, odoo_id) DO UPDATE SET data = ai.employee_hr.data || EXCLUDED.data, synced_at = now()",
                    biz, odoo_id, Jsonb(data),
                )
        # A refusal is asked again in an hour too, not every round.
        if self._balances_at is None or now - self._balances_at >= BALANCE_EVERY:
            self._balances_at = now
        return counts
