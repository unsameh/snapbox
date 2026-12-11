@echo off
setlocal
rem Double-click to remove SnapBox Helper (and the yt-dlp, FFmpeg and Deno it downloaded).
rem Your saved videos stay where they are.
cd /d "%~dp0"
title Remove SnapBox Helper
set "PY="
where py >nul 2>nul && set "PY=py -3"
if not defined PY set "PY=python"
%PY% "helper\snapbox_helper.py" --uninstall
echo.
pause
