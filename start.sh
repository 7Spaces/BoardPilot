#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "[BoardPilot] Error: Node.js (>= 18) is required. Download from https://nodejs.org/"
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "[BoardPilot] Installing dependencies..."
  npm install --omit=dev
fi

echo "[BoardPilot] Starting server on http://127.0.0.1:${PORT:-3456} ..."
exec node server/index.js
