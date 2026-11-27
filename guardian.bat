@echo off
set "SYS=%SystemRoot%\System32"
rem ---- single instance: refuse if a guardian already exists (checked BEFORE setting our own title).
rem ---- No lock files: a stale lock dir once blocked every restart for the rest of the day.
rem ---- Absolute tool paths: Git's GNU "find" on PATH once made this check misfire.
%SYS%\tasklist.exe /V /FI "IMAGENAME eq cmd.exe" /FO CSV /NH 2>nul | %SYS%\find.exe /I "FuturesAnalyzer Guardian" >nul
if not errorlevel 1 exit /b 0
title FuturesAnalyzer Guardian
cd /d "C:\Users\10166\.agents\skills\futures-analyzer"

:loop
rem Port 8300 already listening? -> recheck every 60s (a watchdog that needs 5 min to notice a crash is not one)
%SYS%\WindowsPowerShell\v1.0\powershell.exe -NoProfile -Command "if (Get-NetTCPConnection -LocalPort 8300 -State Listen -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }"
if %errorlevel%==0 (
  %SYS%\ping.exe -n 61 127.0.0.1 >nul
  goto loop
)

rem Rotate log if over 10MB
if exist server.log for %%F in (server.log) do if %%~zF GTR 10485760 move /y server.log server_old.log >nul

rem Start server with absolute python path; when it exits, restart in 5s
echo [%date% %time%] starting server >> server.log
"C:\Users\10166\.agents\skills\futures-analyzer\.venv\Scripts\python.exe" "C:\Users\10166\.agents\skills\futures-analyzer\app.py" >> server.log 2>&1
echo [%date% %time%] server exited, restarting in 5s >> server.log
%SYS%\ping.exe -n 6 127.0.0.1 >nul
goto loop
