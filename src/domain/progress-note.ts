/**
 * 长轮进度播报的文案渲染（docs/orchestration.md §9.2）。
 *
 * 纯函数、零 LLM：输入是执行层的运行中快照，输出一段 markdown 文本。
 * 三条硬约束：
 * 1. **不 @ 用户** —— 走 `sendToTask`，每 N 分钟一条，@ 会把通知推成骚扰；
 * 2. 思考链只取**末尾** N 字并压平换行：生推理可能几千字，还带代码块；
 * 3. 只发飞书，**绝不落库**（不写 `raw_turns` / 记忆）—— 否则下一棒 `resume`
 *    时工人会读到自己的「剧透」，审计上下文也被污染。
 */

export interface ProgressNoteInput {
  elapsedMs: number
  toolCalls: number
  /** 最近一次工具调用的人读摘要（路径 / 命令） */
  lastTool?: string
  /** 最近一个推理块末尾（执行层已截到 2000 字内） */
  reasoningTail?: string
  /** 最近一条助手消息末尾（无推理块时兜底） */
  textTail?: string
  /** 思考链末尾保留字数；`0` = 不附 */
  reasoningChars?: number
}

const DEFAULT_REASONING_CHARS = 300
const LINE_MAX = 400

/** 毫秒 → `45s` / `12m40s`（与 `/status` 同口径） */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return rest === 0 ? `${minutes}m` : `${minutes}m${rest}s`
}

/** 折叠换行与多余空白，去掉代码块围栏 —— 播报里不能出现多行代码 */
function flatten(text: string): string {
  return text
    .replace(/```[a-zA-Z0-9_-]*\n?/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 取**末尾** N 个字符（超长时前面加省略号） */
function clipTail(text: string, max: number): string {
  const chars = [...text]
  if (chars.length <= max) return chars.join('')
  return `…${chars.slice(chars.length - max).join('')}`
}

/**
 * 渲染播报文本。
 *
 * 只有 `elapsedMs + toolCalls` 是必填的：上游不输出推理、本棒还没产出消息时
 * 依然要能出一行「还在跑」，那本身就是用户最缺的信息。
 */
export function renderProgressNote(input: ProgressNoteInput): string {
  const lines = [
    `⏳ 工人还在跑（已 ${formatElapsed(input.elapsedMs)}，工具 ${input.toolCalls} 次）`,
  ]
  if (input.lastTool !== undefined && flatten(input.lastTool) !== '') {
    lines.push(`最近在做：${clipTail(flatten(input.lastTool), LINE_MAX)}`)
  }

  const chars = input.reasoningChars ?? DEFAULT_REASONING_CHARS
  const reasoning = chars > 0 && input.reasoningTail ? flatten(input.reasoningTail) : ''
  if (reasoning !== '') {
    lines.push(`思考链（末尾）：${clipTail(reasoning, chars)}`)
    return lines.join('\n')
  }

  const text = input.textTail ? flatten(input.textTail) : ''
  if (text !== '') {
    lines.push(`最近产出（末尾）：${clipTail(text, Math.max(chars, DEFAULT_REASONING_CHARS))}`)
  }
  return lines.join('\n')
}
