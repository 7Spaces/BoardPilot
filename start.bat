@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if %errorlevel% neq 0 (
  echo [BoardPilot] Error: Node.js 18+ is required. Download from https://nodejs.org/
  pause
  exit /b 1
)

if not exist node_modules (
  echo [BoardPilot] Installing dependencies...
  call npm install --omit=dev
)

echo [BoardPilot] Starting server on http://127.0.0.1:3456 ...
node server\index.js
pause
