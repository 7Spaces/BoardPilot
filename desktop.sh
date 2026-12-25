#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
unset ELECTRON_RUN_AS_NODE

if ! command -v node >/dev/null 2>&1; then
  echo "[BoardPilot] Error: Node.js 18+ is required."
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "[BoardPilot] Installing dependencies..."
  npm install --omit=dev
fi

# Clean stale local electron shim if node_modules/electron/cli.js is missing
if [ ! -f "node_modules/electron/cli.js" ] && [ -e "node_modules/.bin/electron" ]; then
  echo "[BoardPilot] Removing stale local electron shim..."
  rm -f node_modules/.bin/electron*
fi

# Finish incomplete local electron binary download if needed
if [ -f "node_modules/electron/cli.js" ] && [ ! -f "node_modules/electron/path.txt" ] && [ -f "node_modules/electron/install.js" ]; then
  echo "[BoardPilot] Finishing Electron binary download..."
  node "node_modules/electron/install.js"
fi

echo "[BoardPilot] Launching Desktop App ..."
if [ -f "node_modules/electron/cli.js" ] && [ -f "node_modules/electron/path.txt" ]; then
  exec node "node_modules/electron/cli.js" .
elif command -v electron >/dev/null 2>&1; then
  exec electron .
else
  exec npm run desktop
fi
