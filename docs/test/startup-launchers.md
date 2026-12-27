# 跨平台启动脚本

## 检查项

| 检查 | 结果 |
| --- | --- |
| Node.js 版本约束与锁文件中的 Harness / 测试依赖一致 | 已验证（`@microsoft/copilot-sdk`、`vitest` 的锁定版本要求） |
| Windows 依赖检测与缺失提示 | 已验证（替代 npm 命令） |
| POSIX 脚本语法、正常启动与依赖缺失提示 | 已验证（Git Bash 和替代 npm 命令；本轮 WSL `sh -n` + 桩命令） |
| 依赖中断后补装：`npm ls` 通过但缺少完成标记时重新 `npm install` | 已验证（Windows bat 自动化 7/7；WSL sh 手动桩测试） |
| 锁文件变化后旧标记失效并重装；`npm install` 失败不留标记、下次重试 | 已验证（Windows bat 自动化 + WSL sh 手动桩测试） |
| 依赖镜像按实测速度择优：国内镜像更快时切换、官方更快时保留官方、官方不通时切镜像 | 已验证（Windows bat + WSL sh 桩测速；真实网络测速见下） |
| Git 与 Node 同样按实测速度选官方/国内镜像，不默认直连官方 | 已验证（Windows bat 自动化 + WSL sh `-mock` 桩测速；真实网络测速见下） |
| Git 与 Node 按选中的源真正下载安装（不再走包管理器直连） | Windows：Verified（自动化桩 + 真实下载解压 MinGit/Node zip）；POSIX：桩流程已验证，原生实机未验证 |
| 默认下载 Node 为 `v24.24.0`；系统只有 22.x 时判成「未就绪」并重新下载 | 已验证（Windows bat 自动化；WSL sh 桩实跑选源 URL） |
| macOS 启动先清 `com.apple.quarantine`；目录在桌面/文稿/下载时打印迁移提示 | 已验证（WSL sh + 桩 `uname`/`xattr`）；macOS 实机未验证 |
| 更新器 `npm install` 成功后写入同一依赖标记 | 已验证（`tests/update/apply.test.ts` 7 例通过） |
| macOS / Linux 实机启动 | 未验证 |

## 依赖补装与镜像择优（2026-12-18）

### 实现要点

- `start.sh` / `start(windows用户点击这个运行).bat` 在 `npm ls --depth=0` 之外再检查 `node_modules/.superagent-deps-ok`：内容是 `package.json` + `package-lock.json` 的 sha256。
- `npm install` 前先删旧标记，只有退出码为 0 才写新标记；中途被关闭或失败时标记不存在/不匹配，下次启动会重新 `npm install`，复用已装好的包与 npm 缓存补全缺失部分。
- Git / Node / 依赖的镜像都不再看连通性：用 `curl -L -r 0-1048575` 分别取固定文件前 1MB（最多 4 秒）测官方与国内镜像的下载速度，谁快走谁；官方不通或更慢就切国内镜像。
  - Node 测速文件：`nodejs.org/dist/v24.24.0/node-v24.24.0-<平台>.zip|.tar.gz` vs `registry.npmmirror.com/-/binary/node/v24.24.0/...` 同名文件（Windows 用 win-x64/win-arm64 zip；macOS / Linux 用 darwin/linux tar.gz）。
  - Git（Windows）测速文件：GitHub Release 的 `MinGit-2.56.1.2-64-bit.zip`（或 arm64）vs `registry.npmmirror.com/-/binary/git-for-windows/...` 同名文件。
  - Git（macOS / Linux）测速文件：`github.com/git/git/archive/refs/tags/v2.56.1.tar.gz` vs `gitee.com/mirrors/git/repository/archive/v2.56.1.tar.gz`。
  - 依赖测速文件：`vitest-5.1.1.tgz`。
  - 没有 `curl` 时退回原来的连通性探测。
- **真正从选中的源安装**：
  - Windows bat：下载 Node zip 与 MinGit zip（`curl`，无 curl 时 PowerShell）到 `.runtime/downloads`，用 `Expand-Archive` 解压到 `.runtime/node/<版本目录>` 和 `.runtime/git`，再把运行时路径写进当前进程 `PATH`；下次启动在脚本开头自动把 `.runtime/` 加回 `PATH`。不再调用 winget。
  - POSIX sh：下载 Node tar.gz 解压到 `.runtime/node/<版本目录>`；Git 下载源码包解压后 `make` 编译安装到 `.runtime/git`；同样写进当前进程 `PATH` 并在下次启动自动加回。不再调用 brew / apt / dnf / pacman。
- `src/update/apply.mjs` 的 `runNpmInstall` 成功后写同一标记，避免更新后首次启动重复安装。

### 自动化用例

`npx vitest run tests/config/startup-launchers.test.ts`：

- Windows（bat 分支）：**7/7 通过**（2026-12-18，19.6s）。覆盖：
  1. `npm ls` 通过但无完成标记 → 重新安装并写标记；再次启动跳过安装。
  2. `package-lock.json` 变化 → 旧标记失效并重装，写入新 hash。
  3. `npm install` 失败 → 退出码非 0、无标记；下次启动继续补装。
  4. 官方 1000 B/s、镜像 5000 B/s → 输出「国内镜像更快」，安装命令带 `--registry=https://registry.npmmirror.com/`。
  5. 官方 9000 B/s、镜像 1000 B/s → 保留官方；官方不通、镜像 5000 B/s → 切镜像并提示「官方地址不通」。
  6. `-mock` 下三项独立测速：Git 官方更快 → 保留官方；Node 镜像更快 → 切镜像并提示「国内镜像更快」；依赖官方不通 → 切镜像并提示「官方地址不通」。
  7. 缺少 Git / Node 时真正按选中的源下载安装：Git 官方更快 → 下载 GitHub MinGit；Node 镜像更快 → 下载 `registry.npmmirror.com/-/binary/node/v24.24.0/...zip`；并验证 `.runtime/git/cmd/git.exe`、`.runtime/node/<版本>/node.exe` 落盘。
- POSIX（sh 分支）用例代码与 bat 共用同一套断言，在非 Windows 平台执行；本轮在 Windows 上未由 vitest 执行该分支，改用 WSL 手动桩验证直装流程。
- `npx vitest run tests/update/apply.test.ts`：**7/7 通过**（2026-12-18，新增「`npm install` 成功后写共享依赖标记」1 例）。

### 真实网络测速与本机验证

- 本机 `curl -s -L -r 0-1048575 -o NUL --max-time 4 -w '%{http_code} %{speed_download}'` 实测（2026-12-18）：
  - Node 官方：HTTP 206，52185 B/s；国内镜像：HTTP 206，3340286 B/s → 选国内镜像。
  - Git 官方：HTTP 302、0 字节（4 秒内未拿到文件）；国内镜像：HTTP 206，4127601 B/s → 选国内镜像并提示「官方地址不通」。
  - 依赖官方：HTTP 206，62656 B/s；国内镜像：HTTP 206，2383390 B/s → 选国内镜像。
- **真实便携包下载解压实测（2026-12-18，Windows）**：从 `registry.npmmirror.com` 下载 `MinGit-2.56.1.2-64-bit.zip`（52,686,313 字节）与 `node-v22.12.0-win-x64.zip`，用 PowerShell `Expand-Archive` 解压后实际运行：`git version 2.56.1.windows.2`、`node v22.12.0`、`npm 11.18.0`。
- `sh -n start.sh`：退出码 0（WSL）。
- WSL `sh` + 桩 `npm` / `curl` / `git` / `tar` / `make` + 桩平台：手动实跑验证了中断无标记补装、二次启动跳过、旧标记重装、安装失败无标记、镜像更快/官方更快/官方不通三种选路；`-mock` 下验证 Git 官方更快保持官方、Node 镜像更快切镜像、依赖官方不通切镜像；缺少 Git / Node 时按选中源下载：Git 走官方 GitHub 源码包、Node 走国内镜像 tar.gz，并在 `.runtime/git/bin/git`、`.runtime/node/<版本>/bin/node` 落盘。
- POSIX 上 Git 真实源码编译（需 cc/make/zlib 等）与 macOS / Linux 原生脚本执行：未验证。

## Node 24 与 macOS 隔离属性（2026-12-25）

### 实现要点

- `start.sh:7`、`start(windows用户点击这个运行).bat:7,9` 的默认 Node 从 `v22.12.0` 升到 **`v24.24.0`**（2026-12-07 发布的最新 v24 LTS）；测速地址与真实下载地址同步换版本。版本仍是一行写死，以后升 v24 补丁只改这一行。
- 「已就绪」判定改为 **24.x / 26+**（`a===24||a>=26`），`package.json` 的 `engines` 同步为 `^24.0.0 || >=26.0.0`。22.x 的 `node:sqlite` 只是实验特性，代码直接 `import 'node:sqlite'` 会当场报错 —— 之前 22.12 被判成「已就绪」，正是「`Node.js 已就绪` 但一跑就炸」的来源。
- `start.sh` 新增 `prepare_macos`：Darwin 上先 `xattr -dr com.apple.quarantine "$SA_ROOT"` 清隔离属性（浏览器下载/解压来的 `.command` 以及 `.runtime` 里的 node 都会被 Gatekeeper 拦）。目录落在 `~/Desktop`、`~/Documents`、`~/Downloads` 时额外打印一次迁移提示 —— macOS 对这些目录会反复弹权限询问，建议整目录移到 `~/SuperAgent`。
- 首次双击仍被 Gatekeeper 拦时脚本还没机会运行，只能右键 →「打开」放行一次（README「第三步」已写）。

### 自动化用例

`npx vitest run tests/config/startup-launchers.test.ts`：**7 passed | 1 skipped**（2026-12-25，19.3s，Windows）。7 条沿用原用例，案例 7 的 Node 下载断言已换成 `node-v24.24.0-` 并继续通过；新增的「macOS 启动时先清掉 com.apple.quarantine 隔离属性」是 POSIX-only 用例（`it.skipIf(isWindows)`），Windows 上跳过。

### WSL 手动桩验证（POSIX 分支）

- `sh -n start.sh`：退出码 0。
- 桩 `uname`（返回 Darwin）/ `xattr`（记录参数）/ `curl`（记录 URL）后，用 `HOME=<tmp>`、把仓库放在 `<tmp>/Desktop/SuperAgent` 跑 `sh ./start.sh -mock`：退出码 0。
  - xattr 实际调用：`-dr com.apple.quarantine /tmp/tmp.BTNc8h38QU/Desktop/SuperAgent`。
  - 输出含迁移提示：`提示：程序放在「桌面 / 文稿 / 下载」里，macOS 会反复弹权限询问；把整个目录移到主目录（如 ~/SuperAgent）后再启动。`
  - Node 选源探到的是 v24 归档：`https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.gz` 与 `https://registry.npmmirror.com/-/binary/node/v24.24.0/node-v24.24.0-linux-x64.tar.gz`；输出里已无 `v22.12.0`。
- macOS 实机运行、真实下载并执行 v24.24.0 运行时包：未验证（本次只有 Windows + WSL）。
