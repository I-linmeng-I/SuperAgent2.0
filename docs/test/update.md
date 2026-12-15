# 一键更新 · 测试清单与证据

实现：[`src/update/`](../src/update/)；分发侧说明：[docs/update.md](../update.md)。

## 自动化用例

命令：

```bash
npx vitest run tests/update tests/panel/update-route.test.ts tests/panel/update-button.test.ts
```

| 编号 | 用例 | 位置 | 验的是什么 |
| :--- | :--- | :--- | :--- |
| UPD-01 | tag 只去掉前缀 `v`，不做三段比较 | `tests/update/release.test.ts` | 版本判断方式 |
| UPD-02 | GitHub Release 解析：`tag_name` / `body` / `zipball_url` / prerelease | 同上 | 主源数据 |
| UPD-03 | Gitee Release 解析：tag / body / 归档附件；非归档 zip 不当源码包 | 同上 | 回退源数据 |
| UPD-04 | 两个源的 API 与归档地址都由 `source.ts` 生成 | 同上 | 换仓库只改代码 |
| UPD-05 | 下载地址只认 http(s) | 同上 | 不跟本地路径 |
| UPD-06 | 覆盖白名单：`data/`、`node_modules/`、`.git/`、`../`、`docs/private` 全拒绝 | 同上 | 不碰用户数据 |
| UPD-07 | GitHub 可用时读 tag、`available=true`、同 tag 只推一次飞书；不碰 Gitee | `tests/update/service.test.ts` | 主源 + 防刷屏 |
| UPD-08 | 已安装 tag 与最新 tag 相同 → 无更新（字符串相等） | 同上 | 不做三段比较 |
| UPD-09 | GitHub 网络错误 / 403 → 回退 Gitee | 同上 | 「不能用 GitHub 再用 Gitee」 |
| UPD-10 | GitHub 404（没发 Release）→ 没有更新，**不回退** | 同上 | 不拿 Gitee 旧版本冒充 |
| UPD-11 | 两个源都连不上 → 检查失败 | 同上 | 错误可见 |
| UPD-12 | 自动检查 60 秒地板；`force` 绕过 | 同上 | 60 次/小时限流 |
| UPD-13 | 下载源码归档 → 剥掉外层根目录 → 白名单过滤 → 备份 → plan → 拉起更新器 → 退出 | 同上 | 安装前半程 |
| UPD-14 | GitHub 下载失败 → 自动用 Gitee 同 tag 归档重试 | 同上 | 安装前的回退 |
| UPD-15 | GitHub 不通时以 Gitee 为主源；没归档附件时按 tag 拼地址 | 同上 | 回退源可用 |
| UPD-16 | 检测后源换版本 → 拒绝安装，要求重新检查 | 同上 | 不偷偷降级 |
| UPD-17 | 暂停后字节数停住；继续时从头下（归档不支持 Range） | 同上 | 「再点一次暂停」 |
| UPD-18 | 更新器覆盖成功、写 `installedTag`、清理临时文件、写 `result.json` | `tests/update/apply.test.ts` | 安装后半程 |
| UPD-19 | 新版本探活失败 → 还原备份、删掉新增文件、拉起旧版本 | 同上 | 回滚 |
| UPD-20 | 旧进程 60 秒没退出 → 拒绝覆盖任何文件 | 同上 | 不在文件被占用时硬写 |
| UPD-21 | `/api/update` 读视图；`check/start/pause` 各走各的 | `tests/panel/update-route.test.ts` | 面板接口 |
| UPD-22 | 错误方法 405；数据源没接更新能力 501 | 同上 | 缺能力时前端可降级 |
| UPD-23 | 页面含更新按钮；`PANEL_JS` 能被真正解析 | 同上 | 面板脚本是一整段字符串，坏引号只有解析时才暴露 |
| UPD-24 | GitHub 见过的最新 tag 领先 Gitee 时，回退不提供降级 | `tests/update/service.test.ts` | 回退源可能忘同步，不能拿旧版本冒充 |
| UPD-25 | 按钮文案：默认「↑ 检查更新」、检查中、`✓ 已是最新`、**发现新版也给「✓ 发现新版 vX」回执**、失败时可重试 | `tests/panel/update-button.test.ts` | 手动点了检查一定有肉眼可见的回执 |
| UPD-26 | 回执只停 3 秒；hover 有底色 + 按下有位移 + `fresh` 用成功色 | 同上 | 交互反馈真的存在于脚本与样式里 |
| UPD-27 | 下载中按钮文案：「下载中（42%）（点击暂停）」；没有总长度退回「下载中（3.0 MB）」（不编百分比） | 同上 | 点了更新看得出来在下载 |
| UPD-28 | 进度条视图：有总长度给百分比、没有走不确定态、暂停改暂停色、安装拉满、空闲/出错隐藏 | 同上 | 进度条只在真需要时占屏幕 |
| UPD-29 | 点「更新并重启」当场落「准备下载…」，探测源的几秒空窗也有反馈 | 同上 | 点下去到开始收字节之间不能看起来像没反应 |
| UPD-30 | `PANEL_HTML` 有进度条容器、`PANEL_CSS` 有填充/不确定态/滑动动画 | 同上 | 进度条不是只在 JS 里算了个数 |
| UPD-31 | git 安装（目录有 `.git`、工作区有未提交改动）点更新也直接走压缩包覆盖，不提示提交 / 还原 | `tests/update/service.test.ts` | 面板更新不区分安装方式 |

## 实跑证据

**目标用例（2026-12-15）**

```
✓ tests/panel/update-button.test.ts (20 tests)
✓ tests/update/release.test.ts (9 tests)
✓ tests/update/release-manifest.test.ts (5 tests)
✓ tests/update/service.test.ts (14 tests)
✓ tests/update/apply.test.ts (6 tests)
✓ tests/panel/update-route.test.ts (4 tests)
Test Files  6 passed (6)
     Tests  58 passed (58)
```

**按钮反馈真机验收（2026-12-15，两条分支都跑）**

用临时面板（假 `UpdateService`：检查延迟 1.5 秒；页面自动检查报「没有新版本」，之后手动点一次
「已是最新」、再一次「发现新版」；下载 24 MB / 8 秒；`start()` 故意延迟 1.2 秒模拟探测源）在
`http://127.0.0.1:4400/` 上用 Playwright 实际点按钮，逐帧采样 `textContent`、进度条宽度与条内文案：

```
加载后              ↑ 检查更新                     条隐藏
点检查更新 320ms    检查更新…
1.8s 后            ✓ 已是最新                     条隐藏
+3s                ↑ 检查更新                     (回执自动恢复)
再点 1.8s 后        ✓ 发现新版 v0.79.0            条隐藏
+3s                ↑ 更新并重启
点更新并重启 500ms  准备下载…                      条 indeterminate「正在确认更新源…」
+1.2s              下载中（2%）（点击暂停）        条 2%（0.6 MB / 24.0 MB）
+3s                下载中（37%）（点击暂停）       条 37%（9.0 MB / 24.0 MB）
点暂停 500ms       已暂停（39%）（点击继续）       条 paused，39%
点继续 500ms       准备下载…                      条 indeterminate
+3s                下载中（20%）（点击暂停）       条 20%（4.8 MB / 24.0 MB，从头下）
```

截图随本轮卡片发出（预览服务由 `sandbox/preview/index.ts` 起，`sandbox/` 是本地忽略目录）。

没有总长度时（假服务不给 `total`，与 GitHub / Gitee 的 chunked 归档一致）：

```
点更新并重启 500ms  准备下载…                      条 indeterminate
+2.5s              下载中（0.6 MB）（点击暂停）      条 indeterminate「已下载 0.6 MB」
+4s                下载中（3.0 MB）（点击暂停）      条 indeterminate「已下载 3.0 MB」
```

**离线全量（排除 `tests/live`）**

```
npx vitest run --exclude "tests/live/**"
Test Files  172 passed (172)
     Tests  1689 passed | 1 skipped (1690)
```

**GitHub 接口实测（2026-12-15，未登录 + Node `fetch`）**

- `GET https://api.github.com/repos/I-linmeng-I/SuperAgent2.0` → 200（仓库存在且公开）。
- `GET .../releases/latest` → 200，`tag_name = v0.78.0`；响应头 `X-RateLimit-Limit: 60`。
- 源码归档 `zipball_url` 200 → 302 到 `codeload.github.com`，外层是 `SuperAgent2.0-0.78.0/` 根目录，
  **响应头没有 `content-length`（`transfer-encoding: chunked`）、`Range` 被忽略** —— 下载进度只能按已下载
  MB + 不确定态进度条显示，有总长度时才给百分比。

**Gitee 接口实测（2026-12-15）**

- 仓库 `i-linmeng-i/SuperAgent2.0` 存在且公开；`releases/latest` → 404（没有 Release）。
- Release 的自动源码归档形如 `https://gitee.com/<owner>/<repo>/archive/refs/tags/<tag>.zip`；
  上传的其它附件在 `assets` 里，靠 URL 区分。
- 未登录 60 次/小时；下载会 302 到 `foruda.gitee.com`，**`Range` 被忽略**。

**类型检查**

```
npm run typecheck   # 退出码 0
```

**启动命令**

```
node --import tsx -e "import('./src/update/index.ts').then(...)"
tsx loader ok: function
```

更新器用 `node --import tsx src/index.ts` 拉起新版本，这条已单独验证 loader 可用。

## 未验证 / 环境限制

- **真实 Release 端到端没跑**：GitHub / Gitee 上都没有比本机更新的 Release（最新 `v0.78.0` = 本机版本），
  下载与安装这段用的是假 `fetch`（两个源的响应与源码归档根目录都模拟了）。
- **真实换机更新没跑**：覆盖运行中文件、退出进程、探活这一段由单元测试的假进程控制覆盖。
- `npm test` 会带上 `tests/live`，其中 3 个文件要读 `data/config.json`；worktree 里没有这份配置，
  报 `ConfigNotInitializedError`。与本改动无关，离线全量已单独跑绿。

