/**
 * 执行层通用类型。
 * 设计见 docs/framework.md §4.5。
 *
 * 边界：只描述「会话连接」这一层，不含角色块、提示词拼装、业务判断。
 * 本文件不 import 任何 SDK 类型，保持纯类型 + 纯错误类，便于离线单元测试。
 */

/** 错误分类码。 */
export type HarnessErrorCode =
  | 'auth'
  | 'timeout'
  | 'aborted'
  | 'connection'
  | 'model-not-found'
  | 'invalid-options'
  | 'unknown'

/** 执行层统一错误。所有跨层抛出都以本类型为准。 */
export class HarnessError extends Error {
  readonly code: HarnessErrorCode

  constructor(code: HarnessErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'HarnessError'
    this.code = code
  }
}

/**
 * 工具集结构类型：裸字符串数组，或任何带 `toArray()` 的工具集对象
 * （如 SDK `ToolSet`）。执行层不 import SDK，故用结构类型承接。
 */
export interface ToolArrayLike {
  toArray(): string[]
}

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
}

/** BYOK 推理配置。 */
export interface InferenceSpec {
  providers: readonly ProviderSpec[]
  models: readonly ModelSpec[]
  /** 默认 provider 名，必须是 `providers` 里的某个 `name`。 */
  defaultProvider: string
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

/** 单轮选项。 */
export interface TurnOptions {
  /** 等待超时（毫秒）。默认 60000。 */
  timeoutMs?: number
  /** 结构化响应 schema。提供时走结构化重载，结果压成 JSON 文本。 */
  responseSchema?: StructuredOutputSchema
}

/** 单轮结果。 */
export interface TurnResult {
  /** 助手文本；无助手消息时为 undefined。 */
  text?: string
  /** 是否因超时结束。 */
  timedOut: boolean
  /** 本轮耗时（毫秒）。 */
  elapsedMs: number
  /** 本轮内观测到的工具调用数。 */
  toolCallCount: number
}

/** 归一化事件。SDK 原始事件由适配层映射到本类型。 */
export type HarnessEvent =
  | { type: 'message'; text: string }
  | { type: 'tool-call'; name: string }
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
  /** 工具可见集。`mode: "empty"` 下必需（可为空数组）。 */
  availableTools?: ToolFilter
  /** 工具排除集。与 `availableTools` 取交集。 */
  excludedTools?: ToolFilter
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
  /** 运行时连接方式。默认 `in-process`。 */
  connection?: 'in-process' | 'stdio'
  /** 会话空闲超时（秒）。0 或省略 = 禁用。 */
  sessionIdleTimeoutSeconds?: number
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
  /** 关闭全部会话与运行时，返回清理错误数组（空数组 = 全部成功）。 */
  stop(): Promise<Error[]>
}
