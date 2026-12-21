@echo off
setlocal
set "BP_PORT=%PORT%"
if "%BP_PORT%"=="" set "BP_PORT=3456"

set "FOUND=0"
for /f "tokens=5" %%a in ('netstat -ano ^| findstr /R /C:":%BP_PORT% .*LISTENING"') do (
  if not "%%a"=="0" (
    echo [BoardPilot] Stopping process PID %%a on port %BP_PORT% ...
    taskkill /PID %%a /F >nul 2>nul
    set "FOUND=1"
  )
)

if "%FOUND%"=="0" (
  echo [BoardPilot] No running server found on port %BP_PORT%.
) else (
  echo [BoardPilot] Stopped.
)

if /I not "%~1"=="--no-pause" pause
