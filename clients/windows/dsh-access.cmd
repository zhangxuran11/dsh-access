@echo off
setlocal
rem dsh-access PC client launcher (MVP): opens the hub in an Edge WebView2 app window.
rem Usage: dsh-access.cmd [--hub http://127.0.0.1:8787] [--hub-start] [--check] [--window 1440x900]
where node >nul 2>nul
if errorlevel 1 (
  echo [dsh-access] Node.js 22+ is required in PATH.
  exit /b 1
)
node "%~dp0launcher.mjs" %*
exit /b %errorlevel%
