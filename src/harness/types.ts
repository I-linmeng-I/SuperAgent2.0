/**
 * 执行层通用类型。
 * 设计见 docs/framework.md §4.5。
 *
 * 边界：只描述「会话连接」这一层，不含角色块、提示词拼装、业务判断。
 * 本文件不 import 任何 SDK 类型，保持纯类型，便于离线单元测试。
 *
 * 错误基类 `HarnessError` 与 `HarnessErrorCode` 已下沉到 `domain/errors.ts`
 * （agents 等非 harness 层也要抛它，见 docs/framework.md §3），此处仅为兼容旧
 * import 路径而重导出。报错文本仍由抛出方各自维护。
 */

export { HarnessError, type HarnessErrorCode } from '../domain/errors.js'

/**
 * 工具集结构类型：裸字符串数组，或任何带 `toArray()` 的工具集对象
 * （如 SDK `ToolSet`）。执行层不 import SDK，故用结构类型承接。
 */
export interface ToolArrayLike {
  toArray(): string[]
}

/**
 * 客户端能力模式（SDK 客户端级选项，一个 client 一个 mode）。
 *
 * - `empty`：关闭全部可选能力。工具面必须由 `SessionSpec.availableTools` 显式给出
 *   （包工头 / 记忆归纳走这条）。
 * - `coding-agent`：施工形态，不传 `tools` 即全开（工人走这条）。
 */
export type SessionMode = 'empty' | 'coding-agent'

/** 支持的执行层适配器类型。 */
export type HarnessKind = 'copilot' | 'zcode' | 'codex' | 'antigravity' | 'dsh'

/** 工具过滤声明：裸数组或工具集对象。 */
export type ToolFilter = readonly string[] | ToolArrayLike

/**
 * provider 协议类型。
 *
 * 与 SDK 的 `ProviderConfigType` 结构一致（`generated/rpc.d.ts:809`），
 * 但不 import SDK 类型，保持本文件纯类型。
 */
export type ProviderType = 'openai' | 'azure' | 'anthropic' | 'google' | 'winml'

/** BYOK provider 规格。字段对齐 `data/config.json` 的 `providers` 形状。 */
export interface ProviderSpec {
  /** 稳定标识，即 provider key。 */
  name: string
  /** 协议类型。缺省由 SDK 按 `openai` 处理。 */
  type?: ProviderType
  baseUrl: string
  apiKey?: string
  headers?: Record<string, string>
}

/** BYOK 模型规格。 */
export interface ModelSpec {
  /** 模型 ID，必填。 */
  id: string
  /** 对应 `ProviderSpec.name`。 */
  provider: string
  /** 显示名。 */
  name?: string
  /** 线上模型名。 */
  wireModel?: string
  /**
   * 上下文窗口总容量（prompt + 输出），映射到 SDK 的 `maxContextWindowTokens`
   * 与 `maxPromptTokens`（同值）。
   *
   * 不写 = 不声明，交给 SDK / provider 默认。单轮输出上限不可设置，全交 provider。
   */
  contextLength?: number
  /**
   * 思考强度（`reasoning_effort`），映射到 SDK 的 `inference.reasoningEffort`。
   *
   * 不写 = 不发送该字段，交给 provider 默认（**不是**「不思考」，要「不思考」得显式写 `none`）。
   * 声明了该字段的模型会同时把 `capabilities.supports.reasoningEffort` 置为 true，
   * 否则 BYOK 模型会被 SDK 当成不支持而丢掉这个值。
   */
  reasoningEffort?: string
}

/** BYOK 推理配置。 */
export interface InferenceSpec {
  providers: readonly ProviderSpec[]
  models: readonly ModelSpec[]
  /**
   * 默认 provider 名，必须是 `providers` 里的某个 `name`；
   * 纯订阅模式（`subscription` 存在且没有 BYOK 模型）时为 `''`。
   */
  defaultProvider: string
  /**
   * 使用 harness 自带订阅而不是 BYOK。
   *
   * 出现时 `providers` / `models` 可以为空；各适配器直接按 `model` 选择会话模型，
   * 不注入任何 provider 凭证。
   */
  subscription?: {
    /** 订阅侧模型 id（如 Copilot 的 `auto`、ZCode 的 `GLM-5.4`）。 */
    model: string
    /** 思考强度（交给订阅侧模型解释）。 */
    reasoningEffort?: string
  }
}

/** 一个 harness 订阅可用的模型。 */
export interface HarnessModelInfo {
  id: string
  /** 显示名；缺省时前端显示 id。 */
  name?: string
}

/** 系统消息覆盖模式。 */
export type SystemMessageMode = 'append' | 'replace' | 'customize'

/** 系统消息配置（结构化，不依赖 SDK 类型）。 */
export interface SystemMessageSpec {
  mode?: SystemMessageMode
  /** `mode: "customize"` 时的逐段覆盖；`mode: "append"` 时的追加内容。 */
  content?: string
}

/** 权限模式。 */
export type PermissionMode = 'manual' | 'assisted' | 'allow-all'

/**
 * 结构化输出 schema 的结构性最小契约。
 *
 * 与 SDK 的 `ZodSchema` / `ResponseSchema` 结构兼容（`types.d.ts:509-519`），
 * 但不 import SDK 类型。调用方传 Zod schema 即可直接满足。
 */
export interface StructuredOutputSchema<T = unknown> {
  /** 把模型返回的原始值解析为目标类型。 */
  parse(value: unknown): T
  /** 生成 JSON Schema 描述。 */
  toJSONSchema(): Record<string, unknown>
}

/**
 * 「不设时限」用的实际超时值（24 小时）。
 *
 * SDK 的 `sendAndWait` 不传超时时会退回内部默认 `?? 6e4`（60s），**无法表达无限**。
 * 真实会话动辄几十分钟，60s 会每轮都被掐断，所以执行层对「未指定」一律换成这个值。
 * SDK 内部用分片计时器，超过单次 timer 上限也能正确累计，所以给大数安全。
 */
export const NO_LIMIT_TIMEOUT_MS = 24 * 60 * 60 * 1000

/**
 * 单轮看门狗（docs/orchestration.md §9.2）。
 *
 * 超时改成不设时限后，这是唯一的慢轮止损：达到阈值时执行层**主动 `abort()`**，
 * 并以 `nudged` 返回而不是判失败——上层可向同一会话续跑，或计入熔断。
 */
export interface TurnWatchdog {
  /** 本轮最长耗时（毫秒）。不传则该维度不设阈值。 */
  maxElapsedMs?: number
  /** 本轮最多工具调用次数。不传则该维度不设阈值。 */
  maxToolCalls?: number
  /**
   * 同一工具 + 同一参数连续调用上限。不传则该维度不设阈值。
   *
   * 比「同一工具名连续 N 次」安全得多：工人连读 5 个文件、连改 5 个文件都是正常行为，
   * 病态的只有「同名 + 同参数原地重试」。
   */
  maxIdenticalToolCalls?: number
}

/** 看门狗触发维度；未触发时不上报。 */
export type WatchdogReason = 'elapsed' | 'tool-calls' | 'identical-tool-calls'

/** 单轮选项。 */
export interface TurnOptions {
  /**
   * 等待超时（毫秒）。**默认不设时限**（见 `NO_LIMIT_TIMEOUT_MS`）。
   *
   * 只有探针/短轮这类明确要求「到点就掐」的场景才显式传值。
   * 它与 `watchdog` 的区别：超时 = 判失败（`timedOut`），看门狗 = 中止 + 续跑（`nudged`）。
   */
  timeoutMs?: number
  /** 结构化响应 schema。提供时走结构化重载，结果压成 JSON 文本。 */
  responseSchema?: StructuredOutputSchema
  /** 慢轮看门狗。不传则不中止。 */
  watchdog?: TurnWatchdog
}

/**
 * 当前上下文窗口占用。
 *
 * `tokens` / `limit` 都由执行层上报，**不做任何估算**。`tokens` 的载体按 harness 而异
 * （Copilot `session.usage_info`、Codex `turn.completed.usage`、ZCode `session.updated` /
 * `turn.completed`）；`limit`（模型上下文窗口）不是每个 harness 都给，拿不到时缺失。
 */
export interface ContextUsage {
  /** 当前已占用的 token 数（system + 对话 + 工具定义） */
  tokens: number
  /**
   * 模型上下文窗口上限；**执行层拿不到时缺失**（不估算）。
   *
   * 缺失不等于「没有上下文」：卡片仍会显示「已用 X 令牌（窗口未知）」并提醒去设置里
   * 补窗口，而不是整行消失。
   */
  limit?: number
  /** 当前历史消息条数（未上报时缺失） */
  messages?: number
}

/** 单轮结果。 */
export interface TurnResult {
  /** 助手文本；无助手消息时为 undefined。超时轮次为已生成的部分文本。 */
  text?: string
  /** 是否因超时结束。 */
  timedOut: boolean
  /**
   * 超时后是否已自动中止本轮（仅 `timedOut = true` 时出现）。
   *
   * `true` = `abort()` 成功，会话已不再后台运行；`false` = `abort()` 自身失败，
   * **调用方必须视会话为仍在运行**（不要直接发下一轮）。
   * 不出现表示未超时。
   */
  abortedOnTimeout?: boolean
  /**
   * 本轮被看门狗中止（仅看门狗触发时出现）。
   *
   * 与 `timedOut` 区别：**不是失败**。执行层已完成 `abort()`，`text` 是中止前的部分产出。
   * 上层应决定「向同一会话续跑」或计入熔断，不得当成「工人交了空内容」。
   */
  nudged?: true
  /** 看门狗触发的维度（`nudged = true` 时出现，供上层写日志） */
  nudgeReason?: WatchdogReason
  /** 本轮耗时（毫秒）。 */
  elapsedMs: number
  /** 本轮内观测到的工具调用数。 */
  toolCallCount: number
  /** 本轮结束时的上下文占用；上游没上报时缺失（不估算） */
  contextUsage?: ContextUsage
}

/** 归一化事件。SDK 原始事件由适配层映射到本类型。 */
export type HarnessEvent =
  | { type: 'message'; text: string }
  /**
   * 一个完整的推理块（SDK `assistant.reasoning`，`data.content`）。
   *
   * 只转发**完整块**：`assistant.reasoning_delta` 单轮上千条，逐条转发会淹没调用方。
   * 用于长轮进度播报（docs/orchestration.md §9.2），上游不输出推理时就不会出现。
   */
  | { type: 'reasoning'; text: string }
  | {
      type: 'tool-call'
      name: string
      /** 参数线索（路径 / 命令摘要），供进度播报说「最近在动什么」。可能缺失。 */
      detail?: string
      /** 读取类工具的起始行（如 `view_range` 起点）。无行信息时缺失。 */
      lineFrom?: number
      /** 读取类工具的结束行。 */
      lineTo?: number
      /** 终端 / shell 类工具（copilot 的 `powershell` 等，由 `shellToolInfo` 判定）。 */
      shell?: true
    }
  /** 终端 / shell 工具结束：带输出与成败（仅 shell 工具发，其余工具不发以免刷屏）。 */
  | {
      type: 'tool-result'
      name: string
      /** 命令原文（与 `tool-call` 的 `detail` 配对，供思考卡定位终端段）。 */
      command?: string
      /**
       * 执行层报告的成败。
       *
       * 只信运行时自己给的 `success`：命令自身的退出码不稳定（外层 PowerShell 进程
       * 退出码恒为 0，CLI 合成标记的标识名随命令变化），**不用它判成败**。
       */
      ok: boolean
      /** 命令输出原文（含 CLI 合成标记；显示层负责剥标记并只取尾部若干行）。 */
      output?: string
    }
  | { type: 'idle'; aborted: boolean }
  | {
      type: 'error'
      /** 人类可读消息。 */
      message: string
      /** 上游错误类别（SDK `ErrorData.errorType`，如 `authentication`、`query`）。 */
      errorType?: string
      /** 上游细粒度错误码（SDK `ErrorData.errorCode`）。 */
      errorCode?: string
      /** 上游 HTTP 状态码。分类要靠它，丢弃会让 provider 类错误退化成 runtime。 */
      statusCode?: number
      /** 上游给出的可打开链接。 */
      url?: string
    }
  | { type: 'raw'; payload: unknown }

/** 事件处理函数。 */
export type HarnessEventHandler = (event: HarnessEvent) => void

/**
 * 运行中活动事件（思考块 / 工具调用 / 终端输出），供思考过程卡实时渲染。
 *
 * 定义在 harness 层是因为它同时是执行层上抛给编排层的形状；
 * `agents/runtime.ts` 直接复用本类型作为 `AgentActivityEvent`。
 */
export interface ActivityEvent {
  kind: 'tool' | 'reasoning' | 'tool-result'
  /** 工具：参数线索（路径 / 命令）；推理：思考正文；终端结果：忽略 */
  text: string
  /** 工具名（供思考卡按「**工具名** 目标」排版） */
  toolName?: string
  /** 读取类工具的起始行 */
  lineFrom?: number
  /** 读取类工具的结束行 */
  lineTo?: number
  /** 终端 / shell 类工具 */
  shell?: boolean
  /** 仅终端结果：命令是否失败（取运行时自己的成败判定） */
  ok?: boolean
  /** 仅终端结果：命令输出原文 */
  output?: string
  /** 仅终端结果：命令原文 */
  command?: string
}

/** 会话级选项（与角色无关）。 */
export interface SessionSpec {
  /** 会话标识，用于复用。不提供则由运行时生成。 */
  sessionId?: string
  /** 会话名，仅本地会话支持。 */
  name?: string
  /**
   * 会话使用的模型 ID。
   *
   * 关闭内置 Copilot 模型后端（`github.capi.enabled: false`）后，运行时要求
   * 显式选模型，否则创建会话失败。不提供时取 `InferenceSpec.models` 的首个模型。
   */
  model?: string
  /** 工作目录。 */
  workingDirectory?: string
  /** 工具可见集。`mode: "empty"` 的客户端下必需（可为空数组）；`coding-agent` 下可省略（省略 = 全开）。 */
  availableTools?: ToolFilter
  /** 工具排除集。与 `availableTools` 取交集。 */
  excludedTools?: ToolFilter
  /**
   * 是否从 home 自动发现配置（MCP / skills / hooks / 指令文件）。
   *
   * 包工头与记忆归纳需开启（MCP 全开、hooks 可生效），见 docs/harness-capabilities.md §3.5。
   * 省略时不写该字段，由运行时取默认。
   */
  enableConfigDiscovery?: boolean
  /**
   * 本会话禁用的 MCP server 名（`~/.copilot/mcp-config.json` 里的键）。
   *
   * 对齐 SDK `SessionMcpOptions.disabledServers`。注意：`mcp.servers = {}` **不能**
   * 关掉发现来的 server（实测仍会尝试握手），只有这个字段真的能跳过一个卡住的 server。
   */
  disabledMcpServers?: readonly string[]
  /** 权限模式。 */
  permissionMode?: PermissionMode
  /** 系统消息配置。 */
  systemMessage?: SystemMessageSpec
  /** 是否跳过自定义指令文件。`mode: "empty"` 下默认 true。 */
  skipCustomInstructions?: boolean
  /** 附加目录（会话级）。 */
  additionalDirectories?: readonly string[]
  /**
   * 是否从首轮起捕获文件变更（按文件回退与累计 diff 依赖它）。
   *
   * 对齐 SDK `SessionFilesystemOptions.trackFileChanges`（`types.d.ts:3526`）。
   * 省略时不写该字段，由运行时取默认（关闭）。开启后无法补齐更早轮次的变更。
   */
  trackFileChanges?: boolean
}

/**
 * 回退范围。
 *
 * 结构对齐 SDK `HistoryRewindMode`（`generated/rpc.d.ts:3423`），
 * 本文件不 import SDK 类型。
 */
export type RewindMode =
  /** 只丢弃会话事件，文件保持不变。 */
  | 'conversation'
  /** 丢弃会话事件，并把被丢弃轮次改动过的文件还原。 */
  | 'conversation-and-files'

/**
 * 回退不可用原因。
 *
 * 结构对齐 SDK `HistoryRewindUnavailableReason`（`generated/rpc.d.ts:3395`）。
 * `session-busy` 是瞬态的：会话空闲后同一请求会成功，调用方应重试而非视为失败。
 */
export type RewindUnavailableReason =
  /** 会话首轮之前没有开启文件变更捕获。 */
  | 'file-change-tracking-disabled'
  /** 会话仍有进行中的工作，可能还在改文件或历史。瞬态。 */
  | 'session-busy'
  /** 远端会话不支持回退路由。 */
  | 'unsupported-remote-session'

/**
 * 回退结果码。
 *
 * 结构对齐 SDK `HistoryRewindOutcome`（`generated/rpc.d.ts:3435`）。
 * 它是判别字段：先看它，再决定其余字段是否有值。
 */
export type RewindOutcome =
  /** 回退完成（两种模式都可能）。 */
  | 'success'
  /** 会话仍忙（两种模式都可能）。 */
  | 'session-busy'
  /** 请求了按文件回退，但会话未开启捕获；纯会话回退永不产生此值。 */
  | 'file-change-tracking-disabled'
  /** 远端会话不支持回退路由（两种模式都可能）。 */
  | 'unsupported-remote-session'
  /** 文件还原失败且已应用的改动全部回滚；仅按文件回退会产生。 */
  | 'files-rolled-back'
  /** 文件还原失败且回滚未能完全恢复；仅按文件回退会产生。 */
  | 'rollback-incomplete'
  /** 会话截断失败；已还原的文件不会撤销。 */
  | 'truncation-failed'
  /** 会话已回退（按文件模式下文件也已还原），但持久化检查点清理失败。 */
  | 'checkpoint-cleanup-failed'
  /** 文件与会话已回退，但过期快照未被删除；仅按文件回退会产生。 */
  | 'snapshot-prune-failed'

/** 回退预览里单个文件的聚合改动类型。 */
export type RewindChangeType = 'created' | 'deleted' | 'modified'

/** 一个可回退的根 user turn。结构对齐 SDK `HistoryRewindPoint`。 */
export interface RewindPoint {
  /** 被丢弃后缀起始的 `user.message` 事件 id。 */
  eventId: string
  /** 该轮的用户可见文本。 */
  userMessage: string
  /** 该轮的 ISO 时间戳。 */
  timestamp: string
  /** 本轮或更后轮次中是否至少有一个文件可还原。 */
  canRestoreFiles: boolean
  /** 本轮及更后轮次捕获到的唯一文件数。 */
  fileCount: number
  /** 本轮自身是否捕获到文件变更。 */
  turnChangedFiles: boolean
  /** 本轮捕获改动新增的行数。 */
  linesAdded: number
  /** 本轮捕获改动删除的行数。 */
  linesRemoved: number
  /** 该轮是否为自动注入的 autopilot 续跑。 */
  isAutopilotContinuation: boolean
}

/** 可回退点列表。结构对齐 SDK `HistoryListRewindPointsResult`。 */
export interface RewindPoints {
  /** 会话是否从首轮起捕获了文件变更。 */
  fileChangeTrackingEnabled: boolean
  /** 无法产出回退点的原因；置位时 `points` 恒为空。 */
  unavailableReason?: RewindUnavailableReason
  /** 按时间序排列的根 user turn。 */
  points: RewindPoint[]
}

/** 回退预览里单个文件。结构对齐 SDK `HistoryRewindFilePreview`。 */
export interface RewindFilePreview {
  /** 被捕获文件的绝对路径。 */
  path: string
  /** 被丢弃轮次对该文件的聚合改动类型。 */
  changeType: RewindChangeType
  /** 聚合新增行数。 */
  linesAdded: number
  /** 聚合删除行数。 */
  linesRemoved: number
}

/** 按文件回退会还原哪些文件。结构对齐 SDK `HistoryPreviewRewindResult`。 */
export interface RewindPreview {
  /** 本会话是否可还原文件。权威字段：为 false 时才读 `reason`。 */
  available: boolean
  /** 文件还原不可用的原因，仅在 `available: false` 时出现。 */
  reason?: RewindUnavailableReason
  /** 预览涉及的唯一文件数。 */
  fileCount: number
  /** 按路径排序的文件列表。 */
  files: RewindFilePreview[]
}

/** 回退时被有意跳过、保持原样的文件。结构对齐 SDK `HistorySkippedFileRestore`。 */
export interface SkippedFileRestore {
  /** 被跳过文件的绝对路径。 */
  path: string
  /** 跳过原因。 */
  reason: string
}

/** 回退的结构化结果。结构对齐 SDK `HistoryRewindResult`。 */
export interface RewindResult {
  /** 判别字段：先看它，再读其余字段。 */
  outcome: RewindOutcome
  /** 被截断移除的持久化事件数。仅截断成功时出现。 */
  eventsRemoved?: number
  /** 已还原到捕获前像的绝对路径。纯会话回退恒为空数组。 */
  restoredFiles: string[]
  /** 被有意跳过的文件。纯会话回退恒为空数组。 */
  skippedFiles: SkippedFileRestore[]
  /** 失败细节。仅失败与部分失败结果下有值。 */
  error?: string
  /** 通过 fork 实现回退的 harness（如 zcode）在成功后返回的新 sessionId。 */
  newSessionId?: string
}

/** 直接截断历史的结果。结构对齐 SDK `HistoryTruncateResult`。 */
export interface TruncateResult {
  /** 被移除的事件数。 */
  eventsRemoved: number
  /** 截断成功但检查点清理失败时为 true；历史已截断，应按清理失败上报。 */
  checkpointCleanupFailed?: boolean
  /** `checkpointCleanupFailed` 为 true 时的失败细节。 */
  checkpointCleanupError?: string
}

/** 会话句柄。调用方只依赖本接口，不直接接触 SDK 会话对象。 */
export interface SessionHandle {
  readonly sessionId: string
  readonly name?: string
  /** 发送一轮消息并等待完成。 */
  send(prompt: string, options?: TurnOptions): Promise<TurnResult>
  /** 中止当前进行中的轮次。会话保持有效。 */
  abort(): Promise<void>
  /** 订阅事件，返回取消订阅函数。 */
  on(handler: HarnessEventHandler): () => void
  /**
   * 列出可回退的根 user turn，不改变会话状态。
   *
   * 会话忙时不抛错，而是返回 `unavailableReason: 'session-busy'` 与空 `points`。
   */
  listRewindPoints(): Promise<RewindPoints>
  /** 预览按文件回退会还原哪些文件。不改变会话状态。 */
  previewRewind(eventId: string): Promise<RewindPreview>
  /**
   * 回退到某个根 user turn 之前（丢弃该轮及其后的历史）。
   *
   * `mode` 默认 `'conversation'`：只退历史，不动文件。
   * 返回结构化结果，`outcome !== 'success'` 时也是正常返回而非抛错。
   */
  rewind(eventId: string, mode?: RewindMode): Promise<RewindResult>
  /** 直接截断历史到某个事件之前（不还原文件）。 */
  truncate(eventId: string): Promise<TruncateResult>
  /** 释放会话（磁盘状态保留，可 resume）。 */
  disconnect(): Promise<void>
}

/** 客户端选项。 */
export interface HarnessClientOptions {
  /** 隔离根目录，映射到 `COPILOT_HOME`。 */
  baseDirectory: string
  /**
   * 客户端能力模式。默认 `empty`。
   *
   * SDK 在客户端级要求显式给出该值，且**同一 client 内的全部会话共用**。
   * 包工头（`empty`）与工人（`coding-agent`）需各自持有一个 client ——
   * 这是 `harness/router.ts` 的职责，本层只透传。
   */
  mode?: SessionMode
  /** 运行时连接方式。默认 `in-process`。 */
  connection?: 'in-process' | 'stdio'
  /** 会话空闲超时（秒）。0 或省略 = 禁用。 */
  sessionIdleTimeoutSeconds?: number
}

/** MCP server 清单条目（只取面板与禁用决策用到的字段）。 */
export interface McpServerInfo {
  /** 配置键（`~/.copilot/mcp-config.json` 里的名字） */
  name: string
  /** 配置来源：user / workspace / plugin / builtin / managed */
  source?: string
  /** 传输类型：stdio / http / sse / memory */
  type?: string
  /** 是否已启用（不在运行的禁用列表里） */
  enabled?: boolean
}

/** 客户端句柄。 */
export interface HarnessClient {
  /** 创建会话。 */
  createSession(spec: SessionSpec, inference: InferenceSpec): Promise<SessionHandle>
  /** 复用既有会话。 */
  resumeSession(
    sessionId: string,
    spec: SessionSpec,
    inference: InferenceSpec,
  ): Promise<SessionHandle>
  /** 永久删除会话及其磁盘数据。 */
  deleteSession(sessionId: string): Promise<void>
  /** 列出可发现的 MCP server（用户 + workspace + 插件 + 内建）。 */
  listMcpServers(options?: { workingDirectory?: string }): Promise<McpServerInfo[]>
  /** 列出该 harness 订阅可用的模型（不含 BYOK 登记表；未实现时由面板退化）。 */
  listSubscriptionModels?(): Promise<HarnessModelInfo[]>
  /** 释放指定目录下的会话占用（Windows 删除 worktree 前腾目录用；非所有 harness 都需要）。 */
  releaseUnderDirectory?(directory: string): Promise<void>
  /** 关闭全部会话与运行时，返回清理错误数组（空数组 = 全部成功）。 */
  stop(): Promise<Error[]>
}
