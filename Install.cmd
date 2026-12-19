@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul
for %%N in (node.exe) do set "NODE_BIN=%%~$PATH:N"
if not defined NODE_BIN (
  echo [AGY Memory] Node.js 22.13+ is required. Download from https://nodejs.org/
  pause
  exit /b 1
)
"%NODE_BIN%" "%~dp0install.mjs" --ask-upgrade
set "RESULT=%errorlevel%"
pause
exit /b %RESULT%
