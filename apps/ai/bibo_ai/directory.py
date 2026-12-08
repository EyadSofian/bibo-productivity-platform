"""Who is who: BiBo users joined to their Odoo employee record.

Odoo is the source of names, jobs, departments and managers. A BiBo user is
linked to an Odoo employee by work email, then by private email; a `manual`
link (set by an administrator) always wins.
"""

from __future__ import annotations

import logging

from .config import Settings
from .db import Database
from .llm import LLM
from .names import score
from .odoo import Odoo

log = logging.getLogger(__name__)

PEOPLE_SQL = """
SELECT u.id::text AS user_id, u.display_name, coalesce(u.email,'') AS email, coalesce(u.username,'') AS username,
       m.role, d.name AS bibo_department, j.name AS bibo_job,
       e.odoo_id, e.name AS odoo_name, e.name_ar, e.job, e.department, e.department_path, e.manager, l.method AS link_method,
       (SELECT max(last_seen_at) FROM devices dv WHERE dv.user_id=u.id AND dv.business_id=m.business_id AND dv.deleted_at IS NULL) AS last_seen
FROM memberships m
JOIN users u ON u.id = m.user_id
LEFT JOIN departments d ON d.id = m.department_id
LEFT JOIN job_roles j ON j.id = m.job_role_id
LEFT JOIN ai.employee_links l ON l.business_id = m.business_id AND l.user_id = u.id
LEFT JOIN ai.odoo_employees e ON e.business_id = m.business_id AND e.odoo_id = l.odoo_id
WHERE m.business_id = %s
"""


class Directory:
    def __init__(self, settings: Settings, db: Database, llm: LLM | None) -> None:
        self.s, self.db, self.llm = settings, db, llm
        self.odoo = Odoo(settings) if settings.odoo_enabled else None

    async def sync(self) -> dict:
        """Refresh the Odoo cache and the email links. Safe to run repeatedly."""
        if not self.odoo:
            return {"odoo": "not_configured"}
        biz = self.s.odoo_business_id
        employees = await self.odoo.employees()
        for e in employees:
            await self.db.execute(
                "INSERT INTO ai.odoo_employees (business_id, odoo_id, name, work_email, private_email, job, department, department_path, department_odoo_id, manager, active, synced_at) "
                "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,true,now()) ON CONFLICT (business_id, odoo_id) DO UPDATE SET "
                "name=EXCLUDED.name, work_email=EXCLUDED.work_email, private_email=EXCLUDED.private_email, job=EXCLUDED.job, "
                "department=EXCLUDED.department, department_path=EXCLUDED.department_path, department_odoo_id=EXCLUDED.department_odoo_id, "
                "manager=EXCLUDED.manager, active=true, synced_at=now(), "
                "name_ar=CASE WHEN ai.odoo_employees.name=EXCLUDED.name THEN ai.odoo_employees.name_ar ELSE '' END",
                biz, e["odoo_id"], e["name"], e["work_email"], e["private_email"], e["job"], e["department"], e["department_path"],
                e["department_odoo_id"], e["manager"],
            )
        ids = [e["odoo_id"] for e in employees]
        await self.db.execute("UPDATE ai.odoo_employees SET active=false WHERE business_id=%s AND NOT (odoo_id = ANY(%s))", biz, ids)
        departments = await self._departments(biz)
        linked = await self._link_by_email(biz)
        named = await self._arabic_names(biz)
        return {"odoo_employees": len(employees), "odoo_departments": departments, "linked": linked, "arabic_names_added": named}

    async def _departments(self, biz: str) -> int | str:
        """Cache hr.department. A failure here must not stop the employee sync."""
        assert self.odoo
        try:
            departments = await self.odoo.departments()
        except Exception as exc:
            log.warning("department sync failed: %s", exc)
            return "failed"
        for d in departments:
            await self.db.execute(
                "INSERT INTO ai.odoo_departments (business_id, odoo_id, name, complete_name, parent_odoo_id, manager_odoo_id, manager_name, active, synced_at) "
                "VALUES (%s,%s,%s,%s,%s,%s,%s,%s,now()) ON CONFLICT (business_id, odoo_id) DO UPDATE SET "
                "name=EXCLUDED.name, complete_name=EXCLUDED.complete_name, parent_odoo_id=EXCLUDED.parent_odoo_id, "
                "manager_odoo_id=EXCLUDED.manager_odoo_id, manager_name=EXCLUDED.manager_name, active=EXCLUDED.active, synced_at=now()",
                biz, d["odoo_id"], d["name"], d["complete_name"], d["parent_odoo_id"], d["manager_odoo_id"], d["manager_name"], d["active"],
            )
        ids = [d["odoo_id"] for d in departments]
        await self.db.execute("UPDATE ai.odoo_departments SET active=false WHERE business_id=%s AND NOT (odoo_id = ANY(%s))", biz, ids)
        return len(departments)

    async def _link_by_email(self, biz: str) -> int:
        for column, method in (("work_email", "work_email"), ("private_email", "private_email")):
            await self.db.execute(
                f"""INSERT INTO ai.employee_links (business_id, user_id, odoo_id, method)
                SELECT DISTINCT ON (u.id) m.business_id, u.id, e.odoo_id, %s
                FROM memberships m JOIN users u ON u.id=m.user_id
                JOIN ai.odoo_employees e ON e.business_id=m.business_id AND e.active AND e.{column}<>'' AND e.{column}=lower(u.email)
                WHERE m.business_id=%s
                ORDER BY u.id, e.odoo_id
                ON CONFLICT (business_id, user_id) DO UPDATE SET odoo_id=EXCLUDED.odoo_id, method=EXCLUDED.method, updated_at=now()
                WHERE ai.employee_links.method <> 'manual'
                  AND (ai.employee_links.method = EXCLUDED.method OR EXCLUDED.method = 'work_email')""",
                method,
                biz,
            )
        row = await self.db.fetchrow("SELECT count(*) AS n FROM ai.employee_links WHERE business_id=%s", biz)
        return int(row["n"]) if row else 0

    async def _arabic_names(self, biz: str) -> int:
        if not self.llm:
            return 0
        missing = await self.db.fetch(
            "SELECT odoo_id, name FROM ai.odoo_employees WHERE business_id=%s AND active AND name_ar='' ORDER BY odoo_id", biz
        )
        added = 0
        for i in range(0, len(missing), 60):
            batch = missing[i : i + 60]
            try:
                names = await self.llm.arabic_names([{"odoo_id": r["odoo_id"], "name": r["name"]} for r in batch])
            except Exception as exc:  # a naming failure must not stop the sync
                log.warning("arabic names failed: %s", exc)
                break
            for odoo_id, name_ar in names.items():
                await self.db.execute("UPDATE ai.odoo_employees SET name_ar=%s WHERE business_id=%s AND odoo_id=%s", name_ar, biz, odoo_id)
                added += 1
        return added

    async def people(self, business_id: str) -> list[dict]:
        return [_person(r) for r in await self.db.fetch(PEOPLE_SQL, business_id)]

    async def person(self, business_id: str, user_id: str) -> dict | None:
        rows = await self.db.fetch(PEOPLE_SQL + " AND u.id = %s", business_id, user_id)
        return _person(rows[0]) if rows else None

    async def find(self, business_id: str, query: str, limit: int = 5) -> list[dict]:
        """People matching a name, email, username or BiBo user id; best first."""
        q = query.strip()
        people = await self.people(business_id)
        exact = [p for p in people if q.lower() in (p["user_id"], p["email"], p["username"].lower()) and q]
        if exact:
            return exact[:1]
        ranked = []
        for p in people:
            s = score(q, p["name"], p["name_ar"], p["display_name"], p["email"].split("@")[0].replace(".", " "), p["username"])
            if s >= 0.5:
                ranked.append((s, p))
        ranked.sort(key=lambda sp: (-sp[0], sp[1]["name"]))
        return [dict(p, match=round(s, 2)) for s, p in ranked[:limit]]


def _person(r: dict) -> dict:
    return {
        "user_id": r["user_id"],
        "name": r["odoo_name"] or r["display_name"],
        "name_ar": r["name_ar"] or "",
        "display_name": r["display_name"],
        "email": r["email"],
        "username": r["username"],
        "role": r["role"],
        "job": r["job"] or r["bibo_job"] or "",
        "department": r["department"] or r["bibo_department"] or "",
        "department_path": r["department_path"] or "",
        "manager": r["manager"] or "",
        "odoo_id": r["odoo_id"],
        "odoo_linked_by": r["link_method"],
        "last_seen": r["last_seen"].isoformat() if r["last_seen"] else None,
    }
