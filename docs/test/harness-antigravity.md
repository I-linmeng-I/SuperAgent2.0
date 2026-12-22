# Antigravity 接入实测

状态：**已完成、已验证**（2026-12-22，Antigravity CLI `1.6.2` + Windows 11；离线 28 用例全绿 + 真机 4 条 live 全绿）。

适配器：`src/harness/antigravity/`（8 文件）。能力面对照见 [harness-capabilities.md](../harness-capabilities.md) §7，踩坑见 [harness-adapter-pitfalls.md](../harness-adapter-pitfalls.md) §9。

## 1. 环境

| 项 | 值 |
| --- | --- |
| OS | Windows 11 |
| CLI | `agy` 1.6.2（安装脚本 `https://antigravity.google/cli/install.ps1`） |
| CLI 路径 | `C:\Users\linmeng\AppData\Local\agy\bin\agy.exe`（已加入用户 PATH） |
| Node | v24.13.0 |
| 鉴权 | `agy login --status` → 已登录（Google OAuth，复用系统凭据）；免费档 `Antigravity Starter Quota` |
| 账号可用模型（`agy models`） | `gemini-helium-{low,medium,high,xhigh}`、`gemini-4-hydrogen-{low,medium,high,xhigh}`；ACP `usage_update.size = 1048576` |

定位优先级：`ANTIGRAVITY_CLI_PATH` / `AGY_CLI_PATH` > `%LOCALAPPDATA%\agy\bin\agy.exe`（非 Windows：`~/.local/bin/agy`）> PATH 兜底。

## 2. 接入方式（已落地，双线）

| 角色 | mode | 线 | 系统提示词通道（真 system，不混 user） | 结构化输出 | 回退 |
| --- | --- | --- | --- | --- | --- |
| router / planner / memory | `empty` | headless（`agy --input-format stream-json --output-format stream-json`） | 自定义 agent 正文：`replace` → `excludeDefaultComponents: true`；`append` → `false`；写在 `<cwd>/.agents/agents/<name>/agent.md` | 原生 `--json-schema`（需 `tools: ["finish"]`） | 无（空点集；`discardPlannerRound` 降级保留历史） |
| worker | `coding-agent` | ACP（`agy acp --gemini-dir <隔离目录>`） | `session/new` 的 `_meta.antigravity.systemPrompt.append`（字符串） | 无原生 schema（`tryParseStructuredText` 兜底） | `session/fork` + `_meta.jetbrains.air.fork.messageId`；`session/load` 回放历史重建回退点 |

## 3. 测试清单与实测结果

### 3.1 离线用例（fake CLI / fake ACP server）

命令：`npx vitest run tests/harness/antigravity`

结果（2026-12-22 实跑）：**4 文件 / 28 用例全部通过**。

| 文件 | 用例 | 覆盖 | 结果 |
| --- | --- | --- | --- |
| `tests/harness/antigravity/options-and-errors.test.ts` | 14 | 模型 slug 拆分、思考档映射（`none`/`minimal` → `low`）、headless agent 定义（`tools: ["finish"]` + `replace`/`append`）、ACP `systemPrompt.append` meta、工具白名单与工具名/摘要映射、`agy models` 解析、`request_permission` allow/deny 选择、错误分类与 ENOENT 提示 | 已验证 |
| `tests/harness/antigravity/locate.test.ts` | 4 | 环境变量优先、Windows / 非 Windows 默认目录、PATH 兜底、安装提示 | 已验证 |
| `tests/harness/antigravity/headless-client.test.ts` | 4 | 写入自定义 agent（系统指令）、结构化输出、模型/思考档参数、映射落盘、新进程 `resumeSession` 带 `--conversation`、abort / timeout / watchdog、`agy models`、`deleteSession` 清理、ENOENT | 已验证 |
| `tests/harness/antigravity/acp-client.test.ts` | 6 | `_meta.antigravity.systemPrompt.append`、`session/set_config_option` 模型/思考档、工具与用量事件归一化、权限请求 allow-all / deny、`session/fork` 排除式回退（首轮建空会话）、`session/load` 重建回退点、复述短轮只读 agent（隔离 `--gemini-dir`）、abort/timeout/watchdog、释放目录 / 删除会话 / ENOENT | 已验证 |

### 3.2 真机 live 用例（真实 `agy` CLI 1.6.2 + 已登录账号）

命令：`npx vitest run tests/live/antigravity-live.test.ts`

结果（2026-12-22 实跑）：**1 文件 / 4 用例全部通过，耗时 100.07s**。

| 用例 | 内容 | 结果 |
| --- | --- | --- |
| LIVE-AGY-01 | headless 零工具：`replace` 系统提示词注入（模型回出 `AGY_SYS_TOKEN_731`）、`hasCommandTool=false`、原生 `--json-schema` 返回 `structured_output`、`listRewindPoints` 为空 | 已验证（12.2s） |
| LIVE-AGY-02 | headless `append` 系统提示词（回出 `AGY_APPEND_TOKEN_852`）；第 1 轮记 `MANGO_77`，第 2 轮换 schema（进程重启 + `--conversation` 续接）仍答出 `MANGO_77` | 已验证（27.8s） |
| LIVE-AGY-03/04 | worker ACP（allow-all）：真实读 `hello.txt` 得到内容 + 系统提示词 `WORKER_SYS_TOKEN_555`；有 `tool-call` 事件；`contextUsage` 有真实 tokens 与窗口（1048576）；两轮后 `rewind` 回到第 2 轮之前 → 再问时 `APPLE_42` 消失、回答 `UNKNOWN` | 已验证（31.4s） |
| LIVE-AGY-05 | 复述短轮只读白名单（`view/glob/grep`）：读到 `RESTATE_LIVE_CONTENT_88` + 系统提示词 `RESTATE_SYS_TOKEN_999`；无 `bash` / shell 工具调用（只读 agent 生效） | 已验证（23.4s） |

### 3.3 手工边界探针（2026-12-22，CLI 1.6.2 原始记录）

- `agy -p "Reply with exactly: OK" --output-format json` → `status: SUCCESS`、`conversation_id`、`usage`（12.5k input）。
- `agy -p ... --conversation <id>` 第二轮记住上一轮（`num_turns: 2`，`cache_read_tokens: 10323`）。
- `agy -p ... --json-schema schema.json --output-format json` → `structured_output: {"count":3,"word":"hello"}`；**自定义 agent `tools: []` 时报「没有 finish 工具」，给 `tools: ["finish"]` 后正常**。
- `--model gemini-helium-high --effort low` → 冲突报错；`--model gemini-helium --effort low` 正常；`--effort none` 对该模型非法。
- `--input-format stream-json --output-format stream-json` 常驻进程：一轮 `init`，每轮 `result`；两轮 `structured_output` 均正常；`--conversation <id>` 跨进程恢复历史；prompt 走 stdin，不受 Windows 32k 命令行限制。
- `agy acp` 实测（JSON-RPC）：`initialize` 返回 `loadSession` + `sessionCapabilities: { resume, close, load, list, fork }` + `_meta.antigravity.systemPrompt.append` 能力；`session/new` 返回 8 个模型 slug、模式、配置项；`session/prompt` 流式 `tool_call` / `tool_call_update`（`rawOutput.{output,exit_code}`）/ `usage_update`（`used` + `size=1048576`）；`session/set_config_option`（model / thought_level）生效；`session/cancel` 让 prompt 返回 `{stopReason:'cancelled'}`。
- 系统提示词：`session/new` 的 `_meta.antigravity.systemPrompt.append` 字符串 → 模型复述注入 token；`session/load` 续接后仍复述（无需重复传）。
- 按轮 fork：`session/fork` 传 `_meta.jetbrains.air.fork.messageId`（嵌套；扁平 key / 顶层 `messageId` 被忽略）→ 保留到该 message 所在轮之后（3 轮 fork 到第 2 轮 → 历史剩 2 轮）；`session/load` 回放历史的 `agent_message_chunk.messageId` 为 `step-3` / `step-5`。
- 权限请求：越界写文件触发 `session/request_permission`（`options: ["allow:allow_once","deny:reject_once"]`）；`--dangerously-skip-permissions` 直接放行（适配器改由客户端反向请求按 `permissionMode` 裁决）。
- 零工具自定义 agent（`--gemini-dir <隔离>` + `--agent zero`）：模型明确无工具、无法读文件；工具白名单 agent（`["view_file","grep_search","find_by_name"]`）能读文件、不能执行命令。
- 会话存储：`~/.gemini/antigravity-cli/conversations/<id>.db`（SQLite + protobuf blob）；`agy conversations clean <id> --yes` 可删；`agy conversations list` 可枚举。

## 4. 已知限制

- **headless 无按轮回退**：没有 fork / 截断接口；`listRewindPoints` 如实返回空点集，planner 失败重打时 `discardPlannerRound` 走降级路径（保留历史继续重试）。
- **ACP 只支持 append 系统提示词**：`_meta.antigravity.systemPrompt` 只提供 `append`；`replace` 语义仅 headless 线支持（planner 走 headless，不受影响）。
- **两处 `_meta` 属 CLI 非标准扩展**（`_meta.antigravity.systemPrompt`、`_meta.jetbrains.air.fork`）：CLI 自动更新后需回归 live 用例。
- **只支持软件订阅**：`agy` 自身登录态（Google 账号）或环境里的 Gemini API key；不接入任意 OpenAI / Anthropic BYOK。免费档只有 Gemini Helium / Hydrogen。
- **MCP 隔离**：适配器以 `mcpServers: []` + 隔离 `--gemini-dir` 运行，不挂用户全局 MCP；`listMcpServers()` 返回 `[]`（同 Codex 隔离策略）。
- **headless 不上报 `contextUsage`**：`result.usage` 是会话累计值且不含窗口，按「不估算」约定留空；ACP 线有 `usage_update.used/size`。
- 探针 / live 运行产生的 CLI 会话由 `deleteSession`（`agy conversations clean`）清理。
