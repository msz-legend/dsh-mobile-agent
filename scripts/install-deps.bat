@echo off
setlocal
REM Installs the two runtime npm dependencies for dsh-mobile-bridge.
REM Usage: scripts\install-deps.bat
set "DIR=%~dp0.."
where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found. Install Node.js >= 22 from https://nodejs.org/
  exit /b 1
)
node "%DIR%\scripts\install-deps.mjs" %*
exit /b %errorlevel%
