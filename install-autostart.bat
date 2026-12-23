@echo off
setlocal
set "ROOT=%~dp0"
set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "VBS=%STARTUP%\ColabIDM-AutoStart.vbs"

> "%VBS%" (
  echo Set WshShell = CreateObject^("WScript.Shell"^)
  echo WshShell.CurrentDirectory = "%ROOT%"
  echo WshShell.Run "node local-app\src\index.js", 0, False
)

echo.
echo Installed silent Windows auto-start at:
echo   %VBS%
echo.
echo ColabIDM will now start silently in the background every time you log in to Windows.
echo To remove it later, run uninstall-autostart.bat.
echo.
pause
endlocal
