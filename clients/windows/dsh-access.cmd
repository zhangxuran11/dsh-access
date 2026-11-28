@echo off
setlocal
rem dsh-access PC 客户端启动器（MVP）：用 Edge WebView2 应用窗口打开 hub。
rem 用法：dsh-access.cmd [--hub http://127.0.0.1:8787] [--window 1440x900]

where node >nul 2>nul
if errorlevel 1 (
  echo [dsh-access] 需要 Node.js 22+ 在 PATH 中。
  exit /b 1
)

node "%~dp0launcher.mjs" %*
exit /b %errorlevel%
