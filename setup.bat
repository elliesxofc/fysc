@echo off
rem FYSC setup for Windows: double-click this file.
rem It gets everything FYSC needs by itself, into the "runtime" folder next to it (no admin rights, nothing
rem installed on your PC): Node.js (if you don't have it), the node modules, and cloudflared. Then it can start FYSC.
title FYSC setup
cd /d "%~dp0"

call :findnode
if defined HAVENODE goto havenode

echo Node.js was not found (or it is too old). Downloading it by itself into the "runtime" folder...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0get-node.ps1"
call :findnode
if defined HAVENODE goto havenode
echo.
echo Couldn't get Node.js automatically. Check your internet connection and double-click setup.bat again.
echo (Or install the LTS version by hand from https://nodejs.org and run this again.)
pause
exit /b 1

:havenode
node setup.js %*
echo.
pause
exit /b 0

:findnode
set "HAVENODE="
if exist "%~dp0runtime\node\node.exe" set "PATH=%~dp0runtime\node;%PATH%"
where node >nul 2>nul
if errorlevel 1 exit /b 0
node -e "process.exit(Number(process.versions.node.split('.')[0])>=18?0:1)" >nul 2>nul
if not errorlevel 1 set "HAVENODE=1"
exit /b 0
