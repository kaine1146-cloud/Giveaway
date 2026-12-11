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
echo.
echo Open http://localhost:3000/panel.html in your browser.
node server.js
pause
