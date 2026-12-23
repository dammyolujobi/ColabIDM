@echo off
setlocal EnableDelayedExpansion
title ColabIDM - One-Click Windows Setup

echo ============================================================
echo   ColabIDM - Windows Setup
echo ============================================================
echo.

set "NEED_NODE=0"
where node >nul 2>nul
if errorlevel 1 (
    set "NEED_NODE=1"
) else (
    for /f "tokens=1 delims=v." %%a in ('node -v') do set "NODE_MAJOR=%%a"
    if !NODE_MAJOR! LSS 24 (
        echo Detected Node.js v!NODE_MAJOR!, but ColabIDM requires Node.js v24+ for built-in zstd unpacking.
        set "NEED_NODE=1"
    ) else (
        for /f %%v in ('node -v') do echo [OK] Node.js %%v detected.
    )
)

if "!NEED_NODE!"=="1" (
    echo Installing Node.js 24+ via winget...
    where winget >nul 2>nul
    if errorlevel 1 (
        echo winget was not found on this PC. Opening https://nodejs.org/ ...
        start "" "https://nodejs.org/"
        echo Install Node.js 24+ and then double-click setup-windows.bat again.
        pause
        exit /b 1
    )
    winget install --id OpenJS.NodeJS -e --accept-package-agreements --accept-source-agreements
    if errorlevel 1 (
        echo Automatic Node.js install did not complete. Please install Node.js 24+ from https://nodejs.org/
        start "" "https://nodejs.org/"
        pause
        exit /b 1
    )
    set "PATH=%ProgramFiles%\nodejs;%PATH%"
    where node >nul 2>nul
    if errorlevel 1 (
        echo Node.js was installed! Please close this window and double-click setup-windows.bat once more to refresh PATH.
        pause
        exit /b 0
    )
)

echo.
echo [1/3] Launching ColabIDM desktop app (http://127.0.0.1:8765)...
call "%~dp0start-colab-idm.bat"

echo [2/3] Opening the Chrome/Edge extension folder...
start "" explorer.exe "%~dp0extension"

echo [3/3] Opening the Google Colab worker notebook in your browser...
start "" "https://colab.research.google.com/github/dammyolujobi/ColabIDM/blob/main/colab/colab_worker.ipynb"

echo.
echo ============================================================
echo   Almost done! Just 2 quick browser clicks:
echo   1. In Chrome/Edge, open chrome://extensions (or edge://extensions),
echo      enable Developer Mode, click "Load unpacked", and pick:
echo      %~dp0extension
echo   2. In the Google Colab tab that just opened, click:
echo      Runtime -^> Run all (Ctrl+F9), then paste the Connection Code
echo      into ColabIDM!
echo ============================================================
echo.
pause
