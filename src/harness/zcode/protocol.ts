/**
 * ZCode Protocol（`zcode app-server --stdio`）最小协议类型声明。
 *
 * 只声明本适配器实际用到的帧、RPC 方法、事件与反向请求，不搬运整份协议。
 * 协议帧采用 strict NDJSON（不带 `jsonrpc: "2.0"` 字段）。
 */

export interface ZCodeRequestFrame {
  id: string
  method: string
  params?: unknown
}

export interface ZCodeNotificationFrame {
  method: string
  params?: unknown
}

export interface ZCodeSuccessFrame {
  id: string
  result: unknown
}

export interface ZCodeErrorBody {
  code: number
  message: string
  data?: unknown
}

export interface ZCodeErrorFrame {
  id: string
  error: ZCodeErrorBody
}

export type ZCodeWireFrame =
  | ZCodeRequestFrame
  | ZCodeNotificationFrame
  | ZCodeSuccessFrame
  | ZCodeErrorFrame

export interface ZCodeWorkspace {
  workspaceKey: string
  workspacePath: string
}

export interface ZCodeModelSelection {
  providerId: string
  modelId: string
  options?: {
    reasoningLevel?: string
  }
}

export type ZCodePermissionMode = 'plan' | 'build' | 'edit' | 'yolo' | 'guarded' | 'auto'

export interface ZCodeKeyValue {
  name: string
  value: string
}

export type ZCodeMcpServerSpec =
  | {
      name: string
      scope?: 'user' | 'workspace'
      command: string
      cwd?: string
      args: string[]
      env: ZCodeKeyValue[]
      timeoutMs?: number
    }
  | {
      name: string
      scope?: 'user' | 'workspace'
      type: 'http' | 'sse'
      url: string
      headers: ZCodeKeyValue[]
      timeoutMs?: number
    }

export interface ZCodeSessionCreateParams {
  sessionId?: string
  workspace: ZCodeWorkspace
  mode?: ZCodePermissionMode
  model?: ZCodeModelSelection
  thoughtLevel?: string
  titleGenerationEnabled?: boolean
  mcpServers?: ZCodeMcpServerSpec[]
  toolAllowlist?: string[]
  toolDenylist?: string[]
  additionalDirectories?: string[]
}

export interface ZCodeSessionResumeParams {
  sessionId: string
  workspace?: ZCodeWorkspace
  thoughtLevel?: string
  mcpServers?: ZCodeMcpServerSpec[]
  toolAllowlist?: string[]
  toolDenylist?: string[]
  additionalDirectories?: string[]
}

export interface ZCodeSessionSnapshot {
  session: {
    sessionId: string
    mode?: ZCodePermissionMode
    model?: ZCodeModelSelection
    status?: string
    title?: string
    workspace?: ZCodeWorkspace
  }
  projection?: {
    contextUsed?: number
    contextWindow?: number
    totalTokenCount?: number
    turnCount?: number
  }
}

export interface ZCodeSessionSubscribeParams {
  sessionId: string
  deliveryKind: 'desktop-continuous' | 'web-remote-replayable'
  afterSeq?: number
}

export interface ZCodeSessionSendParams {
  sessionId: string
  content: string
  modelSelection?: ZCodeModelSelection
}

export interface ZCodeSessionStopParams {
  sessionId: string
}

export interface ZCodeSessionCloseParams {
  sessionId: string
}

export interface ZCodeSessionReleaseUnderDirectoryParams {
  directory: string
}

export interface ZCodeSessionMessagesParams {
  sessionId: string
  limit?: number
  direction?: 'forward' | 'backward'
}

export interface ZCodeMessagePart {
  partId?: string
  type?: string
  text?: string
}

export interface ZCodeMessageEntry {
  info: {
    messageId: string
    role: string
    sessionId?: string
    semantics?: {
      origin?: string
      kind?: string
    }
    time?: {
      created?: number
    }
  }
  parts?: ZCodeMessagePart[]
}

export interface ZCodeSessionMessagesResult {
  messages: ZCodeMessageEntry[]
}

export type ZCodeForkTarget =
  | { kind: 'message'; messageId: string }
  | { kind: 'checkpoint'; checkpointId: string }
  | { kind: 'turn'; turnIndex: number }
  | { kind: 'latestCheckpoint' }

export interface ZCodeSessionForkParams {
  sessionId: string
  target: ZCodeForkTarget
}

export interface ZCodeSessionForkResult {
  forkedSessionId: string
  parentSessionId?: string
  targetMessageId?: string
  targetCheckpointId?: string
  response?: string
  snapshot?: ZCodeSessionSnapshot
}

export interface ZCodeMcpListParams {
  workspace?: ZCodeWorkspace
}

export interface ZCodeMcpServerItem {
  name: string
  scope?: string
  source?: string
  type?: string
  transport?: string
  status?: string
  enabled?: boolean
  configuredEnabled?: boolean
}

export interface ZCodeMcpListResult {
  servers?: ZCodeMcpServerItem[]
  items?: ZCodeMcpServerItem[]
}

export interface ZCodeErrorPayload {
  type?: string
  message: string
  code?: string
  detail?: string
  underlyingErrorMessage?: string
  underlyingErrorDetail?: string
  retryable?: boolean
  data?: unknown
}

export interface ZCodeTurnUsage {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  reasoningTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}

export interface ZCodeTurnCompletedPayload {
  response: string
  tokenCount?: number
  usage?: ZCodeTurnUsage
  toolCallCount?: number
  duration?: number
  resultType:
    | 'success'
    | 'cancelled'
    | 'error_max_turns'
    | 'error_max_budget'
    | 'error_during_execution'
    | 'error_max_tool_calls'
}

export interface ZCodeTurnFailedPayload {
  error: ZCodeErrorPayload
  turnPhase?: string
}

export interface ZCodeModelStreamingPayload {
  assistantMessageId?: string
  delta?: string
  done?: boolean
  kind?: string
  text?: string
  content?: string
}

export interface ZCodeToolUpdatedPayload {
  kind: 'scheduled' | 'started' | 'progress' | 'result' | 'error' | 'batch' | 'raw'
  toolCallId?: string
  toolName?: string
  input?: unknown
  error?: ZCodeErrorPayload
}

export interface ZCodeCheckpointCreatedPayload {
  checkpointId?: string
  id?: string
  messageId?: string
  turnId?: string
  turnIndex?: number
  createdAt?: number | string
}

export interface ZCodeSessionEventEnvelope {
  sessionId: string
  seq?: number
  eventId?: string
  type: string
  payload: unknown
}

export const ZCODE_METHODS = {
  runtimeCapabilities: 'runtime/capabilities',
  sessionCreate: 'session/create',
  sessionResume: 'session/resume',
  sessionSubscribe: 'session/subscribe',
  sessionSend: 'session/send',
  sessionStop: 'session/stop',
  sessionClose: 'session/close',
  sessionReleaseUnderDirectory: 'session/releaseUnderDirectory',
  sessionMessages: 'session/messages',
  sessionFork: 'session/fork',
  mcpList: 'mcp/list',
  providerTestModelConnectivity: 'provider/testModelConnectivity',
  providerUpdateAccountConfig: 'provider/updateAccountConfig',
  providerRefreshRegistry: 'provider/refreshRegistry',
  // Server -> Client 反向请求
  requestRuntimePreferences: 'session/requestRuntimePreferences',
  readReplyLanguage: 'session/readReplyLanguage',
  requestPermission: 'interaction/requestPermission',
  requestUserInput: 'interaction/requestUserInput',
  requestProviderRuntimeHeaders: 'interaction/requestProviderRuntimeHeaders',
  requestOfficialMcpAuthHeaders: 'interaction/requestOfficialMcpAuthHeaders',
  requestCredentialCipher: 'interaction/requestCredentialCipher',
  // Server -> Client 通知
  sessionEvent: 'session/event',
} as const

/**
 * `session/requestRuntimePreferences` 的应答。
 *
 * 服务端按自身版本严格校验该应答，旧版本会以 `unrecognized_keys` 拒绝未知字段。
 * 字段名在此单点声明，应答构造与「版本不匹配」识别共用。
 */
export const ZCODE_RUNTIME_PREFERENCES = {
  nativeSearchEnhancementsEnabled: false,
  toolSearchMode: 'off',
  totalTokensReminderEnabled: false,
  agentAlwaysBackgroundEnabled: false,
  memoryEnabled: false,
  askUserQuestionAutoResolutionEnabled: false,
  modelContextBudgetStrategy: 'preflight-v1',
} as const

export const ZCODE_RUNTIME_PREFERENCE_KEYS: readonly string[] = Object.keys(
  ZCODE_RUNTIME_PREFERENCES,
)
