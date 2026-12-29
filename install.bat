@echo off
rem Puts dev on your PATH. uninstall.bat reverses it.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
if not defined DEV_NO_PAUSE pause
