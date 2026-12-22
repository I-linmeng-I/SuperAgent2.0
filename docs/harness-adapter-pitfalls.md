# 新 Harness 适配踩坑与检查清单

本文档沉淀 SuperAgent 2.0 接入多 Harness（Copilot SDK、ZCode）时实际踩过的坑，供后续接入 Codex CLI、Claude Code 或其他 Agent Runtime 时逐项对照。

---

## 1. 进程定位与环境变量

- **不要假设命令一定在 `PATH` 里**：桌面端自带的 CLI（如 ZCode）通常藏在安装目录的 `resources/` 下，普通用户的 `PATH` 里根本没有它，直接 `spawn('xxx')` 必然 `ENOENT`。
- **优先反查正在运行的进程目录，并覆写环境变量**：小白容易配错或改坏环境变量。按「**运行中进程目录（最高优先，覆盖 env） → 显式环境变量 → 平台默认安装目录 → PATH 兜底**」解析；子进程启动时记得用最终结果覆盖对应 env，不要只在 env 为空时才写。
- **延迟动态解析**：客户端不要在构造期把路径写死；transport 未启动时每次调用都重新探测，这样用户看到 `ENOENT` 提示后直接打开对应桌面端再点「重试」即可生效，无需重启 SuperAgent。
- **跨平台启动脚本同步**：`start(windows用户点击这个运行).bat`（Windows）与 `start.sh`（macOS / Linux，`start(MacOS用户点击这个运行).command` 复用）都要同步加入进程探测与默认目录探测，并给出 `ENOENT` 可操作的错误提示。

---

## 2. 传输协议与冷启动

- **校验真实线协议，不要想当然加标准字段**：ZCode 的 NDJSON RPC 用 strict schema，带了 `jsonrpc: "2.0"` 会被静默忽略或拒绝；接入新 Harness 前先跑最小 stdio 探针抓真实帧格式。
- **识别冷启动耗时**：部分 Runtime 启动时会初始化 SQLite、插件与 Provider Registry（ZCode 冷启动实测约 24 秒）。首次探活超时要留足（如 60s），不要用普通请求的短超时。
- **必答反向请求（Server → Client）**：Headless 模式下，服务端发来的权限审批、用户输入、运行偏好、语言、Header、官方 MCP 鉴权等反向请求**必须全部有默认应答**，漏掉任意一个都会让会话无限挂起。
  - 权限请求：`permissionMode === 'allow-all'` 时返回 `allow`，否则 `deny`。
  - 用户输入请求：headless 无法交互，一律 `decline` / 取消，避免卡死。
  - 记忆 / 工具搜索 / 自动回答等内置增强：在运行时偏好里显式关闭，防止与 SuperAgent 自己的记忆与编排冲突。

---

## 3. 模型、Provider 与思考强度（Reasoning）

- **Provider 协议分流**：不同 Harness 支持的协议子集不同（如 ZCode 仅支持 `openai-chat-completions` 与 `anthropic-messages`，不支持 `azure` / `google`）。
  - 适配器层对不支持的协议必须立即报 `invalid-options`。
  - 面板层按 `availableModelsByHarness` 过滤候选模型，避免用户选到不可用组合。
- **思考强度（`reasoningEffort`）严格校验与规则覆盖顺序**：
  - 面板统一提供 6 档（`未设` / `none` / `minimal` / `low` / `medium` / `high`），但不同 Harness / 不同模型接受的枚举完全不同（如 `["disabled","enabled"]`、`["disabled","low","high","max"]`、`["low","medium","high","xhigh"]`）。
  - 某些模型**强制要求**提供思考档位（不传直接报错），因此「未设」在目标模型有枚举约束时必须落一个安全默认（如 `low`）。
  - `minimal` 语义是「轻度开启思考」，映射到无 `minimal` 档的模型时必须偏向 `low`，绝不能因为等距而落到 `disabled`。
  - 读取外部内置规则文件（如 `zcode-builtin.json`）时，注意其是否采用**顺序覆盖（overlay）**：兜底规则 `.*` 往往排在第 0 条，命中第一条就 `return` 会导致所有模型误用兜底枚举，必须遍历到底取**最后一条**匹配规则。
- **临时 Provider 配置文件热重载**：依赖外部配置文件注入 BYOK 凭证的 Harness，当 `InferenceSpec` 变化时必须重写临时文件并重启 transport；`stop()` 时务必清理临时文件。

---

## 4. 工具面与 MCP 边界

- **工具名映射与去重**：编排层统一使用领域工具名（如 `view` / `glob` / `grep` / `edit` / `bash`），适配器负责翻译为目标 Harness 的真实工具名（如 ZCode 的 `Read` / `Glob` / `Grep` / `Edit` / `Bash`）；MCP 工具名（如 `mcp__server__tool`）原样透传。
- **Manager 角色强制零工具（fail-closed）**：`mode === 'empty'` 下必须显式传空允许集（如 `toolAllowlist: []`），不可省略字段（很多 Harness 省略代表全开）。
- **自定义 MCP 信任作用域**：部分 Harness 对 `scope: 'workspace'` 的 MCP 默认标记 `untrusted` 需要人工点击信任；headless 注入自定义 MCP 时应显式设为 `scope: 'user'`。
- **`listMcpServers()` 参数与降级策略**：
  - 调用 `mcp/list` 时注意目标协议是否要求必填 `workspace`（省略 `workingDirectory` 时应回退到 `baseDirectory || process.cwd()`）。
  - MCP 清单获取失败时，不应一刀切阻断包工头会话启动：打印告警并保留全局禁用名单降级放行（特别是具备 `toolAllowlist: []` 硬封零工具的 Harness，本身不依赖 MCP 清单来隔离包工头）。

---

## 5. 会话回退（Rewind）与工作区快照

- **区分「包含式」与「排除式」回退**：
  - `SessionHandle.rewind(eventId)` 的契约是**排除式**：回退到 `eventId` 这一轮**之前**（丢弃该轮及之后历史）。
  - 许多 Harness 的 `fork(messageId)` 是**包含式**（保留该消息）。适配器必须先拉消息列表找到 `eventId` 的下标，取**前一条消息**作为 fork 边界；若 `eventId` 是第 0 条，则新建空会话。
- **Fork 产生新 `sessionId` 的写回**：回退若通过 fork 生成新会话，`RewindResult.newSessionId` 必须回传给 `RuntimeRouter`，同步更新内存 `slot.sessionId` 与持久化 `SessionIdRegistry`，同时关闭旧会话、订阅新会话。
- **文件回退走 git 快照，不依赖 Harness 自带还原**：各 Harness 的文件跟踪语义不一（甚至不支持）；SuperAgent 统一使用 `src/git/snapshot.ts` 在每棒开始前拍 git 快照，回退时还原快照并只删除快照之后新增的未跟踪文件。
- **Windows 目录句柄释放**：删除 worktree 前，必须断开工人会话并调用 Harness 的目录释放接口（如 `session/releaseUnderDirectory`），否则残留子进程占着 cwd 会导致 `git worktree remove` 报 `Permission denied`。

---

## 6. 事件归一化、结构化输出与看门狗

- **同一工具调用去重计数**：一次工具调用可能依次发出 `scheduled` / `started` / `progress` / `result` 多条事件，必须按 `toolCallId` 去重后再计入 `toolCallCount` 和看门狗的「同工具同参数原地重试」计数。
- **结构化输出兜底**：并非所有 Harness / 模型都原生支持 JSON Schema 严格输出，适配器在 `responseSchema` 场景下应先做确定性清洗（`tryParseStructuredText` → `extractJsonCandidate`：剥 DSML 工具调用标记、思维链标签、markdown 围栏，再取首个平衡 `{}`），失败时通过 `attachRawStructuredText` 把原始文本挂在 `HarnessError` 上，交由 `RuntimeRouter` 的降级链兜底。
  - **工具调用标记泄漏是常见成因**：模型拿不到可用工具时会把「想调工具」的意图当纯文本吐出来（DeepSeek 系 DSML，形如 `<｜DSML｜ invoke name="bash">`，竖线有全角 `｜` 与 ASCII `|` 两种）。必须先按行确定性剥离（`stripToolCallMarkers`）再解析，否则它会污染 JSON 提取、也会把失败重试的会话上下文一起带脏。
  - **降级链**：确定性剥离 →（有端点时）**`tools` + `tool_choice` 强制工具调用**（方案 3，把 schema 当函数 `parameters`，不经过 harness 转译，ZCode 也有效）→ 隔离会话重试 → R2。强制调用**必须带原始提问**：文本修复只能改格式，DSML 泄漏时原文里根本没有决策。
  - **恢复口按角色取端点**：planner 的判定应当跑在 planner 自己的模型上，而不是退回 `router` 的模型；角色没有自有 BYOK 端点时才回退到 `router`。`memory` 不走 RuntimeRouter，由 `memory-agent` 自己按同一套机制恢复（`facts` / `compact` / `drill` 三套骨架）。
  - **降级前先检查端点**：恢复口打的是裸 HTTP `/chat/completions`，纯「软件订阅」项目（`providers` 为空）没有这个端点。`RuntimeRouter.structuredRecovery(role)` 返回 `undefined` 时**不尝试**恢复，直接抛原始解析错误 —— 没有端点还去调，只会把真实成因淹在「未配置 router 模型」里。
  - **失败重试前隔离会话**：解析失败后若在同一会话里原样重发，上一轮泄漏的标记仍留在上下文里。重试前应 `abort` + 回退掉出错那轮（`discardPlannerRound`），再补一句格式纠正重跑。
- **上下文用量不估算**：只上报 Harness / Provider 返回的真实 token 数与上下文窗口上限；未上报时留空（`undefined`），绝不按字数估算。
- **窗口上限要自动补齐**：有的 Harness 只报 token 数、不报窗口（Codex 的 `turn.completed.usage`）。窗口未知时「上下文余量」整行不出现，用户会以为漏做了；适配器应尽力从 Harness 自身取（Codex 从 `codex debug models` 的 `context_window`，ZCode 从 `projection.contextWindow` / `session.updated`），只有真取不到才留空。配置里手填的 `contextLength` 优先级最高，自动检测仅兜底。

---

## 7. 接入新 Harness 的最小验收清单

1. **离线单测**：选项翻译、错误码分类、fake stdio 进程（建会话、反向请求、流式事件、结构化输出、看门狗中止、排除式回退、目录释放、`ENOENT` 提示、进程目录优先解析）。
2. **连接层与面板**：`factory.ts` 注册、`RuntimeRouter` 按 `(role, harness)` 切换、`availableModelsByHarness` 过滤、无活跃任务热切换接口与 UI 下拉。
3. **真实 Live 测试**：
   - Manager 零工具多轮对话 + 用量上报 + 结构化输出；
   - `rewind()` 排除式回退真实验证（被回退轮次的事实在后续对话中彻底消失）；
   - Worker 工具名映射真实读文件 + `tool-call` 事件归一化 + `stop()` 资源清理。

---

## 8. Codex CLI 的已验证坑（2026-12-08）

实测记录见 [test/harness-codex.md](test/harness-codex.md)。接 Codex 时先看这六条：

- **BYOK 必须关掉「远程压缩 v2」**（2026-12-11 修复）：内置 `openai` provider 的 display name 恰是 `"OpenAI"`，Codex 据此把 `remote_compaction` 默认判为 `v2`（`model-provider/src/capabilities.rs`：`if info.is_openai() … { V2 }`）。BYOK 走 `--config openai_base_url=<第三方>` 时 provider 仍是这个内置 openai，于是上下文超限会向 `{baseUrl}/responses` 发 `compaction_trigger` 并断言「恰好一个 compaction 输出」，第三方返回 0 个 → `Fatal: remote compaction v2 expected exactly one compaction output item, got 0 from 2 output items`（表现为「运行时错误 · 远程压缩失败」）。`model_providers.openai` 这个 key 在 Codex 合并配置时**只接受 `model_catalog_url`**，其余字段（含 `capabilities`）被丢弃，故只能在 SDK `CodexOptions.config` 里注册一个 `name` 非 `"OpenAI"` 的自定义 provider 并显式 `capabilities.remote_compaction = "unsupported"`，退回本地压缩（`src/harness/codex/options.ts` `buildCodexProviderConfig`）。ChatGPT 账号态（不传 baseUrl）不改动，仍用远程压缩。
- **别用 `--ignore-user-config` 做隔离**：它会把用户 `config.toml` 的 `[windows] sandbox = "elevated"` 一起丢掉，Windows 上此后所有命令（含只读）一律 `blocked by policy`。同时 `--config 'mcp_servers={}'` 覆盖不掉用户配置里的 MCP server。隔离只能靠独立 `CODEX_HOME` + 自带最小 `config.toml`。
- **`resume` 的参数顺序**：沙箱与目录必须写在 `resume` 之前（`exec --sandbox x -C dir resume <id> "prompt"`），写在 `SESSION_ID` 之后直接报 `unexpected argument`。
- **`hooks.json` 不受 `--ignore-user-config` 影响**：用户 hooks 仍会加载并产生 error item，最小对话固定多付 13k–31k 输入 token、36 秒起步。
- **read-only 是真硬边界**：`approval_policy="never"` 下写入仍被 OS 拒绝（`Access to the path ... is denied`）。包工头"不可写"可直接依赖它，不需要额外审批层。
- **商店版 CLI 路径不可枚举**：`C:\Program Files\WindowsApps` 读目录报 `EPERM`，必须显式配置 CLI 路径。

---

## 9. Antigravity CLI 的已验证坑（2026-12-22，CLI 1.6.2）

实测记录见 [test/harness-antigravity.md](test/harness-antigravity.md)。接 Antigravity 时先看这十一条：

- **全角色走 ACP，不要走 headless**：headless（`agy -p` / `--input-format stream-json`）没有 fork / 截断接口，按轮回退（`/undo`、`/stop`、用户偏差回退、planner 失败重打摘除出错轮次）全部不可用；ACP 的 `session/fork` + `session/load` 才能兑现 `SessionHandle` 的 rewind 契约。曾试过「零工具 + 结构化输出走 headless」的双线，因这一点被否决。
- **零工具角色用自定义 agent `tools: []`**：隔离 `--gemini-dir` 下的 `config/agents/<name>/agent.md`；`excludeDefaultComponents: true` 独占 system（映射 `replace`），`false` 保留默认 system + 追加正文（映射 `append`）；同一提示词输入 token 508 vs 2229 可印证。agent 定义不写进用户仓库（不碰 cwd）。
- **ACP 系统提示词注入走 `_meta.antigravity.systemPrompt.append`**：值是**字符串**（写对象会被静默忽略）；只对默认 agent 用；`session/load` 续接时 system 已持久化，不要再传。
- **按轮 fork 的 meta 是嵌套的**：`session/fork` 的 `_meta.jetbrains.air.fork.messageId`（扁平 key 与顶层 `messageId` 会被忽略并在末尾 fork）；分叉语义是「保留到该 messageId 所在轮之后」，排除式回退要传**前一轮**的 messageId；首轮用 `session/new` 建空会话；fork 出来的会话保留原 system 提示词（实测复述令牌仍生效）。
- **`session/load` 回放历史靠 `agent_message_chunk.messageId`（`step-N`）定位轮次**：`user_message_chunk` 自身不带 `messageId`，重建回退点要把它与紧随其后的 agent 块配对。
- **ACP 没有原生 `--json-schema`**：结构化输出靠角色提示词约束 JSON + `tryParseStructuredText`；解析失败附 rawText 走现有 `json-repair` / 强制工具调用恢复口（与 zcode 同）。
- **权限反向请求必答**：`session/request_permission` 的选项形如 `{optionId:"allow",kind:"allow_once"}` / `{optionId:"deny",kind:"reject_once"}`；不答或选错会让会话挂起。
- **模型 / 思考档走 `session/set_config_option`**：`model` 收家族名（`gemini-helium` / `gemini-4-hydrogen`），`thought_level` 收 `low|medium|high|xhigh`；slug 尾缀（`gemini-helium-high`）要拆成家族 + 档位再设置。这些模型没有 `none` 档，`none` / `minimal` 落最低档 `low`。
- **自定义模型要走本机插件代理的 Cloud Code 端点，且不接受 `thought_level`**：Antigravity App 的自定义模型插件（`127.0.0.1:50999`）只在代理端点下把 `custom-*` 模型合并进目录；必须给 `agy acp` 传 `--cloud_code_endpoint http://127.0.0.1:50999`（或给 `agy models` 设 `CLOUD_CODE_URL`）。`session/set_config_option(model, 'custom-gpt-4o')` 可以设，但 `thought_level` 会报 `-32602 Thinking level ... is not offered for model`，适配器对 `custom-*` 不拆思考档后缀也不设档位。插件代理不在时回退默认端点，只列 8 个内置模型。
- **`agy` 定位**：`ANTIGRAVITY_CLI_PATH` / `AGY_CLI_PATH` > `%LOCALAPPDATA%\agy\bin\agy.exe`（*nix `~/.local/bin/agy`）> PATH；`agy models` 输出是 `slug\tDisplay Name`（进度信息在 stderr）。
- 另：ACP 没有删除会话的方法，删会话用 `agy conversations clean <id> --yes`；会话存储是 `~/.gemini/antigravity-cli/conversations/<id>.db`（SQLite + protobuf blob），不要直接改库。
