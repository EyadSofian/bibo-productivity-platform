# 163 — Screenshots for an outside agent (Qodo's employee brief)

**Status:** Implemented

## Why
In Qodo, the owner asks «تفاصيل فلان» and gets BiBo's analysis of the person's
day, with a "what they worked on" chart. Each bar opens the activity's
details and links. The owner asked to see the screenshots behind each
activity there too.

## What
Two routes on the Go backend (`internal/handlers/agent_screenshots.go`):

- `GET /v1/agent/screenshots?user_id=&from=&to=&limit=`
  - Auth: `Authorization: Bearer <BiBo AI agent key>`, the same key as the
    BiBo AI MCP/REST API. Checked against `ai.mcp_keys` (SHA-256, not
    revoked).
  - Scope: only that key's business, one person, at most two days.
  - Returns each screenshot's id, time, trigger (`interval` | `page`), page
    URL/title and size, plus a **signed `image_url`**.
  - Never returns the storage path. Rate-limited like login.
- `GET /v1/agent/shots/:id?exp=&sig=`
  - The image. The signature is HMAC-SHA256 with `JWT_SECRET` over the id and
    the expiry, and links last 72 h.
  - No key is needed: the link is the permission, and it expires.

## Privacy line kept
The BiBo AI service and its model still cannot read screenshots: the
`bibo_ai` database role has no grant on them (`apps/ai/deploy/grants.sql`,
unchanged). Images leave only through this backend, on signed and expiring
links, and only for a key the owner issued.

## Tests
`internal/handlers/agent_screenshots_test.go`:
- a signature is bound to the screenshot, the expiry and the secret;
- expired, forged and unsigned links are refused;
- a non-id path is refused.
