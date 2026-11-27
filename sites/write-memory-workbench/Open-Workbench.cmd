@echo off
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is required to open the local workbench.
  pause
  exit /b 1
)
node "%~dp0preview.mjs" --open
if errorlevel 1 pause
