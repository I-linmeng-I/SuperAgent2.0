#!/bin/sh
cd "$(dirname "$0")" || exit 1

SA_ROOT="$(pwd)"
SA_RUNTIME="$SA_ROOT/.runtime"
GIT_VERSION="v2.56.1"
NODE_VERSION="v24.24.0"
case "$(uname -s 2>/dev/null)-$(uname -m 2>/dev/null)" in
  Darwin-arm64) NODE_PLATFORM="darwin-arm64" ;;
  Darwin-x86_64) NODE_PLATFORM="darwin-x64" ;;
  Linux-aarch64|Linux-arm64) NODE_PLATFORM="linux-arm64" ;;
  *) NODE_PLATFORM="linux-x64" ;;
esac
NODE_FOLDER="node-$NODE_VERSION-$NODE_PLATFORM"
NODE_ARCHIVE="$NODE_FOLDER.tar.gz"

if [ -x "$SA_RUNTIME/node/$NODE_FOLDER/bin/node" ]; then
  PATH="$SA_RUNTIME/node/$NODE_FOLDER/bin:$PATH"
  export PATH
fi
if [ -x "$SA_RUNTIME/git/bin/git" ]; then
  PATH="$SA_RUNTIME/git/bin:$PATH"
  export PATH
fi

# macOS：从浏览器下载/解压来的文件带 com.apple.quarantine，Gatekeeper 会拦下 .command 和 .runtime 里的二进制；
# 放在「桌面 / 文稿 / 下载」还会反复触发系统权限询问。启动时自清一遍隔离属性，并提示换个目录。
prepare_macos() {
  [ "$(uname -s 2>/dev/null)" = "Darwin" ] || return 0
  if command -v xattr >/dev/null 2>&1; then
    xattr -dr com.apple.quarantine "$SA_ROOT" >/dev/null 2>&1 || true
  fi
  case "$SA_ROOT" in
    "$HOME"/Desktop/*|"$HOME"/Documents/*|"$HOME"/Downloads/*)
      printf '提示：程序放在「桌面 / 文稿 / 下载」里，macOS 会反复弹权限询问；把整个目录移到主目录（如 ~/SuperAgent）后再启动。\n'
      ;;
  esac
}
prepare_macos

confirm() {
  printf '%s（输入 Y 确认，输入 N 退出；什么都不输入直接回车默认为 Y）：' "$1"
  IFS= read -r answer || answer=""
  case "$answer" in
    n|N|no|NO) return 1 ;;
    *) return 0 ;;
  esac
}

node_supported() {
  command -v node >/dev/null 2>&1 || return 1
  node -e 'const a=Number(process.versions.node.split(".")[0]);process.exit(a===24||a>=26?0:1)' >/dev/null 2>&1
}

add_common_paths() {
  for d in /opt/homebrew/bin /opt/homebrew/sbin /usr/local/bin "$HOME/.local/bin" /usr/bin; do
    case ":$PATH:" in
      *":$d:"*) ;;
      *) [ -d "$d" ] && PATH="$d:$PATH" ;;
    esac
  done
  export PATH
  hash -r 2>/dev/null || true
}

restart_self() {
  if [ "${SA_RESTARTED:-}" = "1" ]; then
    printf '安装后当前终端仍未识别新环境，请重新打开终端后再次启动。\n'
    return 1
  fi
  add_common_paths
  printf '\n安装完成，正在自动重新启动…\n'
  SA_RESTARTED=1 exec sh "$0" $ORIG_ARGS
}

download_file() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 2 --max-time 600 -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$2" "$1"
  else
    printf '未找到 curl 或 wget，无法下载。\n' >&2
    return 1
  fi
}

ensure_git() {
  command -v git >/dev/null 2>&1 && git --version >/dev/null 2>&1 && return 0
  printf '未找到 Git。\n'
  confirm "是否从选定下载源（$git_file_url）下载并安装 Git？" || return 1
  for tool in cc make tar; do
    command -v "$tool" >/dev/null 2>&1 || {
      printf '缺少 %s，无法从源码编译 Git，请先安装编译工具或手动安装 Git。\n' "$tool"
      return 1
    }
  done
  mkdir -p "$SA_RUNTIME/downloads" || return 1
  archive="$SA_RUNTIME/downloads/git-$GIT_VERSION.tar.gz"
  printf '正在从选定下载源下载 Git 源码：%s\n' "$git_file_url"
  if ! download_file "$git_file_url" "$archive"; then
    printf 'Git 下载失败，请检查网络后重试。\n'
    rm -f "$archive"
    return 1
  fi
  rm -rf "$SA_RUNTIME/git-src"
  mkdir -p "$SA_RUNTIME/git-src" || return 1
  if ! tar -xzf "$archive" -C "$SA_RUNTIME/git-src"; then
    printf 'Git 源码解压失败。\n'
    rm -f "$archive"
    return 1
  fi
  rm -f "$archive"
  srcdir="$(find "$SA_RUNTIME/git-src" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | head -n 1)"
  [ -n "$srcdir" ] || {
    printf 'Git 源码目录为空。\n'
    return 1
  }
  printf '正在编译安装 Git...\n'
  if ! (cd "$srcdir" && make -j2 NO_GETTEXT=YesPlease NO_TCLTK=YesPlease NO_PERL=YesPlease prefix="$SA_RUNTIME/git" install >/dev/null 2>&1); then
    if ! (cd "$srcdir" && make -j2 NO_GETTEXT=YesPlease NO_TCLTK=YesPlease NO_PERL=YesPlease NO_CURL=YesPlease NO_OPENSSL=YesPlease NO_EXPAT=YesPlease prefix="$SA_RUNTIME/git" install >/dev/null 2>&1); then
      printf 'Git 编译失败，请手动安装 Git。\n'
      return 1
    fi
  fi
  rm -rf "$SA_RUNTIME/git-src"
  PATH="$SA_RUNTIME/git/bin:$PATH"
  export PATH
  hash -r 2>/dev/null || true
  command -v git >/dev/null 2>&1 && git --version >/dev/null 2>&1 && return 0
  printf 'Git 安装后仍无法运行，请手动检查。\n'
  return 1
}

ensure_node() {
  node_supported && command -v npm >/dev/null 2>&1 && return 0
  printf '需要 Node.js 24.x 或 26+，并需要 npm。\n'
  confirm "是否从选定下载源（$node_file_url）下载并安装 Node.js？" || return 1
  mkdir -p "$SA_RUNTIME/downloads" "$SA_RUNTIME/node" || return 1
  archive="$SA_RUNTIME/downloads/$NODE_ARCHIVE"
  printf '正在从选定下载源下载 Node.js：%s\n' "$node_file_url"
  if ! download_file "$node_file_url" "$archive"; then
    printf 'Node.js 下载失败，请检查网络后重试。\n'
    rm -f "$archive"
    return 1
  fi
  rm -rf "$SA_RUNTIME/node/$NODE_FOLDER"
  if ! tar -xzf "$archive" -C "$SA_RUNTIME/node"; then
    printf 'Node.js 解压失败。\n'
    rm -f "$archive"
    return 1
  fi
  rm -f "$archive"
  if [ ! -x "$SA_RUNTIME/node/$NODE_FOLDER/bin/node" ]; then
    printf 'Node.js 解压后未找到可执行文件。\n'
    return 1
  fi
  PATH="$SA_RUNTIME/node/$NODE_FOLDER/bin:$PATH"
  export PATH
  hash -r 2>/dev/null || true
  node_supported && command -v npm >/dev/null 2>&1 && return 0
  printf 'Node.js 安装后仍无法运行，请手动检查。\n'
  return 1
}

mock_download() {
  printf '  %s 准备中…\n' "$1"
  sleep 0.2 2>/dev/null || sleep 1
  printf '  %s 下载中 [==========    ] 80%%\n' "$1"
  sleep 0.2 2>/dev/null || sleep 1
  printf '  %s 下载完成（模拟）\n' "$1"
}

# 检测网址通不通：$1=网址 $2=主机名（没装 curl 时退回 ping）
probe() {
  if command -v curl >/dev/null 2>&1; then
    curl -s -o /dev/null --max-time 5 "$1" >/dev/null 2>&1
  else
    ping -c 1 -W 3 "$2" >/dev/null 2>&1
  fi
}

# 测下载速度：$1=网址，输出字节/秒（失败输出 0）；只取前 1MB，避免测速流量过大
speed_probe() {
  command -v curl >/dev/null 2>&1 || { printf '0'; return; }
  result="$(curl -s -L -r 0-1048575 -o /dev/null --max-time 4 -w '%{http_code} %{speed_download}' "$1" 2>/dev/null)"
  case "$result" in
    2[0-9][0-9]\ *) printf '%s' "${result#* }" ;;
    *) printf '0' ;;
  esac
}

speed_int() {
  value="${1%%.*}"
  case "$value" in
    ''|*[!0-9]*) printf '0' ;;
    *) printf '%s' "$value" ;;
  esac
}

# 官方与国内镜像各测一次速度，结果写到全局 chosen_url / chosen_note / chosen_file。
# $1=官方测速网址（也是官方下载地址） $2=镜像测速网址（也是镜像下载地址）
# $3=官方显示地址 $4=镜像显示地址 $5=官方连通探测网址 $6=官方主机
choose_source() {
  official_probe_url="$1"
  mirror_probe_url="$2"
  official_url="$3"
  mirror_url="$4"
  official_check_url="$5"
  official_host="$6"
  official_speed="$(speed_int "$(speed_probe "$official_probe_url")")"
  mirror_speed="$(speed_int "$(speed_probe "$mirror_probe_url")")"
  chosen_url="$official_url"
  chosen_file="$official_probe_url"
  chosen_note=""
  if [ "$mirror_speed" -gt 0 ] && { [ "$official_speed" -eq 0 ] || [ "$mirror_speed" -gt "$official_speed" ]; }; then
    chosen_url="$mirror_url"
    chosen_file="$mirror_probe_url"
    if [ "$official_speed" -gt 0 ]; then
      chosen_note="（国内镜像更快，已自动切换）"
    else
      chosen_note="（官方地址不通，已自动换国内镜像）"
    fi
  elif [ "$official_speed" -eq 0 ] && [ "$mirror_speed" -eq 0 ] && ! probe "$official_check_url" "$official_host"; then
    chosen_url="$mirror_url"
    chosen_file="$mirror_probe_url"
    chosen_note="（官方地址不通，已自动换国内镜像）"
  fi
}

# 依赖安装完成标记：内容为 package.json + package-lock.json 的 sha256。
# 只有 npm install 成功退出才写；中途被关闭或失败时不写，下次启动会重新补装。
DEPS_MARKER="node_modules/.superagent-deps-ok"

deps_hash() {
  node -e 'const fs=require("fs"),c=require("crypto"),h=c.createHash("sha256");for(const f of ["package.json","package-lock.json"])if(fs.existsSync(f))h.update(fs.readFileSync(f));process.stdout.write(h.digest("hex"))' 2>/dev/null
}

deps_marker_ok() {
  command -v node >/dev/null 2>&1 || return 1
  [ -f "$DEPS_MARKER" ] || return 1
  expected="$(deps_hash)" || return 1
  [ -n "$expected" ] || return 1
  [ "$(cat "$DEPS_MARKER" 2>/dev/null)" = "$expected" ]
}

# 打印「下载地址 / 手动下载地址」：$1 = Git | Node | 依赖
show_source() {
  case "$1" in
    Git)  printf '      下载地址：%s%s\n      装不上时手动下载：%s\n' "$git_url" "$git_note" "$git_manual" ;;
    Node) printf '      下载地址：%s%s\n      装不上时手动下载：%s\n' "$node_url" "$node_note" "$node_manual" ;;
    依赖) printf '      从这里取包：%s%s\n      装不上时手动运行：npm install --registry=%s\n' "$npm_registry" "$npm_note" "$npm_registry" ;;
  esac
}

# 安装阶段：检测到缺 Git / Node / 依赖就装。
# 用法：./start.sh [-auto|-mock|-real]
#   -auto（默认）缺什么装什么 | -mock 预览，三项都走一遍模拟下载，不真的装 | -real 同 -auto（兼容旧用法）
ORIG_ARGS="$*"
install_mode="auto"
case "${1:-}" in
  ""|-auto|auto) install_mode="auto" ;;
  -mock|mock) install_mode="mock" ;;
  -real|real) install_mode="real" ;;
  -h|--help|-?)
    printf '用法：./start.sh [-auto|-mock|-real]\n  -auto  默认，缺什么装什么\n  -mock  预览，三项都走一遍模拟下载，不真的装\n  -real  同 -auto（兼容旧用法）\n'
    exit 0 ;;
  *) printf '未知参数：%s（可用 -mock / -real；默认 -auto）\n' "$1" ;;
esac

need_git=0
if ! command -v git >/dev/null 2>&1 || ! git --version >/dev/null 2>&1; then need_git=1; fi
need_node=0
if ! node_supported || ! command -v npm >/dev/null 2>&1; then need_node=1; fi
need_deps=0
if ! npm ls --depth=0 >/dev/null 2>&1; then need_deps=1; fi
if [ "$need_deps" = "0" ] && ! deps_marker_ok; then need_deps=1; fi
if [ "$install_mode" = "mock" ]; then
  need_git=1
  need_node=1
  need_deps=1
fi

# --- 第一步：检查运行环境（先看有没有，再决定去哪下）---
printf '检查运行环境：\n'
if [ "$need_git" = "1" ]; then printf '    Git      未安装，需要下载\n'; else printf '    Git      已就绪\n'; fi
if [ "$need_node" = "1" ]; then printf '    Node.js  未安装，需要下载\n'; else printf '    Node.js  已就绪\n'; fi
if [ "$need_deps" = "1" ]; then printf '    依赖     不完整，需要下载\n'; else printf '    依赖     已就绪\n'; fi

# --- 第二步：去哪下（Git / Node / 依赖都按官方与国内镜像的实测速度择优）---
node_url="https://nodejs.org/dist/"
node_manual="https://nodejs.org/zh-cn/download"
node_note=""
node_file_url="https://nodejs.org/dist/$NODE_VERSION/$NODE_ARCHIVE"
git_url="https://git-scm.com/downloads"
git_manual="https://git-scm.com/downloads"
git_note=""
git_file_url="https://github.com/git/git/archive/refs/tags/$GIT_VERSION.tar.gz"
npm_registry="https://registry.npmjs.org/"
npm_note=""

if [ "$need_git" = "1" ] || [ "$need_node" = "1" ] || [ "$need_deps" = "1" ]; then
  printf '正在检测下载地址…\n'
fi
if [ "$need_node" = "1" ]; then
  choose_source \
    "https://nodejs.org/dist/$NODE_VERSION/$NODE_ARCHIVE" \
    "https://registry.npmmirror.com/-/binary/node/$NODE_VERSION/$NODE_ARCHIVE" \
    "https://nodejs.org/dist/" \
    "https://registry.npmmirror.com/-/binary/node/" \
    "https://nodejs.org/dist/" "nodejs.org"
  node_url="$chosen_url"
  node_note="$chosen_note"
  node_file_url="$chosen_file"
fi
if [ "$need_git" = "1" ]; then
  choose_source \
    "https://github.com/git/git/archive/refs/tags/$GIT_VERSION.tar.gz" \
    "https://gitee.com/mirrors/git/repository/archive/$GIT_VERSION.tar.gz" \
    "https://git-scm.com/downloads" \
    "https://gitee.com/mirrors/git/" \
    "https://git-scm.com/downloads" "git-scm.com"
  git_url="$chosen_url"
  git_note="$chosen_note"
  git_file_url="$chosen_file"
fi
if [ "$need_deps" = "1" ]; then
  choose_source \
    "https://registry.npmjs.org/vitest/-/vitest-5.1.1.tgz" \
    "https://registry.npmmirror.com/vitest/-/vitest-5.1.1.tgz" \
    "https://registry.npmjs.org/" \
    "https://registry.npmmirror.com/" \
    "https://registry.npmjs.org/" "registry.npmjs.org"
  npm_registry="$chosen_url"
  npm_note="$chosen_note"
fi

if [ "$install_mode" != "mock" ]; then
  printf '开始安装（缺什么装什么）：\n'
  if [ "$need_git" = "1" ]; then
    show_source 'Git'
    ensure_git; rc=$?
    [ "$rc" -eq 2 ] && { restart_self || exit 1; }
    [ "$rc" -ne 0 ] && exit 1
  fi
  if [ "$need_node" = "1" ]; then
    show_source 'Node'
    ensure_node; rc=$?
    [ "$rc" -eq 2 ] && { restart_self || exit 1; }
    [ "$rc" -ne 0 ] && exit 1
  fi
  if [ "$need_deps" = "1" ]; then
    show_source '依赖'
    printf '依赖缺失或不完整，正在安装（npm install）...\n'
    rm -f "$DEPS_MARKER"
    npm install --registry="$npm_registry" --no-audit --no-fund || { printf '依赖安装失败，请按上面的「手动下载」地址自查网络后重试。\n'; exit 1; }
    hash="$(deps_hash)" || hash=""
    [ -n "$hash" ] && printf '%s' "$hash" > "$DEPS_MARKER"
  fi
else
  if [ "$need_git" = "1" ] || [ "$need_node" = "1" ] || [ "$need_deps" = "1" ]; then
    printf '开始下载（预览模式：只演示，不真的装）：\n'
  fi
  if [ "$need_git" = "1" ]; then mock_download 'Git'; show_source 'Git'; fi
  if [ "$need_node" = "1" ]; then mock_download 'Node.js'; show_source 'Node'; fi
  if [ "$need_deps" = "1" ]; then mock_download '依赖'; show_source '依赖'; fi
fi

# === ZCode 路径配置（macOS / Linux，start(MacOS用户点击这个运行).command 复用本脚本） ===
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

# === Codex 路径配置（macOS / Linux，start(MacOS用户点击这个运行).command 复用本脚本） ===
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

printf '\n'
npm start
status=$?
if [ "$status" -ne 0 ]; then
  printf '\n启动失败（退出码 %s）。\n' "$status"
fi
exit "$status"
