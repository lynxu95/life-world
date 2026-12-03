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

node_ok() {
  [ -n "${1:-}" ] && [ -x "$1" ] || return 1
  "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' >/dev/null 2>&1
}

NODE_BIN=""
ensure_node() {
  local c
  for c in "$(command -v node 2>/dev/null || true)" "$HOME/.pi/agent/bin/node" "$HOME/.local/node/bin/node" "$HOME/.local/bin/node" /usr/local/bin/node /usr/bin/node; do
    if node_ok "$c"; then NODE_BIN="$c"; return 0; fi
  done
  local arch ver dir url
  case "$(uname -m)" in
    x86_64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    *) return 1 ;;
  esac
  ver=22.19.0
  dir="$HOME/.local/node"
  url="https://npmmirror.com/mirrors/node/v$ver/node-v$ver-linux-$arch.tar.gz"
  printf '[life-world] 下载 Node %s（npmmirror）...\n' "$ver" >&2
  mkdir -p "$HOME/.local" || return 1
  curl -fL --max-time 180 "$url" -o /tmp/lw-node.tar.gz || return 1
  tar xzf /tmp/lw-node.tar.gz -C "$HOME/.local" || return 1
  rm -f /tmp/lw-node.tar.gz
  rm -rf "$dir"
  mv "$HOME/.local/node-v$ver-linux-$arch" "$dir" || return 1
  mkdir -p "$HOME/.local/bin"
  ln -sf "$dir/bin/node" "$HOME/.local/bin/node"
  ln -sf "$dir/bin/npm" "$HOME/.local/bin/npm"
  ln -sf "$dir/bin/npx" "$HOME/.local/bin/npx" 2>/dev/null || true
  NODE_BIN="$dir/bin/node"
}

export PATH="$HOME/.local/bin:$HOME/.pi/agent/bin:/usr/local/bin:$PATH"
if ! command -v pi >/dev/null 2>&1; then
  log "安装 pi（npm）..."
  ensure_node || die "Node 安装失败（需要 Node 22.13+）"
  export PATH="$(dirname "$NODE_BIN"):$HOME/.local/bin:$PATH"
  command -v npm >/dev/null 2>&1 || die "npm 不可用"
  npm install -g --ignore-scripts @earendil-works/pi-coding-agent || die "npm 安装 pi 失败（检查网络/registry）"
  if command -v pi >/dev/null 2>&1; then
    mkdir -p "$HOME/.local/bin"
    ln -sf "$(command -v pi)" "$HOME/.local/bin/pi" 2>/dev/null || true
  fi
  export PATH="$HOME/.local/bin:$HOME/.pi/agent/bin:/usr/local/bin:$PATH"
fi
command -v pi >/dev/null 2>&1 || die "pi 装好了但不在 PATH；重新打开 WSL 后再试"
log "pi: $(pi --version 2>/dev/null || echo '?')"

ensure_node || true
if [ -n "$NODE_BIN" ]; then
  log "node: $("$NODE_BIN" -v)"
else
  log "⚠ 没找到 Node 22.13+（pi 安装器通常会自带；找不到的话看板/索引可能用不了）"
fi

cd "$SRC" || die "找不到仓库目录：$SRC"
log "安装 life-world 到 ~/.local/share/life-world ..."
bash pi/install.sh --global || die "install.sh 失败"
log "完成。回到 Windows 双击 start-life-world.bat 启动。"
