@echo off
rem Starts PrivateVault and publishes it to your own devices over Tailscale (https://<pc>.<tailnet>.ts.net).
cd /d "%~dp0"
if exist release\PrivateVault.exe (
  release\PrivateVault.exe --remote
) else (
  if not exist node_modules (
    call npm install
    if errorlevel 1 pause & exit /b 1
  )
  call npm run build
  if errorlevel 1 pause & exit /b 1
  node launcher.cjs --remote
)
pause
