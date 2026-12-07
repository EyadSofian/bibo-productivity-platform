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
        out = []
        for row in rows:  # type: ignore[union-attr]
            path = _rel_name(row.get("department_id"))
            out.append(
                {
                    "odoo_id": row["id"],
                    "name": (row.get("name") or "").strip(),
                    "work_email": (row.get("work_email") or "").strip().lower(),
                    "private_email": (row.get("private_email") or "").strip().lower(),
                    "job": (row.get("job_title") or _rel_name(row.get("job_id"))).strip(),
                    "department_path": path,
                    # Odoo shows the full chain "BOARD / CEO / … / UNIT"; the unit is the last part.
                    "department": path.split(" / ")[-1].strip() if path else "",
                    "manager": _rel_name(row.get("parent_id")).strip(),
                }
            )
        return out

    async def aclose(self) -> None:
        await self.http.aclose()


def _rel_name(value: object) -> str:
    return str(value[1]) if isinstance(value, list) and len(value) > 1 else ""
