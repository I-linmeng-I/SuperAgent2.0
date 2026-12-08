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

# === ZCode 路径配置（macOS / Linux，start.command 复用本脚本） ===
# 优先以当前运行中的 ZCode 进程目录为准（防止误改环境变量）；未运行时才读取下方环境变量或默认目录。
# 如未运行且安装在自定义目录，可取消下方两行注释并改为实际路径：
# export ZCODE_CLI_PATH="/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs"
# export ZCODE_BUILTIN_PROVIDER_CONFIG_FILE="/Applications/ZCode.app/Contents/Resources/config/provider/zcode-builtin.json"
detect_zcode_env() {
  zcode_res=""

  # 1. 优先从正在运行的 ZCode 进程探测目录（覆盖环境变量）
  if command -v ps >/dev/null 2>&1; then
    zcode_res="$(ps -ax -o args= 2>/dev/null | node -e '
const fs = require("fs");
const path = require("path");
const lines = fs.readFileSync(0, "utf8").split(/\r?\n/);
function findRes(raw) {
  const cleaned = raw.trim().replace(/^["\x27]|["\x27]$/g, "");
  if (!cleaned) return "";
  if (/\/glm\/zcode\.cjs$/i.test(cleaned)) {
    const r = path.dirname(path.dirname(cleaned));
    if (fs.existsSync(path.join(r, "glm", "zcode.cjs"))) return r;
  }
  const mac = /^(.+?\.app)\/Contents\//i.exec(cleaned);
  if (mac && mac[1]) {
    const r = path.join(mac[1], "Contents", "Resources");
    if (fs.existsSync(path.join(r, "glm", "zcode.cjs"))) return r;
  }
  let dir = path.dirname(cleaned);
  for (let i = 0; i < 4; i++) {
    const nested = path.join(dir, "resources");
    if (fs.existsSync(path.join(nested, "glm", "zcode.cjs"))) return nested;
    if (fs.existsSync(path.join(dir, "glm", "zcode.cjs"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return "";
}
for (const line of lines) {
  const t = line.trim();
  if (!t) continue;
  const cjs = /([^\s"\x27]+?\/glm\/zcode\.cjs)/i.exec(t);
  const app = /(\/[^\s"\x27]+?ZCode\.app\/Contents\/MacOS\/[^\s"\x27]+)/i.exec(t);
  const candidate = (cjs && cjs[1]) || (app && app[1]) || (/zcode/i.test(t) ? t.split(/\s+/)[0] : "");
  if (!candidate || !candidate.includes("/")) continue;
  const res = findRes(candidate);
  if (res) { process.stdout.write(res); break; }
}
' 2>/dev/null)"
  fi

  if [ -n "$zcode_res" ] && [ -f "$zcode_res/glm/zcode.cjs" ]; then
    export ZCODE_CLI_PATH="$zcode_res/glm/zcode.cjs"
    if [ -f "$zcode_res/config/provider/zcode-builtin.json" ]; then
      export ZCODE_BUILTIN_PROVIDER_CONFIG_FILE="$zcode_res/config/provider/zcode-builtin.json"
    fi
    return 0
  fi

  # 2. 未运行时若未手动设置，则探测 macOS / Linux 常见安装目录
  if [ -z "${ZCODE_CLI_PATH:-}" ]; then
    for dir in \
      "/Applications/ZCode.app/Contents/Resources" \
      "$HOME/Applications/ZCode.app/Contents/Resources" \
      "/opt/ZCode/resources" \
      "/usr/lib/zcode/resources" \
      "/usr/local/lib/zcode/resources" \
      "$HOME/.local/share/zcode/resources"
    do
      if [ -f "$dir/glm/zcode.cjs" ]; then
        export ZCODE_CLI_PATH="$dir/glm/zcode.cjs"
        if [ -z "${ZCODE_BUILTIN_PROVIDER_CONFIG_FILE:-}" ] && [ -f "$dir/config/provider/zcode-builtin.json" ]; then
          export ZCODE_BUILTIN_PROVIDER_CONFIG_FILE="$dir/config/provider/zcode-builtin.json"
        fi
        break
      fi
    done
  fi
}

detect_zcode_env

# === Codex 路径配置（macOS / Linux，start.command 复用本脚本） ===
# 优先以当前运行中的 Codex 进程目录为准；未运行时才读取下方环境变量或默认目录。
# 如未运行且安装在自定义目录，可取消下方注释并改为实际路径：
# export CODEX_CLI_PATH="/Applications/Codex.app/Contents/Resources/codex"
detect_codex_env() {
  codex_bin=""

  if command -v ps >/dev/null 2>&1; then
    codex_bin="$(ps -ax -o args= 2>/dev/null | node -e '
const fs = require("fs");
const path = require("path");
const lines = fs.readFileSync(0, "utf8").split(/\r?\n/);
for (const line of lines) {
  const t = line.trim();
  if (!t) continue;
  const app = /(\/[^\s"\x27]+?Codex\.app)\/Contents\//i.exec(t);
  if (app && app[1]) {
    const c = path.join(app[1], "Contents", "Resources", "codex");
    if (fs.existsSync(c)) { process.stdout.write(c); break; }
  }
  const bin = /(\/[^\s"\x27]+?\/codex)(?:\s|$)/i.exec(t);
  if (bin && bin[1] && fs.existsSync(bin[1])) { process.stdout.write(bin[1]); break; }
}
' 2>/dev/null)"
  fi

  if [ -n "$codex_bin" ] && [ -f "$codex_bin" ]; then
    export CODEX_CLI_PATH="$codex_bin"
    return 0
  fi

  if [ -z "${CODEX_CLI_PATH:-}" ]; then
    for candidate in \
      "/Applications/Codex.app/Contents/Resources/codex" \
      "$HOME/Applications/Codex.app/Contents/Resources/codex" \
      "$HOME/.codex/plugins/.plugin-appserver/codex" \
      "/opt/homebrew/bin/codex" \
      "/usr/local/bin/codex" \
      "$HOME/.local/bin/codex"
    do
      if [ -f "$candidate" ]; then
        export CODEX_CLI_PATH="$candidate"
        break
      fi
    done
  fi
}

detect_codex_env

printf 'Harness 需自行安装并完成配置。\n'
exec npm start
