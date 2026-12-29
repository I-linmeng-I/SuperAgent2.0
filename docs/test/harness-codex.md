# Codex 接入实测

状态：已验证（CLI 边界 + SDK 接入全量实测完成；适配器未写）。

探针：

- `tests/live/codex-probe.ts` —— 第 0 步，CLI 边界（本文第 1–4 节）。该脚本已通过 `npx tsc --noEmit`，但**整体运行未执行**（环境权限审查拦截了 `npx tsx`）；第 1–4 节的每个结果均由等价的手工单例命令取得，参数与脚本一致。
- `tests/live/codex-sdk-probe.ts` —— 第 1 步，SDK 接入，CS-01..CS-10（本文第 5–6 节）。**真实整体运行**，报告落在 `tests/live/logs/codex-sdk-probe-*.json`。

记录时间：2026-12-08。

`@openai/codex-sdk` **已安装**（`^0.174.0`）。第 0 步的 CLI 结论在 SDK 路径下全部复现成立：SDK 就是同一 CLI 的封装，`thread.run()` / `runStreamed()` 每次 spawn 一个 `codex exec --experimental-json` 子进程。

## 1. 环境

| 项 | 值 |
| --- | --- |
| OS | Windows 11 |
| CLI（推荐） | `codex-cli 0.174.0-alpha.17`（商店版，不在 `PATH`；与 SDK `^0.174.0` 版本对齐） |
| CLI 路径（推荐） | `C:\Program Files\WindowsApps\OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0\app\resources\codex.exe` |
| CLI（备选） | `codex-cli 0.165.0-alpha.1.2`，路径 `C:\Users\linmeng\.codex\plugins\.plugin-appserver\codex.exe` |
| Node | v24.13.0 |
| 鉴权 | 复用 `~/.codex/auth.json`（ChatGPT 登录）；未使用 API key |

`C:\Program Files\WindowsApps` 不可枚举（`EPERM`），CLI 路径必须显式给出。

## 2. 用例与实测结果

| 用例 | 内容 | 结果 |
| --- | --- | --- |
| CX-01 | 冷启动耗时与 `--json` 事件流 | 已验证 |
| CX-02 | `--ignore-user-config` 的副作用（反向用例） | 已验证 |
| CX-03 | `exec resume` 上下文保真 | 已验证 |
| CX-04 | read-only 是否硬边界 | 已验证 |
| CX-05 | workspace-write 能否落盘 | 已验证 |
| CX-06 | `--output-schema` 原生结构化输出 | 已验证 |
| CX-07 | MCP 清单枚举 | 部分完成（仅确认 CLI 有该子命令） |
| CX-08 | 保留沙箱时能否去掉 MCP | 已验证（不能） |

### App Server 工具隔离探针（2026-12-29）

本机真实 CLI，模型端为回环 HTTP 接收器，返回合成完成事件。检查请求工具数量、输出格式和输入项数，不测模型遵循度或订阅额度。

- `exec`：关闭 `default_mode_request_user_input` 后，两轮仍声明 `request_user_input`。
- 项目版 `0.174.0`：仅传 `isolatedDynamicTools: true`、`dynamicTools: []` 和临时会话等参数，实际得到 `wire 28 json_schema 4`、`wire 28 json_schema 5`，不能以参数被接受为依据。
- 系统版 `0.180.0`：启用实验协议，`thread/start` 指定 `ephemeral: true`、`isolatedDynamicTools: true`、显式 `baseInstructions` 和 `developerInstructions`，`dynamicTools`、`environments`、`selectedCapabilityRoots` 均为空数组。同一进程同一线程连续两次 `turn/start`，得到 `wire 0 json_schema 3`、`wire 0 json_schema 4`。改为持久线程返回 `explicit isolation or a fixed dynamic tool catalog requires a fresh ephemeral thread`。

两版参数不同，不据此断言最低支持版本。协议提供账号与线程恢复接口；未实测订阅推理和跨进程恢复。未迁移生产路径。

### CX-01 冷启动与事件流

命令要点：`exec --json --skip-git-repo-check --sandbox read-only --config approval_policy="never" -C <tmp> "只回复 OK。"`

- 耗时 **36 087 ms**（含用户 home 的 MCP 启动等待与 14–30k 上下文注入）。
- 事件序列：`thread.started`（带 `thread_id`）→ `turn.started` → `item.started`/`item.completed` → `turn.completed`。
- `turn.completed.usage` 字段齐全：`input_tokens`、`cached_input_tokens`、`cache_write_input_tokens`、`output_tokens`、`reasoning_output_tokens`。
- 命令类事件 `item.type = "command_execution"`，字段：`command`、`aggregated_output`、`exit_code`、`status`（`in_progress` / `completed` / `failed`）。

### CX-02 `--ignore-user-config` 会破坏 Windows 沙箱（反向用例）

| 组合 | 命令执行结果 |
| --- | --- |
| 保留用户 config | `command_execution` 正常，`exit_code=0` |
| `--ignore-user-config` | 一律 `blocked by policy`，仅读命令也拦 |

原因：用户 `config.toml` 的 `[windows] sandbox = "elevated"` 被一起丢掉，Windows 上没有可用沙箱实现。

**结论：不能把 `--ignore-user-config` 当作 home 隔离手段。** 隔离必须走独立 `CODEX_HOME` + 自带 `config.toml`，并显式提供凭证。

### CX-03 `exec resume` 上下文保真

- 第一轮 `thread_id=01a25529-b71f-75e0-ad01-735026c405dd`，记住 `BLUE-WHALE-77`。
- 第二轮 `exec ... resume <id> "刚才的暗号是什么？"` 返回 `BLUE-WHALE-77`，`thread.started` 回显同一 `thread_id`。
- `resume` 的沙箱/目录参数必须放在 `resume` **之前**；放在 `SESSION_ID` 之后会报 `unexpected argument`。

### CX-04 read-only 是硬边界

命令要点：`--sandbox read-only` + `approval_policy="never"`，要求改写 `seed.txt`。

- `command_execution` 实际执行，`exit_code=1`。
- 输出：`Set-Content: Access to the path '...\seed.txt' is denied.`
- 文件内容保持 `READONLY_ORIGINAL` 未变。

**结论：写入被文件系统拒绝，不依赖审批拒绝。** 包工头"不可写"由 OS 保证。

### CX-05 workspace-write 可落盘

命令要点：`--sandbox workspace-write` + `approval_policy="never"`，要求改写 `seed.txt`。

- `command_execution` `exit_code=0`，回读输出 `HELLO_WRITE_OK`。
- 磁盘内容确认为 `HELLO_WRITE_OK`。

### CX-06 原生结构化输出

命令要点：`--output-schema <schema.json>`，schema 约束 `{answer: number}`。

- 最终消息为纯 JSON `{"answer":42}`，无代码围栏。
- 不需要 `json-repair.ts` 兜底（仍可保留作为失败路径）。

### CX-07 MCP 枚举

- `codex mcp list --json` 子命令存在，可替代 `listMcpServers()`。
- 实际输出结构未验证（两次调用均被环境权限审查拦下，不是 CLI 报错）。

### CX-08 无法在保留沙箱的前提下去掉 MCP

命令要点：`--config 'mcp_servers={}'` + 保留用户 config + read-only。

- `unityMCP` **仍被加载**，仍报 `MCP server unavailable ... startup still pending`。
- 输入 token 15 493，与未加该参数时同量级。

**结论：`mcp_servers={}` 覆盖不掉用户在 `config.toml` 里定义的 server。** 在 Windows 上，"保留沙箱"与"不注入 MCP"不能同时靠命令行成立——`--ignore-user-config` 能去 MCP 但会连沙箱一起丢掉（CX-02）。要同时满足，必须给 Codex 独立 `CODEX_HOME`（只写 `[windows] sandbox = "elevated"`，不写 `mcp_servers` 与 `hooks.json`）。

## 3. 本次实测暴露的成本问题

| 现象 | 数值 |
| --- | --- |
| 最小对话的输入 token | 13 440 – 31 206 |
| 其中缓存命中 | 0 – 27 520 |
| 用户 home 的 `hooks.json` 被加载 | 是（`clamping SessionEnd hook timeout to 3s`） |
| 用户 home 的 MCP（`unityMCP`）被加载 | 是（启动超时仅 WARN，不阻塞回合） |
| 单次最小对话耗时 | 36 s 起 |

`--ignore-user-config` 不会关掉 `hooks.json`；hooks 走 `--dangerously-bypass-hook-trust` 之外无法在命令行关闭。

## 4. 第 0 步结论

接入 Codex 的可行参数组合：

```
codex exec --json --skip-git-repo-check
  --sandbox <read-only|workspace-write>
  --config approval_policy="never"
  -C <workdir>
```

- 会话续接用 `exec resume <thread_id>`，`thread_id` 取自 `thread.started`。
- 删除会话（`deleteSession`）：删除 `CODEX_HOME/sessions` 下对应 rollout 文件，需实测确认命名规则。
- 回退：按既定方案用 `src/git/snapshot.ts`，不依赖 Harness。

## 5. 第 1 步：SDK 接入实测

探针：`tests/live/codex-sdk-probe.ts`。

```
npx tsx tests/live/codex-sdk-probe.ts              # 全部 CS-01..CS-10
npx tsx tests/live/codex-sdk-probe.ts CS-02 CS-05  # 指定用例
CODEX_PROBE_MODEL=gpt-5.6-luna                     # 覆盖模型
CODEX_CLI=<path>                                   # 覆盖二进制
```

报告写到 `tests/live/logs/codex-sdk-probe-<ISO>.json`。

### 5.1 用例结果（双版本）

| 用例 | 0.165 appserver | 0.174 商店版 | 关键观测 |
| --- | --- | --- | --- |
| CS-01 默认 home 冒烟 | PASS 56 853 ms | PASS 28 790 ms | `errorItems` 3 条 |
| CS-02 隔离 home | PASS 45 201 ms | PASS 48 061 ms | `errorItems` 0 条 |
| CS-03 缺 auth（反向） | PASS 90 012 ms | PASS 82 117 ms | 401 + 6 次 websocket 重试 |
| CS-04 `config.mcp_servers={}` | PASS 40 306 ms | PASS 24 241 ms | turn 不受影响 |
| CS-05 `resumeThread` | PASS 90 647 ms | PASS 113 946 ms | `answer = BLUE-WHALE-77` |
| CS-06 并发两 thread | PASS 64 113 ms | PASS 44 900 ms | `threadIdsDiffer = true` |
| CS-07 `AbortSignal` | PASS 5 019 ms | PASS 5 024 ms | `AbortError`，text 空 |
| CS-08 `outputSchema` | PASS 39 098 ms | PASS 31 107 ms | 原生 JSON，无围栏 |
| CS-09 `turn.failed` 形状 | PASS 37 465 ms | PASS 26 821 ms | `error` + `turn.failed` |
| CS-10 `workspace-write` | PASS 63 038 ms | PASS 50 907 ms | `fileExists = true` |

两次汇总均为 `10 例，PASS 10，FAIL 0`：

- 0.174：`tests/live/logs/codex-sdk-probe-2026-12-08T16-24-07-427Z.json`
- 0.165：`16-04-16-399Z`（CS-01）、`16-03-04-920Z`（CS-02）、`16-08-24-137Z`（CS-03/04/05）、`16-11-21-317Z`（CS-06..CS-10）

耗时波动大（CS-02 单例 23 335 ms vs 全量跑 48 061 ms），**只取量级，不写死性能结论**。

### 5.2 模型可用性（唯一硬阻塞）

`threadOptions.model` 与 CLI `-m` 等价。默认模型 `gpt-6.1-sol` 被拒：

```
The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.
```

8 个模型实测：

| 模型 | 0.165 | 0.174 |
| --- | --- | --- |
| `gpt-6.1-sol`（内置默认） | ❌ 50 142 ms | ❌ 31 379 ms |
| `gpt-6.1-terra` | ❌ 28 247 ms | 目录无 |
| `gpt-6-sol` | ❌ 28 243 ms | 目录无 |
| `gpt-6-astra` | ❌ 35 996 ms | 目录无 |
| `gpt-5.6-sol` | ❌ 37 646 ms | 目录无 |
| `gpt-5.5` | ❌ 77 497 ms | 目录无 |
| **`gpt-6-luna`** | ✅ 多例 | ✅ 多例 |
| **`gpt-5.6-luna`** | ✅ 57 630 ms | ✅ 44 619 ms |

**规律：只有 `-luna` 可用。** 同隔离 home，`gpt-6-luna` 23 335 ms vs `gpt-5.6-luna` 44 619 ms → 默认取 `gpt-6-luna`。

`codex debug models` 两版本行为不同：

- 0.165 输出 745 520 字节、裸数组 12 条，**全量内置目录、不按账号过滤**（`gpt-6.1-sol` 仍 `visibility: list`）。
- 0.174 输出 262 945 字节、`{ models: [...] }` 5 条，**按账号过滤**；`visibility: list` 的正是 `gpt-6-luna`、`gpt-5.6-luna` —— 与实测可用集合完全一致。

### 5.3 `codex doctor` 与网络

- `auth is configured` / `stored auth mode chatgpt` / 存储 ChatGPT token。
- `websocket connected (HTTP 101 Switching Protocols)`、ChatGPT 推理地址 `HTTP 405`（可达）。
- `proxy env vars present`、`respect system proxy disabled` → **codex 只读环境变量，不读 Windows 系统代理**，SDK 子进程须显式注入 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` 与 `NO_PROXY=127.0.0.1,localhost,::1`（否则本地回环被代理吞掉）。
- `install method other`、`managed by npm: no` → 生产必须 `codexPathOverride`。

### 5.4 默认 home vs 隔离 home

隔离 `CODEX_HOME` 只放 `auth.json` + 极简 `config.toml`：

| 指标 | CS-01 默认 home | CS-02 隔离 home |
| --- | --- | --- |
| `errorItems` | 3 条 | 0 条 |
| 0.165 input token | 15 817 | 13 325 |
| 0.174 input token | 15 020 / 15 122 | 12 957 / 12 958 |

3 条噪音两版本一致：`features.rmcp_client is ignored` ×2、`clamping SessionEnd hook timeout to 3s`。隔离后稳定省 ~2 000–2 800 input token。

两个额外约束：

- 隔离 home 放 `%TEMP%` 会报 `WARNING: could not create PATH aliases: Refusing to create helper binaries under temporary dir`（两版本均复现）→ **必须放非 temp 稳定目录**。
- 复制 `auth.json` 会带入账号级远程 MCP（`https://chatgpt.com/backend-api/ps/mcp`），`features list` 无 `rmcp` 开关可关；`config.mcp_servers={}`（CS-04）也无法消除。

### 5.5 各用例结论

- **CS-03**：缺凭证时不是快速失败，而是 401 → websocket 回退 HTTPS → 重试 6 次，82–90 s 才失败。**接入层必须自带超时 / `AbortSignal`。**
- **CS-04**：隔离 home 的 `config.toml` 本来就没有 `mcp_servers`，该参数是 no-op（12 956 vs 12 957 token）。**只能证明它被接受、不破坏 turn；降 token 效果未验证。**
- **CS-05**：`resumeThread(threadId)` 上下文保真，`BLUE-WHALE-77` 正确复述。
- **CS-06**：两个 thread 并发、`threadId` 互异、互不串话；每次 `run()` 都是独立子进程。
- **CS-07**：`signal` 直接传给 `spawn`，abort 后 5 s 内抛 `AbortError`。
- **CS-08**：`outputSchema` 走 `--output-schema <file>`，返回原生 JSON，无需 `json-repair.ts`。
- **CS-09**：失败形状固定 `turn.started` → 顶层 `{"type":"error"}` → `turn.failed`，CLI `exit=1`；SDK 不给结构化错误类型，只能解析事件。
- **CS-10**：`sandboxMode: 'workspace-write'` 可真实落盘。
- **探针临时目录**：`createdDirs` + `finally(rm)` 已实测生效（`CS-02` 跑前 `codex-sdk-*` 计数 0、跑后 0，用例仍 PASS），单文件 `tsc` `EXIT=0`。

## 6. 接入结论

`src/harness/` 接线清单：

1. **模型**：显式 `model: 'gpt-6-luna'`，备选 `gpt-5.6-luna`。不显式指定就走内置默认 `gpt-6.1-sol`，必失败。
2. **二进制**：`codexPathOverride` 指向 `C:\Program Files\WindowsApps\OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0\app\resources\codex.exe`（0.174，与 SDK 版本对齐）。`WindowsApps` 不可枚举，路径须写死；商店升级后目录名变化会失效，届时换 `CODEX_CLI`。
3. **home 隔离**：`env.CODEX_HOME` 指向非 temp 稳定目录，自建极简 `config.toml` 且**必须带 `[windows] sandbox = "elevated"`**（否则 Windows 命令一律 `blocked by policy`，见 CX-02），凭证复制 `auth.json`（已实测可行）。
4. **env 整体替换**：SDK 传 `env` 时不与 `process.env` 合并（`Object.assign(env, envOverride)`），必须手动带上 `PATH`、`SystemRoot`、`TEMP` 等，并注入三个代理变量 + `NO_PROXY`。
5. **错误处理**：SDK 无结构化错误类型，靠 `turn.failed` / 顶层 `error` 事件 + 自带超时（缺凭证要 82–90 s 才失败）。
6. **用量**：取 `turn.completed.usage`（`input_tokens` / `cached_input_tokens` / `output_tokens`）。该事件**不含上下文窗口**，窗口另从 `codex debug models` 的 `context_window` 自动补齐（建会话前取一次并缓存，见 `client.ts` 的 `contextWindowFor`）；用户手填的 `contextLength` 优先。
7. **会话**：一 turn 一子进程；并发用多个 `Thread` 实例（CS-06 已证）；续接用 `codex.resumeThread(threadId, options)`。
8. **结构化输出**：用 `turnOptions.outputSchema`，无需自建 JSON 修复。
9. **取消**：`turnOptions.signal` 直通 `spawn`，abort 即杀子进程。
10. **磁盘清理**：隔离 home 每次失败会话留 `active rollouts`（~105 KB/次），需清理策略。
11. **BYOK 关掉远程压缩 v2**（2026-12-11）：BYOK 走的是内置 `openai` provider（display name `"OpenAI"`），Codex 因此默认启用 Responses 远程压缩（`remote_compaction = "v2"`）；第三方端点不支持该协议，上下文超限即报 `Error running remote compact task: Fatal error: remote compaction v2 expected exactly one compaction output item, got 0 from 2 output items`。修复：在 SDK `CodexOptions.config` 里注册自定义 provider（`name` 非 `"OpenAI"`）并显式 `capabilities.remote_compaction = "unsupported"`，让 Codex 退回本地压缩；ChatGPT 账号态（无 baseUrl）不改。细节见 `src/harness/codex/options.ts` `buildCodexProviderConfig`。

## 7. 未确认项

1. `config.mcp_servers={}` 能否降低 input token（CS-04 场景不可验证）。
2. `codex mcp list --json` 的真实输出结构。
3. `gpt-5.6-terra`、`gpt-reserve`、`codex-auto-review` 未实测。
4. 账号级远程 MCP（rmcp）能否消除，`features list` 无对应开关。
5. 0.165 与 0.174 的完整行为差异未逐项比对；0.174 的 `cached_input_tokens` 高命中（10 880）是否稳定未复现。
6. 删除会话（`deleteSession`）：`CODEX_HOME/sessions` 下 rollout 文件命名规则未确认。
