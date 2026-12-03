#!/bin/bash
# Windows ↔ WSL 引导安装：装 git/tmux/pi，再跑 pi/install.sh --global
# 由仓库根目录的 install.bat 调用；也可以在 WSL 里手动执行。
set -u

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
log() { printf '[life-world] %s\n' "$*"; }
die() { printf '[life-world] %s\n' "$*" >&2; exit 1; }

SUDO=""
if [ "$(id -u)" -ne 0 ]; then
  command -v sudo >/dev/null 2>&1 || die "需要 sudo 来安装 git/tmux，但当前用户没有 sudo"
  SUDO="sudo"
fi

install_pkgs() {
  local pkgs=("$@") missing=()
  for p in "${pkgs[@]}"; do
    command -v "$p" >/dev/null 2>&1 || missing+=("$p")
  done
  [ ${#missing[@]} -eq 0 ] && return 0
  if command -v apt-get >/dev/null 2>&1; then
    log "安装 ${missing[*]}（可能提示输入 sudo 密码）"
    $SUDO apt-get update && $SUDO apt-get install -y "${missing[@]}" || die "apt 安装失败：${missing[*]}"
  elif command -v dnf >/dev/null 2>&1; then
    $SUDO dnf install -y "${missing[@]}" || die "dnf 安装失败：${missing[*]}"
  elif command -v pacman >/dev/null 2>&1; then
    $SUDO pacman -Sy --noconfirm "${missing[@]}" || die "pacman 安装失败：${missing[*]}"
  else
    die "不认识的包管理器，请手动安装：${missing[*]}"
  fi
}

install_pkgs git tmux curl

export PATH="$HOME/.local/bin:$HOME/.pi/agent/bin:/usr/local/bin:$PATH"
if ! command -v pi >/dev/null 2>&1; then
  log "安装 pi..."
  curl -fsSL https://pi.dev/install.sh | sh || die "pi 安装失败（检查网络后重试）"
  export PATH="$HOME/.local/bin:$HOME/.pi/agent/bin:/usr/local/bin:$PATH"
fi
command -v pi >/dev/null 2>&1 || die "pi 装好了但不在 PATH；重新打开 WSL 后再试"
log "pi: $(pi --version 2>/dev/null || echo '?')"

node_ok() {
  [ -n "${1:-}" ] && [ -x "$1" ] || return 1
  "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' >/dev/null 2>&1
}
NODE=""
for c in "$(command -v node 2>/dev/null || true)" "$HOME/.pi/agent/bin/node" "$HOME/.local/bin/node" /usr/local/bin/node /usr/bin/node; do
  if node_ok "$c"; then NODE="$c"; break; fi
done
if [ -n "$NODE" ]; then
  log "node: $("$NODE" -v)"
else
  log "⚠ 没找到 Node 22.13+（pi 安装器通常会自带；找不到的话看板/索引可能用不了）"
fi

cd "$SRC" || die "找不到仓库目录：$SRC"
log "安装 life-world 到 ~/.local/share/life-world ..."
bash pi/install.sh --global || die "install.sh 失败"
log "完成。回到 Windows 双击 start-life-world.bat 启动。"
