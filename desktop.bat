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

if exist "node_modules\.bin\electron.cmd" (
  echo [BoardPilot] Launching Desktop App ...
  call "node_modules\.bin\electron.cmd" .
  goto :after_launch
)

where electron >nul 2>nul
if %errorlevel% equ 0 (
  echo [BoardPilot] Launching Desktop App ...
  call electron .
  goto :after_launch
)

echo [BoardPilot] Electron not cached locally. Downloading electron@35 via npx...
echo [BoardPilot] Tip: On slow networks, run once:
echo   set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ ^&^& npm install --no-save electron@35
call npm run desktop

:after_launch
if %errorlevel% neq 0 (
  echo [BoardPilot] Desktop App exited with error %errorlevel%.
  pause
)
