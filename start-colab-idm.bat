@echo off
setlocal
cd /d "%~dp0"

set "APP_URL=http://127.0.0.1:8765"

curl.exe -fsS "%APP_URL%/api/status" >nul 2>&1
if errorlevel 1 (
  echo Starting ColabIDM local server...
  start "ColabIDM Server" /min node local-app\src\index.js
  for /l %%i in (1,1,20) do (
    curl.exe -fsS "%APP_URL%/api/status" >nul 2>&1
    if not errorlevel 1 goto :launch_ui
    ping -n 2 127.0.0.1 >nul
  )
)

:launch_ui
powershell -NoProfile -Command "$p = Get-Process msedge,chrome -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -like '*ColabIDM*' } | Select-Object -First 1; if ($p) { (New-Object -ComObject WScript.Shell).AppActivate($p.Id) | Out-Null; exit 0 } else { exit 1 }" >nul 2>&1
if not errorlevel 1 exit /b 0

set "EDGE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not exist "%EDGE%" set "EDGE=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
set "CHROME=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME%" set "CHROME=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"

if exist "%EDGE%" (
  start "" "%EDGE%" --app=http://127.0.0.1:8765 --window-size=1120,740
  exit /b 0
)

if exist "%CHROME%" (
  start "" "%CHROME%" --app=http://127.0.0.1:8765 --window-size=1120,740
  exit /b 0
)

start "" "http://127.0.0.1:8765"
endlocal
