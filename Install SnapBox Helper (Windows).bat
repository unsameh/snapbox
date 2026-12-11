@echo off
setlocal
rem Double-click this file once (Windows). It sets up SnapBox Helper so SnapBox can
rem start it by itself, and fetches yt-dlp, FFmpeg and Deno if you don't have them.
rem Remove it again with "Uninstall SnapBox Helper (Windows).bat".
cd /d "%~dp0"
title SnapBox Helper setup

if not exist "helper\snapbox_helper.py" (
  echo The "helper" folder is missing. Unzip the whole SnapBox folder first: right-click the ZIP, Extract All.
  pause
  exit /b 1
)

set "PY="
where py >nul 2>nul && py -3 -c "import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)" >nul 2>nul && set "PY=py -3"
if not defined PY python -c "import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)" >nul 2>nul && set "PY=python"

if not defined PY (
  echo SnapBox Helper needs Python 3, and it isn't installed.
  echo.
  where winget >nul 2>nul
  if not errorlevel 1 (
    choice /m "Install Python 3 now"
    if not errorlevel 2 (
      winget install -e --id Python.Python.3.13 --scope user --accept-package-agreements --accept-source-agreements
      echo.
      echo Python is installed. Close this window, then double-click this file again.
      pause
      exit /b 0
    )
  )
  echo Install Python 3 from https://www.python.org/downloads/ - tick "Add python.exe to PATH" -
  echo then double-click this file again.
  pause
  exit /b 1
)

%PY% "helper\snapbox_helper.py" --install
echo.
pause
