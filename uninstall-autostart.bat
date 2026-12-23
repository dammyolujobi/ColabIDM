@echo off
setlocal
set "VBS=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\ColabIDM-AutoStart.vbs"

if exist "%VBS%" (
  del /f /q "%VBS%"
  echo Removed ColabIDM Windows auto-start: %VBS%
) else (
  echo ColabIDM Windows auto-start is not currently installed.
)
pause
endlocal
