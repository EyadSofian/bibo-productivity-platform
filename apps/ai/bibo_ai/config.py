"""Settings, read once from the environment. Secrets never have defaults."""

from __future__ import annotations

import os
from dataclasses import dataclass
from zoneinfo import ZoneInfo


def _env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


@dataclass(frozen=True)
class Settings:
    database_url: str
    openai_api_key: str
    classify_model: str
    narrate_model: str
    timezone: ZoneInfo
    language: str
    odoo_url: str
    odoo_db: str
    odoo_login: str
    odoo_uid: int | None
    odoo_api_key: str
    odoo_business_id: str
    target_active_hours: float
    scheduler_enabled: bool
    today_refresh_minutes: int

    @property
    def odoo_enabled(self) -> bool:
        return bool(self.odoo_url and self.odoo_db and self.odoo_api_key and self.odoo_business_id)

    @property
    def llm_enabled(self) -> bool:
        return bool(self.openai_api_key)


def load() -> Settings:
    uid = _env("ODOO_UID")
    return Settings(
        database_url=_env("AI_DATABASE_URL") or _env("DATABASE_URL"),
        openai_api_key=_env("OPENAI_API_KEY"),
        # Classification is many small structured calls; narration is one per report.
        classify_model=_env("AI_CLASSIFY_MODEL", "gpt-5.4-mini"),
        narrate_model=_env("AI_NARRATE_MODEL", "gpt-5.5"),
        timezone=ZoneInfo(_env("AI_TIMEZONE", "Africa/Cairo")),
        language=_env("AI_LANGUAGE", "ar"),
        odoo_url=_env("ODOO_URL").rstrip("/"),
        odoo_db=_env("ODOO_DB"),
        odoo_login=_env("ODOO_LOGIN"),
        odoo_uid=int(uid) if uid.isdigit() else None,
        odoo_api_key=_env("ODOO_API_KEY"),
        # The BiBo business whose employees live in this Odoo.
        odoo_business_id=_env("ODOO_BUSINESS_ID"),
        target_active_hours=float(_env("AI_TARGET_ACTIVE_HOURS", "6") or 6),
        scheduler_enabled=_env("AI_SCHEDULER", "on") != "off",
        # How often today's reports are rebuilt (with text) during the working day.
        today_refresh_minutes=max(10, int(m) if (m := _env("AI_TODAY_REFRESH_MINUTES", "120")).isdigit() else 120),
    )
