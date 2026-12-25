@echo off
setlocal
cd /d "%~dp0"
set "ELECTRON_RUN_AS_NODE="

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

REM Clean stale/broken electron shims left behind when node_modules\electron is missing
if not exist "node_modules\electron\cli.js" (
  if exist "node_modules\.bin\electron*" (
    echo [BoardPilot] Removing stale local electron shim...
    del /q "node_modules\.bin\electron*" >nul 2>nul
  )
)

REM Repair incomplete local electron install (cli.js present but binary path.txt missing)
if exist "node_modules\electron\cli.js" (
  if not exist "node_modules\electron\path.txt" (
    if exist "node_modules\electron\install.js" (
      echo [BoardPilot] Finishing Electron binary download...
      node "node_modules\electron\install.js"
    )
  )
)

if exist "node_modules\electron\cli.js" (
  if exist "node_modules\electron\path.txt" (
    echo [BoardPilot] Launching Desktop App ...
    node "node_modules\electron\cli.js" .
    goto :after_launch
  )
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
  echo [BoardPilot] If Electron failed to download, run once in PowerShell/CMD:
  echo   set ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ ^&^& npm install --no-save electron@35
  pause
)
