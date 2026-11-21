/**
 * Copilot CLI 流式输出 → 结构化结果。
 *
 * 契约：`--output-format json` 输出 JSONL，每行一个 JSON 对象。
 * 依据 `copilot --help` 原文：`'json' (JSONL, one JSON object per line)`。
 *
 * 事件字段名 **未验证**：本机 `copilot` 未登录，采不到真实样本。因此不硬编码事件表，
 * 而是按「可识别字段」归类，无法识别的行原样留在 `raw` / `unparsed` 里。
 *
 * 关键防线：字段猜错的后果是「空 text + 正常 exitCode」，上层无法察觉。
 * 所以 `finish()` 末尾有硬断言：收到过 JSON 事件，却既没有文本也没有错误 → 抛 `ParseError`。
 *
 * 验证方式（有凭据后一次即可）：
 *   copilot -p "reply with: ok" --output-format json --no-color
 * 把输出喂给 `parseOutput()`，据实收紧下方字段候选表。
 *
 * 边界：不解析展示句格式（`[agent] 我完成了…` 由 planner 决策直接生成），不重试，不判断业务。
 */

/** 一次工具调用的记录 */
export interface ToolCall {
  name: string
  input: unknown
  id?: string
}

/** 一次 CLI 运行的归一化结果 */
export interface AgentRunResult {
  /** 助手文本 = 最后一条整段消息 + 其后的增量。混流时两者都保留，不再二选一 */
  text: string
  toolCalls: ToolCall[]
  /** 识别为错误事件的消息；非空即视为本次运行失败，即使 exitCode 是 0 */
  errors: string[]
  /** 进程退出码；被信号终止时为 null */
  exitCode: number | null
  signal: NodeJS.Signals | null
  /** 是否为 spawn.ts 超时强杀。缺失这一位时「跑完了」和「被杀了」无法区分 */
  timedOut: boolean
  /** stderr 原文，超上限后被截断并带标记 */
  stderr: string
  /** 每个成功解析的 JSON 值，原样保留 */
  raw: unknown[]
  /** 不是 JSON 的行（含混入 stdout 的提示文本），原样保留 */
  unparsed: string[]
}

/**
 * 拿到了 JSON 事件，却解析不出任何文本与错误。
 * 这几乎一定是字段候选表与实际事件不匹配，必须失败而不是返回空文本。
 */
export class ParseError extends Error {
  readonly detail: { rawCount: number; unparsedCount: number; sample: string }

  constructor(message: string, detail: { rawCount: number; unparsedCount: number; sample: string }) {
    super(message)
    this.name = 'ParseError'
    this.detail = detail
  }
}

export interface FinishMeta {
  exitCode: number | null
  signal: NodeJS.Signals | null
  timedOut?: boolean
  stderr?: string
  /** true 时跳过「有事件无文本」断言，只给日志回放用 */
  lenient?: boolean
}

export interface JsonlParser {
  /** 喂入任意切分的输出片段，内部按行缓冲 */
  push(chunk: string): void
  /** 结束解析，产出结果；字段表失配时抛 ParseError */
  finish(meta: FinishMeta): AgentRunResult
}

type Json = Record<string, unknown>

/* 字段候选表。名字按「常见命名」列出，命中任意一个即归类；全部 未验证。 */
const ENVELOPE_KEYS = ['data', 'payload', 'properties', 'event'] as const
const NESTED_KEYS = ['message', 'output', 'result', 'response'] as const
const TYPE_KEYS = ['type', 'kind', 'eventType'] as const
const DELTA_KEYS = ['deltaContent', 'textDelta', 'contentDelta', 'delta'] as const
const MESSAGE_KEYS = ['content', 'text', 'message', 'output', 'result', 'response'] as const
const TOOL_NAME_KEYS = ['toolName', 'tool_name', 'tool'] as const
const TOOL_INPUT_KEYS = ['toolInput', 'arguments', 'args', 'input', 'parameters', 'params'] as const
const TOOL_ID_KEYS = ['toolCallId', 'tool_call_id', 'callId', 'id'] as const
const ERROR_TEXT_KEYS = ['message', 'text', 'detail', 'reason'] as const

/* 事件类型判定。用词边界，避免 'terror' 之类被当成 error */
const ERROR_TYPE_RE = /(^|[^a-z])(error|failed|failure|denied|rejected)([^a-z]|$)/
const TOOL_TYPE_RE = /(^|[^a-z])(tool|function_call|tool_call)([^a-z]|$)/

const ANSI_RE = /\u001B\[[0-9;]*[A-Za-z]/g

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 取值候选：本体 + 一层信封 + 二层嵌套消息，最多两层，避免深挖未知结构 */
function candidates(value: Json, depth = 0): Json[] {
  const out: Json[] = [value]
  if (depth >= 2) return out
  for (const key of [...ENVELOPE_KEYS, ...NESTED_KEYS]) {
    const inner = value[key]
    if (isRecord(inner)) out.push(...candidates(inner, depth + 1))
  }
  return out
}

function firstString(source: Json, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const found = source[key]
    if (typeof found === 'string' && found.length > 0) return found
  }
  return undefined
}

function firstPresent(source: Json, keys: readonly string[]): { present: boolean; value: unknown } {
  for (const key of keys) {
    if (key in source) return { present: true, value: source[key] }
  }
  return { present: false, value: undefined }
}

class JsonlParserImpl implements JsonlParser {
  private buffer = ''
  private readonly raw: unknown[] = []
  private readonly unparsed: string[] = []
  private readonly toolCalls: ToolCall[] = []
  private readonly errors: string[] = []
  /** 流式增量，遇到整段消息时清空 */
  private pendingDeltas: string[] = []
  /** 最后一条整段消息，其后到达的增量仍会追加 */
  private lastMessage: string | undefined

  push(chunk: string): void {
    this.buffer += chunk
    let index = this.buffer.indexOf('\n')
    while (index !== -1) {
      const line = this.buffer.slice(0, index)
      this.buffer = this.buffer.slice(index + 1)
      this.consumeLine(line)
      index = this.buffer.indexOf('\n')
    }
  }

  finish(meta: FinishMeta): AgentRunResult {
    // 末尾没有换行的残留行也要处理，否则最后一条事件会丢
    const tail = this.buffer
    this.buffer = ''
    if (tail.length > 0) this.consumeLine(tail)

    const text = `${this.lastMessage ?? ''}${this.pendingDeltas.join('')}`

    if (meta.lenient !== true && this.raw.length > 0 && text.length === 0 && this.errors.length === 0) {
      const sample = JSON.stringify(this.raw[this.raw.length - 1] ?? null).slice(0, 500)
      throw new ParseError(
        `输出含 ${this.raw.length} 条 JSON 事件，但没有解析出任何文本与错误：字段候选表与实际事件不匹配。` +
          `用 --output-format json 采样一次并更新候选表。最后一条事件：${sample}`,
        { rawCount: this.raw.length, unparsedCount: this.unparsed.length, sample },
      )
    }

    return {
      text,
      toolCalls: this.toolCalls,
      errors: this.errors,
      exitCode: meta.exitCode,
      signal: meta.signal,
      timedOut: meta.timedOut === true,
      stderr: meta.stderr ?? '',
      raw: this.raw,
      unparsed: this.unparsed,
    }
  }

  private consumeLine(rawLine: string): void {
    const line = rawLine.replace(ANSI_RE, '').trim()
    if (line.length === 0) return

    let value: unknown
    try {
      value = JSON.parse(line)
    } catch {
      // 非 JSON 行：可能是 stderr 混入或 CLI 提示，原样保留
      this.unparsed.push(line)
      return
    }
    this.consumeValue(value)
  }

  private consumeValue(value: unknown): void {
    this.raw.push(value)
    if (typeof value === 'string') {
      // 裸字符串行当作整段消息
      this.pushMessage(value)
      return
    }
    if (!isRecord(value)) return

    const views = candidates(value)
    const type = firstString(value, TYPE_KEYS)?.toLowerCase() ?? ''
    const isTool = TOOL_TYPE_RE.test(type)

    // 1. 错误事件：绝不能被当成最终答案
    if (ERROR_TYPE_RE.test(type)) {
      this.errors.push(this.errorText(views) ?? JSON.stringify(value).slice(0, 2000))
      return
    }

    // 2. 工具调用。与文本互不排斥：同一行可同时产出 toolCall 与文本
    this.collectToolCall(views, isTool)

    // 工具事件里的 output/result 是工具输出，不是助手回答
    if (isTool) return

    // 3. 增量文本
    for (const view of views) {
      const delta = firstString(view, DELTA_KEYS)
      if (delta === undefined) continue
      this.pendingDeltas.push(delta)
      return
    }

    // 4. 整段文本：覆盖此前增量，且后续增量继续追加
    for (const view of views) {
      const message = firstString(view, MESSAGE_KEYS)
      if (message === undefined) continue
      this.pushMessage(message)
      return
    }
  }

  private pushMessage(message: string): void {
    this.lastMessage = message
    this.pendingDeltas = []
  }

  private collectToolCall(views: Json[], isTool: boolean): void {
    for (const view of views) {
      const name = firstString(view, TOOL_NAME_KEYS)
      if (name === undefined) continue
      const input = firstPresent(view, TOOL_INPUT_KEYS)
      if (!input.present && !isTool) continue
      this.toolCalls.push({ name, input: input.value, id: firstString(view, TOOL_ID_KEYS) })
      return
    }
  }

  private errorText(views: Json[]): string | undefined {
    for (const view of views) {
      const error = view['error']
      if (typeof error === 'string' && error.length > 0) return error
      if (isRecord(error)) {
        const inner = firstString(error, ERROR_TEXT_KEYS)
        if (inner !== undefined) return inner
      }
      if (view['isError'] === true) {
        const inner = firstString(view, MESSAGE_KEYS)
        if (inner !== undefined) return inner
      }
    }
    return undefined
  }
}

export function createJsonlParser(): JsonlParser {
  return new JsonlParserImpl()
}

/** 一次性解析已完整的输出文本，主要给日志回放与手工核对用 */
export function parseOutput(
  output: string,
  meta: {
    exitCode?: number | null
    signal?: NodeJS.Signals | null
    timedOut?: boolean
    stderr?: string
    lenient?: boolean
  } = {},
): AgentRunResult {
  const parser = createJsonlParser()
  parser.push(output)
  return parser.finish({
    exitCode: meta.exitCode ?? 0,
    signal: meta.signal ?? null,
    timedOut: meta.timedOut,
    stderr: meta.stderr,
    lenient: meta.lenient,
  })
}
