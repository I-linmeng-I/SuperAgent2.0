# 执行层（harness）全量测试清单

状态：部分完成（Copilot CLI 无订阅 BYOK 免登录 1/1 已验证；其余条目未开始）。

本清单覆盖 `src/harness/` 的测试条目。凡涉及真实外部连接，一律连真实环境，不用 Mock 替代。

---

## 一、Copilot CLI（v0 主力）

环境：`GitHub Copilot CLI 1.0.112`（`copilot --version`），Windows 11 + PowerShell 5.1。

### BYOK-01 无订阅、免登录：环境变量模式

| 项 | 内容 |
| --- | --- |
| 目标 | 证明 Copilot CLI 用 BYOK 环境变量即可运行，**不需要** GitHub 订阅与登录 |
| 依据 | `copilot help providers-env`：「Use these for providers that Copilot can't set up for you yet, and in scripts. **GitHub authentication isn't required.**」 |
| 前置 | `~/.copilot/providers.json` 不存在（实测），故走纯 env 路径，无文件干扰 |
| 命令 | 见下 |
| 状态 | 已验证 |

```powershell
$cfg = Get-Content 'data/config.json' -Raw | ConvertFrom-Json
$env:COPILOT_PROVIDER_BASE_URL = $cfg.providers.teamorouter.baseUrl
$env:COPILOT_PROVIDER_TYPE     = 'openai'
$env:COPILOT_PROVIDER_API_KEY  = $cfg.providers.teamorouter.apiKey
$env:COPILOT_MODEL             = 'deepseek-flash'
copilot --no-auto-update -p "reply with exactly: OK"
```

真实输出（2026-11-23）：

```
BASE_URL=https://api.teamorouter.com/v1 TYPE=openai MODEL=deepseek-flash KEY_LEN=57
OK

Changes    +0 -0
Duration   26s
Tokens     43.8k
Resume     copilot --resume=63cd1f3c-3693-48a4-a6a8-5a46553e04a8
EXIT=0 ELAPSED=29s
```

结论：

1. 返回 `OK`，`EXIT=0`，全程无登录提示、无订阅校验。
2. 单轮空跑 `43.8k` token ⇒ Copilot 侧固定前缀开销约 4 万，按角色切 system 会打掉缓存（见 `AGENTS.md`「执行层约束」）。
3. 环境变量模式**一次运行只认一个 provider**，且会忽略 `providers.json`（官方帮助原文），因此「换 provider = 换子进程」。

### 未开始

| 编号 | 测试项 | 状态 |
| --- | --- | --- |
| `BYOK-02` | `providers.json` + `COPILOT_PROVIDERS_CONFIG` 模式是否同样免登录（若免登录，一个进程可服务多角色，实例池 key 可不含 provider） | 未开始 |
| `BYOK-03` | `contextTokens` → `COPILOT_PROVIDER_MAX_PROMPT_TOKENS` 是否需扣掉输出额度；显式设上限后 token 计数变化 | 未开始 |
| `BYOK-04` | `--no-custom-instructions` 是否真的阻断被接管仓库 `AGENTS.md` / skills 注入 | 未开始 |
| `BYOK-06` | `--session-id` 跨轮复用的历史重发行为与耗时增量 | 未开始 |

### 已验证（能力面）

#### BYOK-05 工具面与插件/MCP 白名单

| 项 | 内容 |
| --- | --- |
| 目标 | 确认能否按名禁用插件，以及隔离能力面是否可行 |
| 状态 | 已验证 |

**实测 1：按名禁用插件（隔离 home 内）**

```
$env:COPILOT_HOME="$env:TEMP\cphome-probe"
copilot plugin disable computer-use
→ Disabled plugin "computer-use".
```

写入 `<home>/settings.json`：

```json
{ "enabledPlugins": { "computer-use": false } }
```

`copilot plugin disable --help` 原文：「**The change is persisted to your configuration and applies to future sessions.**」⇒ **不是 per-run 开关**，直接对用户 home 调用会污染用户配置。

**实测 2：`COPILOT_HOME` 隔离**

| 指标 | 用户真实 home | 隔离空 home |
| --- | --- | --- |
| 结果 | `OK` / `EXIT=0` | `OK` / `EXIT=0` |
| 单轮空跑 token | 43.8k | **13.9k** |
| 耗时 | 26s | **10s** |
| 用户 `~/.copilot/settings.json` | 不存在（未被污染） | — |

隔离 home 下的文件：`installed-plugins.lock`、`settings.json`、`settings.json.lock`、`logs/*`。

结论：

1. **插件不能 per-run 禁用**，`--plugin-dir` 只加不减。
2. **`COPILOT_HOME` 隔离可行**，且 BYOK 在隔离 home 下照常工作。
3. 能力面大小直接决定固定前缀：43.8k → 13.9k（差出约 30k，来自 7 个 MCP server + 插件）。

---

## 一之补、单轮耗时与思考强度（`RS` 实测，2026-11-29）

探针：`npx tsx tests/live/reasoning-probe.ts [unset|none|minimal|low|medium|high]`。
同一句话（`只回答一个字：好`），同一进程内先做一次冷启动发送、再做一次同会话发送。

| 档位 | 冷启动（建会话 + 首轮） | 第二轮（同会话） | 结果 |
| --- | --- | --- | --- |
| 未设 | 72.9 s | **1.4 s** | PASS |
| `none` | 94.4 s | **1.9 s** | PASS |
| `minimal` | 71.3 s | — | PASS |
| `high` | 76.6 s | **1.9 s** | PASS |

结论：

1. **思考强度不是耗时主因**：`none` 与 `high` 在热会话里都是 1.4–1.9 s。慢的是**冷启动**（建会话 + 首轮，70–95 s），来自 SDK 侧会话初始化，与 `reasoningEffort` 无关。
2. **BYOK 接受 `reasoningEffort`**：`none` / `minimal` / `high` 都没有被 provider 拒绝（无 HTTP 4xx）。会话层面同时必须声明 `capabilities.supports.reasoningEffort = true`，否则 SDK 会把这个值丢掉。
3. 所以「一条消息跑几分钟」≈ 每个新会话一次的冷启动成本 × 本轮涉及的会话数（工人 + 审计 `planner` + 记忆归纳）。要降耗时，先看**会话复用**（同任务续跑命中缓存），而不是一味调低思考档位。

### 冷启动 60 s 的真因：一个握手卡住的 MCP server（2026-11-30）

探针：`npx tsx tests/live/coldstart-probe.ts <home> [empty|coding] [discovery|nodiscovery] [real|fake]`。
分段计时（同一进程内，假 provider 避开网络）：

| 阶段 | 耗时 |
| --- | --- |
| `client.start()` | 0.1–0.3 s |
| `createSession()`（真实 `~/.copilot`） | **61–63 s** |
| `createSession()`（空临时 home） | **0.8 s** |
| 新会话首轮 | 7–9 s |
| 同会话第二轮 | 1.4–1.9 s |

⇒ 耗时在 **`createSession` 本身**，且由 home 里的东西决定；与 provider、与 `reasoningEffort` 无关。

逐项删除后二分（同一个 home 副本，只改一处）：

| 改动 | `createSession` |
| --- | --- |
| 原样 | 61.8 s |
| 删 `oaicopilot`（6.2 GB 日志） | 61.8 s |
| 再删 `session-state`（975 个文件） | 61.6 s |
| 清空 `mcp-config.json` | **1.1 s** |

逐个 MCP server 单独启用（其余全部移除）：

| server | `createSession` |
| --- | --- |
| `hindsight` | 1.3 s |
| `github` | 2.9 s |
| `microsoft/markitdown` | 4.9 s |
| `playwright` | 6.0 s |
| `blender` | 6.6 s |
| `comfy` | 6.8 s |
| **`unity`**（`~\.unity\relay\relay_win.exe --mcp`） | **61.4 s** |

结论：**Unity 编辑器没开时，relay 进程起来了但不会完成 MCP 握手，运行时等约 60 s 才放弃。** 每一项自己启动的 MCP server 都有 1–7 s 的固定代价，叠加即 60 s 量级（全部启用时也≈ 61 s，因为 unity 的 60 s 是上界）。

两个关键事实：

1. `enableConfigDiscovery: false` / `mode: "empty"` **拦不住**它 —— MCP 配置不归 config discovery 管。
2. `mcp: { servers: {} }` 也**没用**（实测仍 61.9 s）；只有 `mcp: { disabledServers: ["unity"] }` 生效（**0.73 s**）。

规避：旧做法是在 `data/harness.json` 写 `{ "disabledMcpServers": ["unity"] }`，或把不需要的 server 从 `~/.copilot/mcp-config.json` 里拿掉。

### 现行政策：包工头全禁，工人可选（2026-11-30）

单靠「手动列禁用名」不可靠：用户新装一个会卡住的 server 就会重现 60 秒，而且没有任何提示。
改成按角色定政策，由代码计算禁用补集（`src/harness/mcp.ts` 的 `disabledServersFor`）：

| 角色 | MCP |
| --- | --- |
| `router` / `planner` / `memory` | **全禁**（输入全由交接包注入，不需要工具面） |
| `worker` | 按**本项目** `project.json` 的 `workerMcpServers` 白名单；未设 = 除全局禁用外全开，`[]` = 本项目工人不用 MCP |
| 全部角色 | 额外叠 `data/harness.json` 的 `disabledMcpServers`（全局硬禁） |

按项目而不是全局：unity 项目的工人不需要 blender，C++ 项目可能一个 MCP 都不要 —— `workerMcpServers`
放在 `data/projects/<id>/project.json`，在面板「编辑项目」里勾选（不是设置页）；
只有「全局统一禁用」留在 `data/harness.json`（握手卡死是机器级问题）。

清单来源：启动时向 harness 要一次（`rpc.mcp.discover`，不建会话、无副作用，实测 36 ms），
面板打开设置页时再要一次并刷新缓存 —— 新装 server 不必重启进程。

实测（`npx tsx tests/live/mcp-policy-probe.ts`，同一 home、7 个 server）：

| 角色 | 禁用数 | `createSession` |
| --- | --- | --- |
| `router` | 7 | **553 ms** |
| `planner` | 7 | **304 ms** |
| `memory` | 7 | **312 ms** |
| `worker`（白名单 `github`） | 6 | **491 ms** |

对照：未禁用任何 server 时包工头是 61–63 s。即全禁把包工头的建会话从 1 分钟拉到亚秒级。

#### BYOK-07 上下文用量上报（`session.usage_info`）

| 项 | 内容 |
| --- | --- |
| 目标 | 播报卡「上下文余量」能否拿到真实数字（不按字数估算） |
| 状态 | 已验证（2026-12-08） |
| 探针 | `npx tsx .worktrees/<pid>/<tid>/tests/live/usage-probe.ts`（走生产路径 `buildInference` → `createHarnessClient` → `SessionHandle.send()`） |

真实输出（`deepseek-flash`）：

```
usage={"tokens":1539,"limit":1000000,"messages":3}
卡片行: - 🧠 1.5K/1M 个令牌（已用 <1%，剩 998K）· 还很宽裕
[PASS] CTX-01 执行层上报了真实占用与窗口上限。
```

结论：BYOK 自定义 provider 会上报 `session.usage_info`；上报的 `tokenLimit` 是 provider 侧口径（本例 1M），卡片以它为准。未上报时卡片整节不出现，不编数字。

---

## 二、DeepSeek Harness（后续，不在 v0）

| 编号 | 测试项 | 状态 |
| --- | --- | --- |
| `DSH-01` | `@deepseek-ai/dsh-sdk-client@0.0.1-rc.1` 跑通 `initialize` + 一轮 prompt | 未开始 |
| `DSH-02` | `sdk` profile 的真实 bundle 组成 | 未开始 |
| `DSH-03` | `cordis.patch.yml` 按 `id` 禁用插件的字段名 | 未开始 |
