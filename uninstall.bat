@echo off
rem Takes dev off your PATH.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" -Uninstall
if not defined DEV_NO_PAUSE pause
