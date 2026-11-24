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

## 二、DeepSeek Harness（后续，不在 v0）

| 编号 | 测试项 | 状态 |
| --- | --- | --- |
| `DSH-01` | `@deepseek-ai/dsh-sdk-client@0.0.1-rc.1` 跑通 `initialize` + 一轮 prompt | 未开始 |
| `DSH-02` | `sdk` profile 的真实 bundle 组成 | 未开始 |
| `DSH-03` | `cordis.patch.yml` 按 `id` 禁用插件的字段名 | 未开始 |
