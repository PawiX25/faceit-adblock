@echo off
setlocal
rem FACEIT AdBlock - install ad blocking into the FACEIT client
call :runtime || (pause & exit /b 1)
%RUN% "%~dp0adblock.js" install || (pause & exit /b 1)
%RUN% "%~dp0adblock.js" status
rem Only the tool runs as Node; FACEIT itself must start normally.
set "ELECTRON_RUN_AS_NODE="
tasklist /FI "IMAGENAME eq cs2.exe" /NH 2>nul | find /I "cs2.exe" >nul && (
  echo CS2 is running, so FACEIT was not restarted. Restart FACEIT after your match.
  pause
  exit /b 0
)
tasklist /FI "IMAGENAME eq FACEIT.exe" /NH 2>nul | find /I "FACEIT.exe" >nul && (
  echo Restarting FACEIT...
  taskkill /IM FACEIT.exe /F >nul 2>&1
  ping -n 4 127.0.0.1 >nul
)
if exist "%LOCALAPPDATA%\FACEIT\FACEIT.exe" start "" "%LOCALAPPDATA%\FACEIT\FACEIT.exe"
pause
exit /b 0

:runtime
rem Prefer system Node; otherwise run FACEIT's own Electron as Node.
where node >nul 2>&1 && (set "RUN=node" & exit /b 0)
for /d %%D in ("%LOCALAPPDATA%\FACEIT\app-*") do if exist "%%D\FACEIT.exe" set "RUN="%%D\FACEIT.exe""
if not defined RUN (
  echo FACEIT client not found in %LOCALAPPDATA%\FACEIT
  exit /b 1
)
set "ELECTRON_RUN_AS_NODE=1"
exit /b 0
