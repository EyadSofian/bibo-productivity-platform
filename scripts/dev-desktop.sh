#!/usr/bin/env bash
# Run the desktop app (Tauri dev). Points it at the web-admin dev server so BOTH
# its API calls (Vite proxies /v1 → backend :8090) AND the "Sign up on the web →"
# link (→ /admin/signup) resolve in one knob. Override CTRACKING_BACKEND_URL to
# hit the backend (:8090) directly instead.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT/apps/desktop"

# macOS bundles the live-view publisher next to the app. Build it once so Tauri
# finds it; later runs reuse the staged binary.
if [[ "$(uname)" == "Darwin" ]]; then
  triple="$(rustc -vV | sed -n 's/^host: //p')"
  if [[ ! -x "src-tauri/binaries/media-publisher-$triple" ]]; then
    "$ROOT/scripts/stage-macos-media.sh" host
  fi
fi

export CTRACKING_BACKEND_URL="${CTRACKING_BACKEND_URL:-http://localhost:5174}"
echo "→ desktop (tauri dev) → backend at $CTRACKING_BACKEND_URL"
echo "   first build compiles Rust — give it a minute."
pnpm tauri dev
