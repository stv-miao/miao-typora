@echo off
chcp 65001 >nul
title miaoTypora build
cd /d "%~dp0"

echo [miaoTypora] Building installable and portable packages...
echo.

where pnpm >nul 2>nul
if errorlevel 1 (
    echo [ERROR] pnpm not found. Please install pnpm first.
    pause
    exit /b 1
)

if not exist "node_modules" (
    echo [1/3] Installing dependencies...
    call pnpm install
    if errorlevel 1 (
        echo [ERROR] Failed to install dependencies.
        pause
        exit /b 1
    )
)

echo [1/3] Building NSIS installer ^(installable version^)...
echo.
call pnpm tauri build --bundles nsis
if errorlevel 1 (
    echo.
    echo [ERROR] Installer build failed. See messages above.
    pause
    exit /b 1
)

set "OUT=%~dp0release-build"
set "SRC_EXE=%~dp0src-tauri\target\release\miaoTypora.exe"
set "SETUP_EXE=%~dp0src-tauri\target\release\bundle\nsis\miaoTypora_1.0.0_x64-setup.exe"

if not exist "%SRC_EXE%" (
    echo [ERROR] Release exe not found: %SRC_EXE%
    pause
    exit /b 1
)
if not exist "%SETUP_EXE%" (
    echo [ERROR] Installer not found: %SETUP_EXE%
    pause
    exit /b 1
)

echo.
echo [2/3] Collecting artifacts into dist-build...
if not exist "%OUT%" mkdir "%OUT%"
copy /Y "%SETUP_EXE%" "%OUT%\" >nul

echo [3/3] Packing portable version ^(no install^)...
set "PORTABLE_DIR=%OUT%\miaoTypora-portable"
if exist "%PORTABLE_DIR%" rmdir /S /Q "%PORTABLE_DIR%"
mkdir "%PORTABLE_DIR%"
copy /Y "%SRC_EXE%" "%PORTABLE_DIR%\" >nul

where powershell >nul 2>nul
if errorlevel 1 (
    echo [ERROR] PowerShell not found, cannot create zip.
    echo        Portable exe is available at: %PORTABLE_DIR%\miaoTypora.exe
    pause
    exit /b 1
)
powershell -NoProfile -Command "Compress-Archive -Path '%PORTABLE_DIR%\miaoTypora.exe' -DestinationPath '%OUT%\miaoTypora_1.0.0_x64-portable.zip' -Force"
if errorlevel 1 (
    echo [ERROR] Failed to create portable zip.
    pause
    exit /b 1
)
rmdir /S /Q "%PORTABLE_DIR%"

echo.
echo ============================================================
echo [DONE] Packages ready:
echo.
echo   Installer : %OUT%\miaoTypora_1.0.0_x64-setup.exe
echo   Portable  : %OUT%\miaoTypora_1.0.0_x64-portable.zip
echo.
echo   Portable usage: unzip the file and run miaoTypora.exe directly.
echo ============================================================
echo.
pause
