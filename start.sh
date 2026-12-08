#!/bin/sh
cd "$(dirname "$0")" || exit 1

confirm() {
  printf '%s [y/N]: ' "$1"
  IFS= read -r answer || return 1
  case "$answer" in
    y|Y|yes|YES) return 0 ;;
    *) return 1 ;;
  esac
}

node_supported() {
  command -v node >/dev/null 2>&1 || return 1
  node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(((a===22&&b>=12)||a===24||a>=26)?0:1)' >/dev/null 2>&1
}

ensure_git() {
  command -v git >/dev/null 2>&1 && return 0
  printf '未找到 Git。\n'
  confirm '是否通过系统包管理器安装 Git？' || return 1
  if command -v brew >/dev/null 2>&1; then
    brew install git || return 1
  elif command -v apt-get >/dev/null 2>&1; then
    sudo apt-get update && sudo apt-get install -y git || return 1
  elif command -v dnf >/dev/null 2>&1; then
    sudo dnf install -y git || return 1
  elif command -v pacman >/dev/null 2>&1; then
    sudo pacman -S --needed git || return 1
  else
    printf '未检测到支持的包管理器（Homebrew、apt、dnf 或 pacman）。请手动安装 Git。\n'
    return 1
  fi
  command -v git >/dev/null 2>&1 || {
    printf 'Git 安装后仍不可用，请检查 PATH 并重新启动脚本。\n'
    return 1
  }
}

ensure_node() {
  node_supported && command -v npm >/dev/null 2>&1 && return 0
  printf '需要 Node.js 22.12+、24.x 或 26+，并需要 npm。\n'
  confirm '是否通过系统包管理器安装/更新 Node.js？' || return 1
  if command -v brew >/dev/null 2>&1; then
    if brew list --versions node >/dev/null 2>&1; then
      brew upgrade node || return 1
    else
      brew install node || return 1
    fi
  elif command -v apt-get >/dev/null 2>&1; then
    sudo apt-get update && sudo apt-get install -y nodejs npm || return 1
  elif command -v dnf >/dev/null 2>&1; then
    if command -v node >/dev/null 2>&1; then
      sudo dnf upgrade -y nodejs npm || return 1
    else
      sudo dnf install -y nodejs npm || return 1
    fi
  elif command -v pacman >/dev/null 2>&1; then
    sudo pacman -S --needed nodejs npm || return 1
  else
    printf '未检测到支持的包管理器（Homebrew、apt、dnf 或 pacman）。请手动安装兼容的 Node.js 和 npm。\n'
    return 1
  fi
  node_supported || {
    printf '包管理器安装的 Node.js 版本仍不兼容。请安装 Node.js 22.12+、24.x 或 26+，并检查 PATH。\n'
    return 1
  }
  command -v npm >/dev/null 2>&1 || {
    printf '未找到 npm。请重新打开终端后再次启动。\n'
    return 1
  }
}

ensure_git || exit 1
ensure_node || exit 1

if ! npm ls --depth=0 >/dev/null 2>&1; then
  printf '项目依赖缺失或不完整。请在仓库目录执行 npm install 后重试。\n'
  exit 1
fi

printf 'Harness 需自行安装并完成配置。\n'
exec npm start
