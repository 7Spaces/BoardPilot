@echo off
setlocal
cd /d "%~dp0"

call "%~dp0stop.bat" --no-pause
timeout /t 1 /nobreak >nul
call "%~dp0start.bat"
