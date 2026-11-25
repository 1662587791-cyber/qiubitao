@echo off
rem ============================================
rem Flash Event Booking - One-click deployment
rem Auto-elevates to administrator, then runs deploy-server.ps1
rem Safe: backups first, no DROP/TRUNCATE, no 3306 exposure
rem ============================================
net session >nul 2>&1
if %errorlevel% neq 0 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deploy-server.ps1"
echo.
pause
