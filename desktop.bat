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

echo [BoardPilot] Launching Desktop App ...
call npm run desktop
if %errorlevel% neq 0 (
  echo [BoardPilot] Desktop App exited with error %errorlevel%.
  pause
)
