/**
 * Antigravity 协议类型声明。
 *
 * 两条线：
 * - ACP 线（`agy acp`，stdio JSON-RPC 2.0 NDJSON）：worker 等有工具角色的长会话；
 * - headless 线（`agy --input-format stream-json --output-format stream-json`）：零工具 + 需要
 *   结构化输出的角色（router / planner / memory）。
 *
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

// ---------------------------------------------------------------------------
// headless（stream-json）
// ---------------------------------------------------------------------------

export interface AntigravityHeadlessUsage {
  input_tokens?: number
  output_tokens?: number
  thinking_tokens?: number
  cache_read_tokens?: number
  total_tokens?: number
}

export interface AntigravityHeadlessResult {
  conversation_id?: string
  status?: string
  response?: string
  error?: string
  structured_output?: unknown
  json_schema?: unknown
  duration_seconds?: number
  num_turns?: number
  usage?: AntigravityHeadlessUsage
  finished_reason?: string
}

export interface AntigravityHeadlessInit {
  conversation_id?: string
  cwd?: string
  tools?: string[]
  permission_mode?: string
  model?: string
  agent?: string
}

export interface AntigravityHeadlessStepUpdate {
  conversation_id?: string
  step_index?: number
  state?: string
  step_type?: string
  tool_name?: string
  text_delta?: string
  tool_info?: { name?: string; parameters?: unknown; output?: string }
  usage?: AntigravityHeadlessUsage
}

export interface AntigravityHeadlessEvent {
  event?: string
  conversation_id?: string
  init?: AntigravityHeadlessInit
  step_update?: AntigravityHeadlessStepUpdate
  result?: AntigravityHeadlessResult
}
