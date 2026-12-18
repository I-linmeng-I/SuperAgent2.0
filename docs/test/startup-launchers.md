# 跨平台启动脚本

## 检查项

| 检查 | 结果 |
| --- | --- |
| Node.js 版本约束与锁文件中的 Harness / 测试依赖一致 | 已验证（`@microsoft/copilot-sdk`、`vitest` 的锁定版本要求） |
| Windows 依赖检测与缺失提示 | 已验证（替代 npm 命令） |
| POSIX 脚本语法、正常启动与依赖缺失提示 | 已验证（Git Bash 和替代 npm 命令；本轮 WSL `sh -n` + 桩命令） |
| 依赖中断后补装：`npm ls` 通过但缺少完成标记时重新 `npm install` | 已验证（Windows bat 自动化 5/5；WSL sh 手动桩测试） |
| 锁文件变化后旧标记失效并重装；`npm install` 失败不留标记、下次重试 | 已验证（Windows bat 自动化 + WSL sh 手动桩测试） |
| 依赖镜像按实测速度择优：国内镜像更快时切换、官方更快时保留官方、官方不通时切镜像 | 已验证（Windows bat + WSL sh 桩测速；真实网络测速见下） |
| 更新器 `npm install` 成功后写入同一依赖标记 | 已验证（`tests/update/apply.test.ts` 7 例通过） |
| Windows 包管理器安装/更新流程 | 未验证（当前验证环境未执行 winget 安装） |
| POSIX 包管理器安装/更新流程 | 未验证（当前验证环境未执行 Homebrew / Linux 包管理器安装） |
| macOS / Linux 实机启动 | 未验证 |

## 依赖补装与镜像择优（2026-12-18）

### 实现要点

- `start.sh` / `start(windows用户点击这个运行).bat` 在 `npm ls --depth=0` 之外再检查 `node_modules/.superagent-deps-ok`：内容是 `package.json` + `package-lock.json` 的 sha256。
- `npm install` 前先删旧标记，只有退出码为 0 才写新标记；中途被关闭或失败时标记不存在/不匹配，下次启动会重新 `npm install`，复用已装好的包与 npm 缓存补全缺失部分。
- 依赖镜像不再只看连通性：用 `curl` 分别下载固定测试包（`vitest-5.1.1.tgz`，约 733KB，限时 4 秒）测官方与 `registry.npmmirror.com` 的下载速度，谁快走谁；官方不通或更慢就切国内镜像。没有 `curl` 时退回原来的连通性探测。
- `src/update/apply.mjs` 的 `runNpmInstall` 成功后写同一标记，避免更新后首次启动重复安装。

### 自动化用例

`npx vitest run tests/config/startup-launchers.test.ts`：

- Windows（bat 分支）：**5/5 通过**（2026-12-18，7.34s）。覆盖：
  1. `npm ls` 通过但无完成标记 → 重新安装并写标记；再次启动跳过安装。
  2. `package-lock.json` 变化 → 旧标记失效并重装，写入新 hash。
  3. `npm install` 失败 → 退出码非 0、无标记；下次启动继续补装。
  4. 官方 1000 B/s、镜像 5000 B/s → 输出「国内镜像更快」，安装命令带 `--registry=https://registry.npmmirror.com/`。
  5. 官方 9000 B/s、镜像 1000 B/s → 保留官方；官方不通、镜像 5000 B/s → 切镜像并提示「官方地址不通」。
- POSIX（sh 分支）用例代码与 bat 共用同一套断言，在非 Windows 平台执行；本轮在 Windows 上未由 vitest 执行该分支。
- `npx vitest run tests/update/apply.test.ts`：**7/7 通过**（2026-12-18，新增「`npm install` 成功后写共享依赖标记」1 例）。

### 真实网络测速与本机验证

- 本机 `curl -s -L -o NUL --max-time 4 -w '%{http_code} %{speed_download}'` 实测 `vitest-5.1.1.tgz`：
  - `registry.npmjs.org`：HTTP 200，733722 字节，约 208890 B/s（3.5s 内下完）
  - `registry.npmmirror.com`：HTTP 200，733722 字节，约 2809462 B/s（0.26s 下完）
  - 结果：官方能通但明显更慢，脚本选择国内镜像并提示「国内镜像更快」。
- `sh -n start.sh`：退出码 0（WSL）。
- WSL `sh` + 桩 `npm` / `curl` / `git` + Windows `node.exe` 包装：手动实跑验证了中断无标记补装、二次启动跳过、旧标记重装、安装失败无标记、镜像更快/官方更快/官方不通三种选路，输出与安装参数符合预期。
- macOS / Linux 原生脚本执行：未验证。
