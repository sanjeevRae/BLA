@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul || goto :neednode
where npm >nul 2>nul || goto :neednode
if not exist node_modules\.bin\expo.cmd (
  echo Preparing BLA. The first run downloads dependencies.
  call npm ci --no-fund --no-audit
  if errorlevel 1 goto :error
)
set "EXPO_OFFLINE="
echo Use the same Expo account on this PC and in Expo Go.
call node_modules\.bin\expo.cmd whoami
if errorlevel 1 (
  call node_modules\.bin\expo.cmd login
  if errorlevel 1 goto :error
  call node_modules\.bin\expo.cmd whoami
  if errorlevel 1 goto :error
)
echo On your iPhone, scan the QR with Camera, then open Expo Go.
echo Keep this window open while testing. Press Ctrl+C to stop.
call node_modules\.bin\expo.cmd start --go --lan --no-dev --minify --port 8094
if errorlevel 1 goto :error
exit /b 0
:neednode
echo Install Node.js 24 LTS from https://nodejs.org/ then try again.
:error
pause
exit /b 1
