@echo off
setlocal EnableExtensions
if not "%LIFE_WORLD_WSL_DISTRO%"=="" set "DISTRO_ARG=-d %LIFE_WORLD_WSL_DISTRO%"

where wsl.exe >nul 2>nul
if errorlevel 1 (
  echo [life-world] WSL not found. Install WSL2 and a Linux distro first.
  pause
  exit /b 1
)

echo [life-world] Starting life-world in WSL...
wsl.exe %DISTRO_ARG% -- bash -lc "test -f ~/.local/share/life-world/bin/start-wsl.sh || { echo '[life-world] Not installed. Run install.bat first.'; exit 3; }; bash ~/.local/share/life-world/bin/start-wsl.sh"
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" (
  echo.
  echo [life-world] Start failed, exit code %RC%.
  pause
  exit /b %RC%
)

echo [life-world] Started. Opening the board...
start "" "http://127.0.0.1:8099/"
exit /b 0
