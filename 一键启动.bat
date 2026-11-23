@echo off
rem ============================================
rem Flash Event Booking - One-click launcher
rem Starts the backend server (which also serves
rem the admin H5) and opens it in the browser.
rem Double-click this file to start everything.
rem ============================================
title Flash Event Booking Launcher

cd /d "%~dp0server"

rem Install dependencies on first run (mysql2 driver)
if not exist node_modules call npm install

rem Start backend in its own window (keep it open to see logs)
start "FlashEvent Booking Server" cmd /k "node server.js"

rem Give the server a moment to boot, then open the admin H5
timeout /t 2 /nobreak >nul
start "" "http://127.0.0.1:3000/"
echo.
echo Backend started in a separate window.
echo Admin H5 opened at http://127.0.0.1:3000/
echo Mini program: open WeChat DevTools with this project folder.
echo Close the server window to stop the backend.
echo.
pause
