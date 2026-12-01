@echo off
rem FYSC setup for Windows: double-click this file.
rem It installs Node.js if it's missing, then runs setup.js (modules, cloudflared, start).
title FYSC setup
cd /d "%~dp0"

where node >nul 2>nul
if %errorlevel%==0 goto havenode

echo Node.js is not installed. Installing Node.js LTS with winget...
where winget >nul 2>nul
if not %errorlevel%==0 goto nowinget
winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
set "PATH=%PATH%;%ProgramFiles%\nodejs"
where node >nul 2>nul
if %errorlevel%==0 goto havenode
echo.
echo Node.js was installed, but this window can't see it yet.
echo Close this window and double-click setup.bat again.
pause
exit /b 1

:nowinget
echo.
echo Couldn't install Node.js by itself on this PC.
echo Download the LTS version from https://nodejs.org , install it,
echo then double-click setup.bat again.
start "" https://nodejs.org
pause
exit /b 1

:havenode
node setup.js %*
echo.
pause
