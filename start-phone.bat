@echo off
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Get the LTS version from https://nodejs.org then run this again.
  pause
  exit /b 1
)
if not exist node_modules (
  echo Installing the TikTok chat package, one moment...
  call npm install
)
set HOST=0.0.0.0
echo.
echo Phone mode: open the "Control panel on your phone" address below on your phone.
echo Your phone must be on the same Wi-Fi as this computer.
node server.js
pause
