# Antigravity 接入实测

状态：**已完成、已验证**（2026-12-22，Antigravity CLI `1.6.2` + Windows 11；离线 30 用例全绿 + 真机 5 条 live 全绿）。

适配器：`src/harness/antigravity/`（9 文件）。能力面对照见 [harness-capabilities.md](../harness-capabilities.md) §7，踩坑见 [harness-adapter-pitfalls.md](../harness-adapter-pitfalls.md) §9。

## 1. 环境

| 项 | 值 |
| --- | --- |
| OS | Windows 11 |
| CLI | `agy` 1.6.2（安装脚本 `https://antigravity.google/cli/install.ps1`） |
| CLI 路径 | `C:\Users\linmeng\AppData\Local\agy\bin\agy.exe`（已加入用户 PATH） |
| Node | v24.13.0 |
| 鉴权 | `agy login --status` → 已登录（Google OAuth，复用系统凭据）；免费档 `Antigravity Starter Quota` |
| 账号可用模型（`agy models`） | 默认端点：`gemini-helium-{low,medium,high,xhigh}`、`gemini-4-hydrogen-{low,medium,high,xhigh}`（8 个）；ACP `usage_update.size = 1048576` |
| 本机自定义模型插件代理 | `http://127.0.0.1:50999`（Antigravity App `app.asar` 的 `dist/modelPatch`，`antigravity-proxy.json` `requiredPort: 50999`）；在跑时 `agy models` / ACP 走 `CLOUD_CODE_URL` / `--cloud_code_endpoint`，额外列出 `custom-gpt-4o`、`custom-claude-3-5-sonnet-latest`、`custom-llama3`（共 11 个模型） |

定位优先级：`ANTIGRAVITY_CLI_PATH` / `AGY_CLI_PATH` > `%LOCALAPPDATA%\agy\bin\agy.exe`（非 Windows：`~/.local/bin/agy`）> PATH 兜底。

## 2. 接入方式（已落地：全部角色走 ACP）

**全部角色走 ACP**（`agy acp --gemini-dir <baseDirectory>/antigravity-home/gemini`，stdio JSON-RPC 2.0 NDJSON）。**不采用 headless**：headless 无 fork / 截断接口，planner 失败重打无法摘除出错轮次（按轮回退是硬要求）。

**自定义模型（本机插件代理）**：启动会话 / 拉订阅列表前先快速探活 `127.0.0.1:50999`（`GET /GetAvailableModels` 立即回 400 `Missing ls parameter`，1.5s 超时；再尽力拉一次目录，2s 超时）；代理在跑时 `agy models` 注入 `CLOUD_CODE_URL`、`agy acp` 追加 `--cloud_code_endpoint`，ACP `availableModels` / `configOptions.model` 就包含 `custom-gpt-4o` / `custom-claude-3-5-sonnet-latest` / `custom-llama3`，可用 `session/set_config_option(model, 'custom-gpt-4o')` 选中；代理不在时回退默认端点只列 8 个内置模型。自定义模型不接受 `thought_level`（适配器对 `custom-*` 不拆后缀、不设思考档）。

| 角色 | 工具面 | 系统提示词通道（真 system，不混 user） | 结构化输出 | 按轮回退 |
| --- | --- | --- | --- | --- |
| router / planner / memory（`mode: empty`） | 自定义 agent `tools: []`（严格零工作区工具）；`replace`（planner / charter）→ `excludeDefaultComponents: true`，`append`（router / memory）→ `false` | 隔离 `--gemini-dir` 下 `config/agents/<name>/agent.md` 正文 | 角色提示词约束 JSON + `tryParseStructuredText`；失败附 rawText 走 `json-repair` | `session/fork` + `session/load` 重建回退点（可用） |
| worker（`mode: coding-agent`） | 默认 agent 全工具；`availableTools` 白名单（复述短轮 `view/glob/grep` 或 project.json `tools`）→ 自定义 agent 映射工具 | 默认 agent：`session/new` 的 `_meta.antigravity.systemPrompt.append`（字符串）；白名单 agent：agent 正文 | 无原生 schema（`tryParseStructuredText` 兜底） | 同上（实测回退后事实消失） |

## 3. 测试清单与实测结果

### 3.1 离线用例（fake ACP server）

命令：`npx vitest run tests/harness/antigravity`

结果（2026-12-22 实跑）：**3 文件 / 30 用例全部通过**。

| 文件 | 用例 | 覆盖 | 结果 |
| --- | --- | --- | --- |
| `tests/harness/antigravity/options-and-errors.test.ts` | 17 | 模型 slug 拆分、思考档映射（`none`/`minimal` → `low`）、`custom-*` 自定义模型不拆思考档 / 不带 effort / 不设档位、零工具 / 白名单自定义 agent 定义（`tools: []`、`replace`/`append` → `excludeDefaultComponents`）、`_meta.antigravity.systemPrompt` meta、工具名/摘要映射、`agy models` 解析（含自定义模型显示名）、代理目录解析（跳过空 slug）、代理探测未运行 / 非法地址返回 `undefined`、`request_permission` allow/deny 选择、错误分类与 ENOENT 提示 | 已验证 |
| `tests/harness/antigravity/locate.test.ts` | 4 | 环境变量优先、Windows / 非 Windows 默认目录、PATH 兜底、安装提示 | 已验证 |
| `tests/harness/antigravity/acp-client.test.ts` | 9 | `_meta.antigravity.systemPrompt.append`、`session/set_config_option` 模型/思考档、工具与用量事件归一化、权限请求 allow-all / deny、`session/fork` 排除式回退（首轮建空会话）、`session/load` 重建回退点、复述短轮只读 agent、**零工具 manager（replace）走 ACP + 结构化输出 + 按轮回退**、**零工具 manager（append）resume 后重建回退点并回退**、abort/timeout/watchdog、释放目录 / 删除会话 / ENOENT、**本机插件代理探测成功（注入）→ `CLOUD_CODE_URL` / `--cloud_code_endpoint` / 自定义模型可选且不设 thought_level；代理失效回退默认端点并报 `model-not-found` 提示** | 已验证 |

### 3.2 真机 live 用例（真实 `agy` CLI 1.6.2 + 已登录账号）

命令：`npx vitest run tests/live/antigravity-live.test.ts`

结果（2026-12-22 实跑）：**1 文件 / 5 用例全部通过，耗时 129.09s**（本机插件代理在跑，5 条均经代理端点）。

| 用例 | 内容 | 结果 |
| --- | --- | --- |
| LIVE-AGY-01 | manager（零工具，`mode: empty`）走 ACP：`replace` 系统提示词注入（模型回出 `AGY_SYS_TOKEN_731`）、`hasCommandTool=false`、无工具调用事件、结构化输出解析成功、`listRewindPoints` 有 1 个回退点 | 已验证（16.2s） |
| LIVE-AGY-02 | manager（零工具，`append`）走 ACP：系统提示词回出 `AGY_APPEND_TOKEN_852`；第 1 轮记 `MANGO_77`、第 2 轮答 `MANGO_77`；`rewind` 退掉第 2 轮（`session/fork`，新 sessionId）后再问 → 仍答出 `MANGO_77` 且系统提示词仍为 `AGY_APPEND_TOKEN_852` | 已验证（29.7s） |
| LIVE-AGY-03/04 | worker ACP（allow-all）：真实读 `hello.txt` 得到内容 + 系统提示词 `WORKER_SYS_TOKEN_555`；有 `tool-call` 事件；`contextUsage` 有真实 tokens 与窗口（1048576）；两轮后 `rewind` 回到第 2 轮之前 → 再问时 `APPLE_42` 消失、回答 `UNKNOWN` | 已验证（45.0s） |
| LIVE-AGY-05 | 复述短轮只读白名单（`view/glob/grep`）：读到 `RESTATE_LIVE_CONTENT_88` + 系统提示词 `RESTATE_SYS_TOKEN_999`；无 `bash` / shell 工具调用（只读 agent 生效） | 已验证（16.9s） |
| LIVE-AGY-06 | 本机自定义模型插件代理在跑：`listSubscriptionModels` 含 `custom-gpt-4o`（GPT-4o (OpenAI via Proxy)）/ `custom-claude-3-5-sonnet-latest`（Claude 3.5 Sonnet (Anthropic via Proxy)）/ `custom-llama3`（Llama 3 (Local Ollama)）；ACP 选中 `custom-gpt-4o` 成功且可建会话 / 列回退点；内置模型经同一代理端点跑通一轮回出 `AGY_PROXY_OK` | 已验证（19.6s） |

### 3.3 手工边界探针（2026-12-22，CLI 1.6.2 原始记录）

- `agy -p "Reply with exactly: OK" --output-format json` → `status: SUCCESS`、`conversation_id`、`usage`（12.5k input）。
- `agy acp` 实测（JSON-RPC）：`initialize` 返回 `loadSession` + `sessionCapabilities: { resume, close, load, list, fork }`；`session/new` 返回 8 个模型 slug、模式、配置项；`session/prompt` 流式 `tool_call` / `tool_call_update`（`rawOutput.{output,exit_code}`）/ `usage_update`（`used` + `size=1048576`）；`session/set_config_option`（model / thought_level）生效；`session/cancel` 让 prompt 返回 `{stopReason:'cancelled'}`。
- 系统提示词：`session/new` 的 `_meta.antigravity.systemPrompt.append` 字符串 → 模型复述注入 token；`session/load` 续接后仍复述（无需重复传）；自定义 agent 正文（`excludeDefaultComponents: true|false`）→ 模型复述 token，`true` 输入 token 508 vs `false` 2229（默认 system 被省略 / 保留）。
- 零工具自定义 agent（`--gemini-dir <隔离>` + `--agent <name>`，`tools: []`）：模型明确无工具、无法读文件 / 执行命令。
- 按轮 fork：`session/fork` 传 `_meta.jetbrains.air.fork.messageId`（嵌套；扁平 key / 顶层 `messageId` 被忽略）→ 保留到该 message 所在轮之后（3 轮 fork 到第 2 轮 → 历史剩 2 轮；fork 后系统提示词仍生效）；`session/load` 回放历史的 `agent_message_chunk.messageId` 为 `step-3` / `step-5`。
- 权限请求：越界写文件触发 `session/request_permission`（`options: ["allow:allow_once","deny:reject_once"]`）；适配器按 `permissionMode` 自动 allow / deny。
- 工具白名单 agent（`["view_file","grep_search","find_by_name"]`）：能读文件、不能执行命令。
- 会话存储：`~/.gemini/antigravity-cli/conversations/<id>.db`（SQLite + protobuf blob）；`agy conversations clean <id> --yes` 可删；`agy conversations list` 可枚举。
- 自定义模型与代理端点（CLI 1.6.2）：`CLOUD_CODE_URL=http://127.0.0.1:50999 agy models` → 11 个模型（8 内置 + `custom-gpt-4o` / `custom-claude-3-5-sonnet-latest` / `custom-llama3`）；`agy acp --gemini-dir <隔离> --cloud_code_endpoint http://127.0.0.1:50999`（或 env `CLOUD_CODE_URL`）的 `session/new.availableModels` 同为 11 个，`configOptions.model` 含 3 个自定义模型，`session/set_config_option(model, 'custom-gpt-4o' | 'custom-claude-3-5-sonnet-latest' | 'custom-llama3' | 显示名)` 成功；`session/set_config_option(thought_level, 'high')` 对自定义模型返回 `-32602 Thinking level "high" is not offered for model ...`。内置 `gemini-helium-high` 经代理端点 ACP 跑通 `AGY_PROXY_OK`（usage 14019 tokens）。默认端点（不带代理）下 `agy models` / ACP 仍只有 8 个内置模型；`session/set_config_option(model)` 传 `gpt4` / `gpt-4o` / `models/gpt-4o` / `GPT-4o` 等报 `-32602 Unknown model ID`。
- 自定义模型供应商链路实测：`custom-gpt-4o` / `custom-claude-3-5-sonnet-latest` 经代理返回 `⚠ request failed (code 401): Upstream returned HTTP 401.`（App 插件里保存的 key 被上游拒绝）；`custom-llama3` 45s 超时（本机 11434 无 Ollama 监听）——代理与 ACP 链路已通，出字取决于插件侧 key / 本地 Ollama。
- 插件代理目录探测：`POST http://127.0.0.1:50999/v1internal:fetchAvailableModels`（无 Google 凭据）→ 200 `{models: {custom-gpt-4o: {displayName, model: MODEL_PLACEHOLDER_M599}, custom-claude-3-5-sonnet-latest: {...M595}, custom-llama3: {...M553}}}`；`app.asar` 内 `dist/modelPatch/proxy.js` 拦截该路径与 `generateContent` / `v1internal:streamGenerateContent`，把 Cloud Code / Gemini 协议翻译到 OpenAI / Anthropic / Ollama。

## 4. 已知限制

- **ACP 只支持 append 系统提示词**：`_meta.antigravity.systemPrompt` 仅对默认 agent 提供 append；`replace` 由自定义 agent 的 `excludeDefaultComponents: true` 实现（零工具角色与 planner / charter 走这条）。
- **结构化输出无原生 schema**：ACP 没有 `--json-schema`；靠角色提示词约束 JSON + `tryParseStructuredText`，失败附 rawText 走 `json-repair` 恢复口（与 zcode 同）。曾评估 headless（原生 `--json-schema`），因无按轮回退被否决。
- **两处 `_meta` 属 CLI 非标准扩展**（`_meta.antigravity.systemPrompt`、`_meta.jetbrains.air.fork`）：CLI 自动更新后需回归 live 用例。
- **只支持软件订阅**：`agy` 自身登录态（Google 账号）；SuperAgent 不允许为 Antigravity 配置自有运营商 / API key。自定义模型来自 Antigravity App 的本机插件代理（`127.0.0.1:50999`），需要 App 常驻 + 插件有效；代理不在时列表回退 8 个内置模型，已保存 `custom-*` 会报 `model-not-found`。自定义模型不接受思考档；其供应商 key / 本地 Ollama 服务由 App 插件管理，需自行保证可用。免费档内置只有 Gemini Helium / Hydrogen。
- **MCP 隔离**：适配器以 `mcpServers: []` + 隔离 `--gemini-dir` 运行，不挂用户全局 MCP；`listMcpServers()` 返回 `[]`（同 Codex 隔离策略）。
- 探针 / live 运行产生的 CLI 会话由 `deleteSession`（`agy conversations clean`）清理。
