@echo off
call "%~dp0Start-Windows.cmd" --check
if not errorlevel 1 pause
