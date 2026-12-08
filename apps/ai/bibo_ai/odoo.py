"""Read-only Odoo 17 JSON-RPC client.

Lessons from Qodo's Odoo integration (docs/ODOO.md there): issue independent
queries in parallel, retry once on a timeout only, never bulk-read non-stored
fields, and serve the last good answer when Odoo is slow. Nothing here writes.
"""

from __future__ import annotations

import itertools

import httpx

from .config import Settings

EMPLOYEE_FIELDS = ["name", "work_email", "private_email", "department_id", "job_id", "job_title", "parent_id", "active"]
DEPARTMENT_FIELDS = ["name", "complete_name", "parent_id", "manager_id", "active"]


class OdooError(RuntimeError):
    pass


class Odoo:
    def __init__(self, settings: Settings) -> None:
        self.s = settings
        self.uid = settings.odoo_uid
        self._ids = itertools.count(1)
        self.http = httpx.AsyncClient(timeout=httpx.Timeout(45.0, connect=10.0))

    async def _rpc(self, service: str, method: str, args: list) -> object:
        body = {"jsonrpc": "2.0", "method": "call", "params": {"service": service, "method": method, "args": args}, "id": next(self._ids)}
        for attempt in (1, 2):
            try:
                r = await self.http.post(f"{self.s.odoo_url}/jsonrpc", json=body)
                break
            except httpx.TimeoutException:
                if attempt == 2:
                    raise OdooError("Odoo did not answer in time")
        r.raise_for_status()
        data = r.json()
        if "error" in data:
            message = (data["error"].get("data") or {}).get("message") or data["error"].get("message")
            raise OdooError(str(message)[:300])
        return data["result"]

    async def _uid(self) -> int:
        if self.uid is None:
            uid = await self._rpc("common", "authenticate", [self.s.odoo_db, self.s.odoo_login, self.s.odoo_api_key, {}])
            if not uid:
                raise OdooError("Odoo rejected the API key")
            self.uid = int(uid)
        return self.uid

    async def call(self, model: str, method: str, args: list, kwargs: dict | None = None) -> object:
        uid = await self._uid()
        return await self._rpc("object", "execute_kw", [self.s.odoo_db, uid, self.s.odoo_api_key, model, method, args, kwargs or {}])

    async def employees(self) -> list[dict]:
        rows = await self.call("hr.employee", "search_read", [[["active", "=", True]]], {"fields": EMPLOYEE_FIELDS})
        return [employee_from_odoo(row) for row in rows]  # type: ignore[union-attr]

    async def departments(self) -> list[dict]:
        """Every hr.department, archived ones included, so their `active` flag is the truth."""
        rows = await self.call("hr.department", "search_read", [[["active", "in", [True, False]]]], {"fields": DEPARTMENT_FIELDS})
        return [department_from_odoo(row) for row in rows]  # type: ignore[union-attr]

    async def aclose(self) -> None:
        await self.http.aclose()


def employee_from_odoo(row: dict) -> dict:
    """One hr.employee search_read row as stored in ai.odoo_employees."""
    path = _rel_name(row.get("department_id")).strip()
    return {
        "odoo_id": row["id"],
        "name": _text(row.get("name")),
        "work_email": _text(row.get("work_email")).lower(),
        "private_email": _text(row.get("private_email")).lower(),
        "job": (_text(row.get("job_title")) or _rel_name(row.get("job_id"))).strip(),
        "department_path": path,
        # Odoo shows the full chain "BOARD / CEO / … / UNIT"; the unit is the last part.
        "department": path.split(" / ")[-1].strip() if path else "",
        "department_odoo_id": _rel_id(row.get("department_id")),
        "manager": _rel_name(row.get("parent_id")).strip(),
    }


def department_from_odoo(row: dict) -> dict:
    """One hr.department search_read row as stored in ai.odoo_departments.

    Many2one fields arrive as [id, display_name] or False; text fields may be False.
    """
    name = _text(row.get("name"))
    return {
        "odoo_id": int(row["id"]),
        "name": name,
        "complete_name": _text(row.get("complete_name")) or name,
        "parent_odoo_id": _rel_id(row.get("parent_id")),
        "manager_odoo_id": _rel_id(row.get("manager_id")),
        "manager_name": _rel_name(row.get("manager_id")).strip(),
        # A row without the field came from a domain that only returns active records.
        "active": bool(row.get("active", True)),
    }


def _text(value: object) -> str:
    return value.strip() if isinstance(value, str) else ""


def _rel_id(value: object) -> int | None:
    if isinstance(value, (list, tuple)) and value and isinstance(value[0], int) and not isinstance(value[0], bool):
        return value[0]
    if isinstance(value, int) and not isinstance(value, bool) and value > 0:
        return value
    return None


def _rel_name(value: object) -> str:
    return str(value[1]) if isinstance(value, (list, tuple)) and len(value) > 1 and value[1] is not False else ""
