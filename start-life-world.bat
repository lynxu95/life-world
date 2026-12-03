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
echo [life-world] 正在 WSL 里启动 life-world...
wsl.exe %DISTRO_ARG% -- bash -lc "test -f ~/.local/share/life-world/bin/start-wsl.sh || { echo '[life-world] 还没安装：先在 WSL 里跑一次 install.sh'; exit 3; }; bash ~/.local/share/life-world/bin/start-wsl.sh"
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" (
  echo.
  echo [life-world] 启动失败（退出码 %RC%）。
  pause
  exit /b %RC%
)
echo [life-world] 已启动，正在打开看板...
start "" "http://127.0.0.1:8099/"
exit /b 0
