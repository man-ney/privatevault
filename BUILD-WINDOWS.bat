@echo off
cd /d "%~dp0"
call npm install
if errorlevel 1 pause & exit /b 1
call npm run build:win
if errorlevel 1 pause & exit /b 1
echo.
echo Build complete: release\PrivateVault.exe
pause
