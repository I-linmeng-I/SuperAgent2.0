/**
 * 结构化 JSON outputs 的三级兜底：
 * 1. 确定性剥离（零 LLM）：去工具调用标记（DSML）、去 `<think>` 标签、去 markdown 代码围栏、提取首个平衡 `{...}`；
 * 2. 一次性裸 OpenAI `/chat/completions` 格式修复：无 tools / 无 mcp / 无 skill / 无系统提示词，
 *    只注入一句修正格式的 user 消息；
 * 3. 强制工具调用的结构化恢复（方案 3）：带**原始提问**走 `tools` + `tool_choice`，把 schema 变成硬约束重做一次。
 *
 * 供 `harness/`（`session.ts` / `router.ts`）、`agents/`（`planner` / `router` / `memory-agent`）共用。
 */

import type { StructuredOutputSchema } from './types.js'

/** 裸 OpenAI 格式修复调用口（结构兼容 `flows/progress-file.ts` 的 `ChatCompletion`） */
export type JsonRepairCompletion = (input: {
  readonly projectId: string
  readonly messages: readonly { role: 'system' | 'user' | 'assistant'; content: string }[]
  readonly timeoutMs: number
}) => Promise<string>

/** 强制一次工具调用（`tool_choice.type='function'`）所要求的函数签名 */
export interface ForcedToolCall {
  name: string
  description: string
  parameters: Record<string, unknown>
}

/**
 * 裸补全口，可选强制工具调用（router 判定用）。
 *
 * 为什么不用 `responseSchema`：三套 harness 对它的处理不一致（copilot 发
 * `response_format`、codex 发 `outputSchema`、zcode 完全不发），同一个模型在不同
 * 机器上结果就不一样。`tools` + `tool_choice` 是 OpenAI 兼容协议里最底层的约束，
 * 不经过任何 harness 的转译，故这里直接下沉到裸 HTTP。
 *
 * 给了 `forcedTool` 就必须发 `tools` + `tool_choice`，并从
 * `choices[0].message.tool_calls[0].function.arguments` 取结果（返回该 JSON 串）。
 */
export type StructuredCompletion = (input: {
  readonly projectId: string
  readonly messages: readonly { role: 'system' | 'user' | 'assistant'; content: string }[]
  readonly timeoutMs: number
  readonly forcedTool?: ForcedToolCall
  readonly maxTokens?: number
  readonly temperature?: number
}) => Promise<string>

const DEFAULT_REPAIR_TIMEOUT_MS = 30_000
const RAW_TEXT_MAX_CHARS = 24_000

/** 强制工具调用的函数名：恢复口与实现方共用，避免两边写岔。 */
export const STRUCTURED_TOOL_NAME = 'submit_structured_result'

/** 由 schema 生成强制工具调用签名（`parameters` 即 JSON Schema）。 */
export function buildForcedTool(schema: StructuredOutputSchema): ForcedToolCall {
  return {
    name: STRUCTURED_TOOL_NAME,
    description: '把结构化结果按下方 JSON Schema 填入函数参数提交；不要输出任何解释文字。',
    parameters: schema.toJSONSchema(),
  }
}

/** 裸补全请求（`repairJsonWithApi` / `recoverStructuredWithApi` 共用）。 */
type CompletionRequest = {
  readonly projectId: string
  readonly messages: readonly { role: 'system' | 'user' | 'assistant'; content: string }[]
  readonly timeoutMs: number
  readonly forcedTool?: ForcedToolCall
}

/** 裸 OpenAI 代理偶发 429/502/503/504 抖动，短退避重发一次；非瞬态直接上抛。 */
async function completeWithTransientRetry(
  completion: (input: CompletionRequest) => Promise<string>,
  request: CompletionRequest,
): Promise<string> {
  try {
    return await completion(request)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    if (!/\b(?:429|502|503|504)\b|fetch failed|econnreset|socket hang up/i.test(msg)) {
      throw error
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    return completion(request)
  }
}

/**
 * DSML / 工具调用标记：模型拿不到可用工具时，会把「想调工具」的意图当纯文本吐出来
 * （DeepSeek 系的 DSML 标记，形如 `<｜DSML｜ invoke name="bash">`；竖线有全角 `｜`
 * 与 ASCII `|` 两种写法）。它既不是 JSON，混在正文里也会把平衡括号提取带偏。
 *
 * 非全局，供 `hasToolCallMarkers` 的 `test()` 安全复用（`g` 正则带 `lastIndex` 状态）。
 */
const TOOL_CALL_MARKER = /[|｜]\s*DSML\s*[|｜]/i

/** 文本里是否出现 DSML 工具调用标记 */
export function hasToolCallMarkers(text: string): boolean {
  return TOOL_CALL_MARKER.test(text)
}

/**
 * 确定性剥离 DSML 工具调用标记。
 *
 * 逐行丢弃带标记的行：参数值往往与标记同行、自身没有可剥的标记
 * （`<｜DSML｜parameter name="city">北京</｜DSML｜parameter>`），只剥标签会留下孤立的
 * 参数值；整行丢弃才干净。真正的决策 JSON 不会与工具调用标记同行。
 */
export function stripToolCallMarkers(text: string): string {
  return text
    .split('\n')
    .filter((line) => !TOOL_CALL_MARKER.test(line))
    .join('\n')
}

/**
 * 确定性清洗：去除工具调用标记、思维链标签、markdown 代码围栏，并尽量提取首个合法 JSON 对象串。
 */
export function extractJsonCandidate(raw: string): string {
  let cleaned = stripToolCallMarkers(raw)
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
    .replace(/<thinking\b[^>]*>[\s\S]*?<\/thinking>/gi, '')
    .replace(/<think\b[^>]*>[\s\S]*$/gi, '')
    .replace(/<thinking\b[^>]*>[\s\S]*$/gi, '')
    .trim()

  const wholeFence = cleaned.match(/^```(?:json|JSON)?\s*([\s\S]*?)\s*```$/)
  if (wholeFence && wholeFence[1] !== undefined) {
    cleaned = wholeFence[1].trim()
  } else {
    const innerFence = cleaned.match(/```(?:json|JSON)?\s*([\s\S]*?)\s*```/)
    if (innerFence && innerFence[1] !== undefined) {
      cleaned = innerFence[1].trim()
    }
  }

  try {
    JSON.parse(cleaned)
    return cleaned
  } catch {
    const extracted = extractFirstJsonObject(cleaned)
    return extracted ?? cleaned
  }
}

/** 从混杂文本中提取第一个括号平衡的 JSON 对象片段。 */
export function extractFirstJsonObject(text: string): string | null {
  const start = text.indexOf('{')
  if (start === -1) return null

  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0) {
        return text.slice(start, i + 1)
      }
    }
  }
  return null
}

/**
 * 尝试用确定性剥离 + `JSON.parse` + `schema.parse` 恢复结构化文本。
 */
export function tryParseStructuredText(
  raw: string,
  schema: StructuredOutputSchema,
): { ok: true; text: string } | { ok: false; reason: string } {
  const candidate = extractJsonCandidate(raw)
  try {
    const parsed = JSON.parse(candidate) as unknown
    const validated = schema.parse(parsed)
    return { ok: true, text: JSON.stringify(validated) }
  } catch (error) {
    const base = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      // 工具调用标记泄漏是「模型没按约定出 JSON」里最常见、也最该说清的一类：
      // 光看 JSON.parse 的报错用户只会一头雾水。
      reason: hasToolCallMarkers(raw)
        ? `模型输出的是工具调用标记（DSML）而非决策 JSON：${base}`
        : base,
    }
  }
}

/**
 * 调一次裸 OpenAI `/chat/completions` 接口修正 JSON 格式。
 * 无 tools、无 mcp、无 skill、无 system prompt，只发一条修正格式的 user 消息。
 */
export async function repairJsonWithApi(input: {
  projectId: string
  rawText: string
  errorReason: string
  completion: JsonRepairCompletion
  schema?: StructuredOutputSchema
  schemaHint?: string
  timeoutMs?: number
}): Promise<string> {
  const trimmedRaw =
    input.rawText.length > RAW_TEXT_MAX_CHARS
      ? input.rawText.slice(0, RAW_TEXT_MAX_CHARS)
      : input.rawText

  const parts: string[] = [
    '请将下面这段文本修正为严格合法的单个纯 JSON 对象。不要修改原有字段含义和值，不要输出 markdown 代码围栏，不要添加任何解释文字。',
    '',
    `[解析错误] ${input.errorReason}`,
  ]
  if (input.schema) {
    parts.push('', '[JSON Schema]', JSON.stringify(input.schema.toJSONSchema()))
  } else if (input.schemaHint) {
    parts.push('', `[目标格式] ${input.schemaHint}`)
  }
  parts.push('', '[原始文本]', trimmedRaw)

  const fixed = await completeWithTransientRetry(input.completion, {
    projectId: input.projectId,
    messages: [{ role: 'user', content: parts.join('\n') }],
    timeoutMs: input.timeoutMs ?? DEFAULT_REPAIR_TIMEOUT_MS,
  })

  if (input.schema) {
    const check = tryParseStructuredText(fixed, input.schema)
    if (!check.ok) {
      throw new Error(`JSON 格式修复后仍未通过校验: ${check.reason}`)
    }
    return check.text
  }

  return extractJsonCandidate(fixed)
}

/**
 * 方案 3：**把 schema 当硬约束**的结构化恢复（`tools` + `tool_choice` 强制一次函数调用）。
 *
 * 与 `repairJsonWithApi` 的区别不是措辞，而是约束层级：文本修复只把 schema 写进提示词
 * （软约束），模型仍可能吐围栏、工具调用标记或散文；这里用 `tool_choice.type='function'`
 * 逼它把结果填进函数参数 —— 这是 OpenAI 兼容协议里最底层的约束，不经过任何 harness
 * 转译，所以对 ZCode 这类「完全不发 `response_format`」的执行端同样有效。
 *
 * **必须带原始提问**：文本修复只能改格式、恢复不了内容（DSML 泄漏时那段原文里根本没有
 * 决策）；有了原始提问才能重做一次判断。
 */
export async function recoverStructuredWithApi(input: {
  projectId: string
  /** 原始提问全文（角色块已含在末尾） */
  prompt: string
  /** 上一次的原始输出（作为「上次答错了」的对照） */
  rawText: string
  errorReason: string
  schema: StructuredOutputSchema
  completion: StructuredCompletion
  timeoutMs?: number
}): Promise<string> {
  const trimmedRaw =
    input.rawText.length > RAW_TEXT_MAX_CHARS
      ? input.rawText.slice(0, RAW_TEXT_MAX_CHARS)
      : input.rawText

  const parts: string[] = [
    `请重新给出结果，并且**只通过调用 ${STRUCTURED_TOOL_NAME} 函数**提交：函数参数必须符合随附的 JSON Schema。`,
    '',
    `[上次输出的问题] ${input.errorReason}`,
  ]
  if (trimmedRaw.trim() !== '') parts.push(`[上次的输出] ${trimmedRaw}`)
  parts.push('', '[任务与材料]', input.prompt)

  const args = await completeWithTransientRetry(input.completion, {
    projectId: input.projectId,
    messages: [{ role: 'user', content: parts.join('\n') }],
    timeoutMs: input.timeoutMs ?? DEFAULT_REPAIR_TIMEOUT_MS,
    forcedTool: buildForcedTool(input.schema),
  })

  const check = tryParseStructuredText(args, input.schema)
  if (!check.ok) {
    throw new Error(`强制工具调用返回的参数未通过校验: ${check.reason}`)
  }
  return check.text
}

const RAW_STRUCTURED_TEXT = Symbol('rawStructuredText')

interface RawTextCarrier {
  [RAW_STRUCTURED_TEXT]?: string
}

/** 把解析失败时的模型原始输出附着在错误对象上，供上层一次性 API 修复使用。 */
export function attachRawStructuredText<T extends object>(error: T, rawText: string): T {
  ;(error as RawTextCarrier)[RAW_STRUCTURED_TEXT] = rawText
  return error
}

/** 读取附着在错误对象上的模型原始输出。 */
export function readRawStructuredText(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const value = (error as RawTextCarrier)[RAW_STRUCTURED_TEXT]
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}
