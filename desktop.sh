#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "[BoardPilot] Error: Node.js 18+ is required."
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "[BoardPilot] Installing dependencies..."
  npm install --omit=dev
fi

echo "[BoardPilot] Launching Desktop App ..."
if [ -x "node_modules/.bin/electron" ]; then
  exec "node_modules/.bin/electron" .
elif command -v electron >/dev/null 2>&1; then
  exec electron .
else
  exec npm run desktop
fi
