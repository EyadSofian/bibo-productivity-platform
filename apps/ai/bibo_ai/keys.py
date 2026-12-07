"""Manage MCP keys.

    python -m bibo_ai.keys create <business_id> <name>   # prints the key once
    python -m bibo_ai.keys list
    python -m bibo_ai.keys revoke <key_id>
"""

from __future__ import annotations

import asyncio
import secrets
import sys

from . import config
from .db import Database
from .mcp_server import token_hash


async def main(argv: list[str]) -> int:
    db = Database(config.load().database_url)
    await db.open()
    try:
        if argv[:1] == ["create"] and len(argv) == 3:
            token = "bibo_" + secrets.token_urlsafe(32)
            row = await db.fetchrow(
                "INSERT INTO ai.mcp_keys (business_id, name, token_sha256) VALUES (%s,%s,%s) RETURNING id::text",
                argv[1], argv[2], token_hash(token),
            )
            print(f"key id: {row['id']}\ntoken (shown once): {token}")
        elif argv[:1] == ["list"]:
            for r in await db.fetch("SELECT id::text, business_id::text, name, created_at, last_used_at, revoked_at FROM ai.mcp_keys ORDER BY created_at"):
                print(r)
        elif argv[:1] == ["revoke"] and len(argv) == 2:
            await db.execute("UPDATE ai.mcp_keys SET revoked_at=now() WHERE id=%s", argv[1])
            print("revoked")
        else:
            print(__doc__)
            return 2
        return 0
    finally:
        await db.close()


if __name__ == "__main__":
    sys.exit(asyncio.run(main(sys.argv[1:])))
