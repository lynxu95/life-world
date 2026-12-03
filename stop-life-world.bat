@echo off
setlocal EnableExtensions
chcp 65001 >nul
if not "%LIFE_WORLD_WSL_DISTRO%"=="" set "DISTRO_ARG=-d %LIFE_WORLD_WSL_DISTRO%"
where wsl.exe >nul 2>nul
if errorlevel 1 (
  echo [life-world] 找不到 wsl.exe：请先装好 WSL2 和一个 Linux 发行版。
  pause
  exit /b 1
)
echo [life-world] 正在停止 life-world...
wsl.exe %DISTRO_ARG% -- bash -lc "test -f ~/.local/share/life-world/bin/start-wsl.sh || { echo '[life-world] 还没安装'; exit 3; }; bash ~/.local/share/life-world/bin/start-wsl.sh --stop"
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" (
  echo.
  echo [life-world] 停止失败（退出码 %RC%）。
  pause
  exit /b %RC%
)
echo [life-world] 已停止。
exit /b 0
