@echo off
chcp 65001 >nul
title miaoTypora dev
cd /d "%~dp0"

echo [miaoTypora] Starting dev environment...
echo.

where pnpm >nul 2>nul
if errorlevel 1 (
    echo [ERROR] pnpm not found. Please install pnpm first.
    pause
    exit /b 1
)

if not exist "node_modules" (
    echo [1/2] Installing dependencies...
    call pnpm install
    if errorlevel 1 (
        echo [ERROR] Failed to install dependencies.
        pause
        exit /b 1
    )
)

echo [2/2] Launching Tauri dev...
echo.
call pnpm tauri dev

if errorlevel 1 (
    echo.
    echo [ERROR] Dev server exited with an error. See messages above.
    pause
    exit /b 1
)
