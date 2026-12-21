#!/usr/bin/env bash
set -euo pipefail

BP_PORT="${PORT:-3456}"
PIDS=""

if command -v lsof >/dev/null 2>&1; then
  PIDS="$(lsof -ti "tcp:${BP_PORT}" -sTCP:LISTEN 2>/dev/null || true)"
elif command -v ss >/dev/null 2>&1; then
  PIDS="$(ss -lptn "sport = :${BP_PORT}" 2>/dev/null | sed -n 's/.*pid=\([0-9]\+\).*/\1/p' | sort -u || true)"
fi

if [ -z "$PIDS" ]; then
  PIDS="$(pgrep -f "node server/index.js" || true)"
fi

if [ -z "$PIDS" ]; then
  echo "[BoardPilot] No running server found on port ${BP_PORT}."
  exit 0
fi

for pid in $PIDS; do
  echo "[BoardPilot] Stopping process PID ${pid} on port ${BP_PORT} ..."
  kill "$pid" 2>/dev/null || true
done

sleep 1
for pid in $PIDS; do
  if kill -0 "$pid" 2>/dev/null; then
    kill -9 "$pid" 2>/dev/null || true
  fi
done
echo "[BoardPilot] Stopped."
