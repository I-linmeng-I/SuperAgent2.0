/**
 * 结构化 JSON outputs 的两级兜底：
 * 1. 确定性剥离（零 LLM）：去 `<think>` 标签、去 markdown 代码围栏、提取首个平衡 `{...}`；
 * 2. 一次性裸 OpenAI `/chat/completions` 格式修复：无 tools / 无 mcp / 无 skill / 无系统提示词，
 *    只注入一句修正格式的 user 消息。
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

/**
 * 确定性清洗：去除思维链标签、markdown 代码围栏，并尽量提取首个合法 JSON 对象串。
 */
export function extractJsonCandidate(raw: string): string {
  let cleaned = raw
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
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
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

  let fixed: string
  try {
    fixed = await input.completion({
      projectId: input.projectId,
      messages: [{ role: 'user', content: parts.join('\n') }],
      timeoutMs: input.timeoutMs ?? DEFAULT_REPAIR_TIMEOUT_MS,
    })
  } catch (error) {
    // 裸 OpenAI 代理偶发 502/503/429 抖动，短退避重发一次；非瞬态直接上抛
    const msg = error instanceof Error ? error.message : String(error)
    if (!/\b(?:429|502|503|504)\b|fetch failed|econnreset|socket hang up/i.test(msg)) {
      throw error
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000))
    fixed = await input.completion({
      projectId: input.projectId,
      messages: [{ role: 'user', content: parts.join('\n') }],
      timeoutMs: input.timeoutMs ?? DEFAULT_REPAIR_TIMEOUT_MS,
    })
  }

  if (input.schema) {
    const check = tryParseStructuredText(fixed, input.schema)
    if (!check.ok) {
      throw new Error(`JSON 格式修复后仍未通过校验: ${check.reason}`)
    }
    return check.text
  }

  return extractJsonCandidate(fixed)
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
