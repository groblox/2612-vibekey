@echo off
rem VibeKey portable launcher.  Double-click to open the UI, or: VibeKey.cmd <command> (e.g. list, update --all).
setlocal
cd /d "%~dp0"
set "VIBEKEY_ROOT=%~dp0"
if "%VIBEKEY_ROOT:~-1%"=="\" set "VIBEKEY_ROOT=%VIBEKEY_ROOT:~0,-1%"

rem Prefer a bundled runtime (Runtime\node\node.exe) so the folder works on machines without Node.
if exist "%~dp0Runtime\node\node.exe" set "PATH=%~dp0Runtime\node;%PATH%"

where node >nul 2>nul
if errorlevel 1 (
  echo VibeKey needs Node.js 20 or newer. Install it from https://nodejs.org
  echo or unzip a portable Node build into "%~dp0Runtime\node\" so this folder stays self-contained.
  pause
  exit /b 1
)

if not exist "%~dp0dist\cli.js" (
  echo First run: building VibeKey...
  if not exist "%~dp0node_modules" call npm install --no-audit --no-fund || goto :fail
  call npm run build --silent || goto :fail
)

if "%~1"=="" (
  node "%~dp0dist\cli.js" ui
) else (
  node "%~dp0dist\cli.js" %*
)
exit /b %errorlevel%

:fail
echo Build failed. See the messages above.
pause
exit /b 1
