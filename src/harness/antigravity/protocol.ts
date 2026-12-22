/**
 * Antigravity 协议类型声明（ACP：`agy acp`，stdio JSON-RPC 2.0 NDJSON）。
 *
 * 全部角色（router / planner / worker / memory）都走 ACP。
 * 只声明本适配器实际用到的帧、方法、事件，不搬运整份协议。
 */

export const ANTIGRAVITY_ACP_METHODS = {
  initialize: 'initialize',
  sessionNew: 'session/new',
  sessionLoad: 'session/load',
  sessionResume: 'session/resume',
  sessionFork: 'session/fork',
  sessionPrompt: 'session/prompt',
  sessionCancel: 'session/cancel',
  sessionClose: 'session/close',
  sessionSetMode: 'session/set_mode',
  sessionSetConfigOption: 'session/set_config_option',
  sessionUpdate: 'session/update',
  requestPermission: 'session/request_permission',
} as const

export interface AntigravityRpcErrorBody {
  code: number
  message: string
  data?: unknown
}

export interface AntigravityModelOption {
  modelId: string
  name?: string
}

export interface AntigravityConfigOptionValue {
  value: string
  name?: string
  description?: string
}

export interface AntigravityConfigOption {
  id: string
  name?: string
  category?: string
  type?: string
  currentValue?: string
  options?: AntigravityConfigOptionValue[]
}

export interface AntigravitySessionModels {
  availableModels?: AntigravityModelOption[]
  currentModelId?: string
}

export interface AntigravitySessionModeInfo {
  currentModeId?: string
  availableModes?: Array<{ id: string; name?: string; description?: string }>
}

export interface AntigravitySessionNewResult {
  sessionId: string
  models?: AntigravitySessionModels
  modes?: AntigravitySessionModeInfo
  configOptions?: AntigravityConfigOption[]
}

export interface AntigravityTurnUsage {
  inputTokens?: number
  outputTokens?: number
  cachedReadTokens?: number
  cachedWriteTokens?: number
  thoughtTokens?: number
  totalTokens?: number
}

export interface AntigravityPromptResult {
  stopReason?: string
  usage?: AntigravityTurnUsage
}

export type AntigravityForkResult = AntigravitySessionNewResult

export interface AntigravityTextChunkUpdate {
  sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk' | 'user_message_chunk'
  content?: { type?: string; text?: string }
  messageId?: string
}

export interface AntigravityToolUpdate {
  sessionUpdate: 'tool_call' | 'tool_call_update'
  toolCallId?: string
  name?: string
  kind?: string
  status?: string
  title?: string
  args?: unknown
  rawInput?: unknown
  rawOutput?: { output?: string; exit_code?: number } | unknown
  content?: Array<{ type?: string; content?: { type?: string; text?: string } }>
}

export interface AntigravityUsageUpdate {
  sessionUpdate: 'usage_update'
  used?: number
  size?: number
}

export type AntigravityAcpUpdate =
  | AntigravityTextChunkUpdate
  | AntigravityToolUpdate
  | AntigravityUsageUpdate
  | { sessionUpdate: string; [key: string]: unknown }

export interface AntigravityPermissionOption {
  optionId: string
  name?: string
  kind?: string
}

export interface AntigravityPermissionRequestParams {
  sessionId?: string
  toolCall?: { name?: string; title?: string; kind?: string }
  options?: AntigravityPermissionOption[]
}

export interface AntigravityPermissionResponse {
  outcome:
    | { outcome: 'selected'; optionId: string }
    | { outcome: 'cancelled' }
}
