@echo off
setlocal EnableExtensions

where wsl.exe >nul 2>nul
if errorlevel 1 (
  echo [life-world] WSL not found.
  echo Install WSL2 first. In an admin PowerShell run: wsl --install -d Ubuntu
  pause
  exit /b 1
)

wsl.exe -- true >nul 2>nul
if errorlevel 1 (
  echo [life-world] WSL is installed, but no Linux distro is available.
  echo Install one first. In an admin PowerShell run: wsl --install -d Ubuntu
  pause
  exit /b 2
)

set "HERE=%~dp0"
rem %~dp0 always ends with a backslash; strip it before passing to wslpath
set "HERE=%HERE:~0,-1%"
set "WSLDIR="
for /f "usebackq delims=" %%i in (`wsl.exe wslpath -a -u "%HERE%"`) do set "WSLDIR=%%i"
if not defined WSLDIR (
  echo [life-world] Cannot convert this folder to a WSL path.
  echo Clone the repo on a Windows drive, for example C:\life-world, then run install.bat there.
  pause
  exit /b 3
)

echo [life-world] Repo: %WSLDIR%
echo [life-world] Installing dependencies and life-world in WSL...
echo [life-world] A sudo password prompt may appear.
wsl.exe -- bash -lc "cd '%WSLDIR%' && bash pi/install-windows.sh"
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" (
  echo.
  echo [life-world] Install failed, exit code %RC%.
  pause
  exit /b %RC%
)

echo.
echo [life-world] Done. Double-click start-life-world.bat to start.
pause
exit /b 0
