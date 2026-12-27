@echo off
title Game coach
echo Starting Game coach. Keep this window open while playing.
powershell.exe -NoProfile -File "%~dp0scripts\start-coach.ps1" -Open
if errorlevel 1 pause
