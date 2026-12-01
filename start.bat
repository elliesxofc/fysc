@echo off
rem Start FYSC on Windows (server + proxy + public tunnel for Nightbot): double-click this file.
rem If FYSC isn't set up yet (no Node.js or modules), it runs setup.bat first.
title FYSC
cd /d "%~dp0"

if exist "%~dp0runtime\node\node.exe" set "PATH=%~dp0runtime\node;%PATH%"
where node >nul 2>nul
if errorlevel 1 goto dosetup
if not exist "%~dp0node_modules\express" goto dosetup

npm run live
echo.
pause
exit /b 0

:dosetup
echo FYSC isn't set up yet - running setup first.
call "%~dp0setup.bat"
exit /b 0
