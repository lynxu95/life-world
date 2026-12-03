@echo off
setlocal EnableExtensions
chcp 65001 >nul

where wsl.exe >nul 2>nul
if errorlevel 1 (
  echo [life-world] 没检测到 WSL。
  echo 请先安装 WSL2 和一个 Linux 发行版（例如在管理员 PowerShell 里执行：wsl --install -d Ubuntu），装好后再双击本文件。
  pause
  exit /b 1
)

wsl.exe -- true >nul 2>nul
if errorlevel 1 (
  echo [life-world] WSL 在，但没有可用的发行版。
  echo 请先在管理员 PowerShell 里执行：wsl --install -d Ubuntu，装好后再双击本文件。
  pause
  exit /b 2
)

set "WSLDIR="
for /f "usebackq delims=" %%i in (`wsl.exe wslpath -a -u "%~dp0"`) do set "WSLDIR=%%i"
if not defined WSLDIR (
  echo [life-world] 无法把当前目录转换成 WSL 路径。
  echo 建议把仓库 clone 到 Windows 盘（例如 C:\life-world），不要在 WSL 内部双击。
  pause
  exit /b 3
)

echo [life-world] 仓库：%WSLDIR%
echo [life-world] 开始在 WSL 里安装依赖和插件（可能会提示输入 sudo 密码）...
wsl.exe -- bash -lc "cd '%WSLDIR%' && bash pi/install-windows.sh"
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" (
  echo.
  echo [life-world] 安装失败（退出码 %RC%）。
  pause
  exit /b %RC%
)

echo.
echo [life-world] 安装完成。以后双击 start-life-world.bat 启动。
pause
exit /b 0
