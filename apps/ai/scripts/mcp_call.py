"""Call the MCP server the way Qodo's gateway does: one JSON-RPC POST, bearer key.

    BIBO_MCP_URL=https://…/mcp BIBO_MCP_TOKEN=… python scripts/mcp_call.py tools/list
    … python scripts/mcp_call.py employee_day '{"employee":"…","user_message":"…"}'
"""

import json
import os
import sys
import time

import httpx

url, token = os.environ["BIBO_MCP_URL"], os.environ.get("BIBO_MCP_TOKEN", "")
method = sys.argv[1]
if method == "tools/list":
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}
else:
    body = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": method, "arguments": json.loads(sys.argv[2] if len(sys.argv) > 2 else "{}")}}
headers = {"content-type": "application/json", "accept": "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18"}
if token:
    headers["authorization"] = f"Bearer {token}"
t = time.monotonic()
r = httpx.post(url, json=body, headers=headers, timeout=180)
print(f"HTTP {r.status_code} in {time.monotonic() - t:.1f}s", file=sys.stderr)
try:
    data = r.json()
except ValueError:
    print(r.text[:2000])
    sys.exit(1)
result = data.get("result") or data
if isinstance(result, dict) and result.get("structuredContent") is not None:
    print(json.dumps(result["structuredContent"], ensure_ascii=False, indent=1))
elif isinstance(result, dict) and "content" in result:
    print("isError" if result.get("isError") else "", (result["content"][0].get("text") if result["content"] else ""))
else:
    print(json.dumps(result, ensure_ascii=False, indent=1)[:4000])
