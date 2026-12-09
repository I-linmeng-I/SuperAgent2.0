/**
 * 工人思考过程流式控制器（编排层纯逻辑，无飞书 SDK 依赖）。
 *
 * 职责：
 * 1. 懒开卡：收到第一条思考或工具事件才向通信层申请流式卡片，纯文本秒回不发空卡；
 * 2. 分段：按 DSH 方式切段 —— 一段推理 = 一段，连续工具调用合并成一段；新段出现时
 *    收起旧段（最新段展开、旧段自动收起），保持卡片可读；
 * 3. 节流合并：工具段高频追加按 `throttleMs`（默认 400ms）合并推送；
 * 4. 容错收口：所有推送异常静默吞掉（绝不拖垮工人主流程）；`finish` 刷完活动段、
 *    收起所有段并把外层总面板标题改为耗时与工具次数。
 */

import {
  clipThinkingContent,
  formatReasoningSegmentTitle,
  formatThinkingHeader,
  formatToolLine,
  formatToolSegmentTitle,
} from '../lark/thinking-card.js'
import type {
  ThinkingSegmentHandle,
  ThinkingSegmentKind,
  ThinkingStreamHandle,
} from '../domain/ports.js'

export interface ThinkingActivityEvent {
  kind: 'tool' | 'reasoning'
  text: string
  /** 仅工具事件：工具名（排版成 `**工具名**`） */
  toolName?: string
  /** 仅工具事件：读取类工具的起始行 */
  lineFrom?: number
  /** 仅工具事件：读取类工具的结束行 */
  lineTo?: number
}

export interface ThinkingStreamController {
  /** 接入运行层事件流 */
  onActivity(event: ThinkingActivityEvent): void
  /** 本棒结束（成功或异常）时调用：刷出末段、收起所有段并折叠外层总面板 */
  finish(outcome?: { failed?: boolean }): Promise<void>
}

export interface ThinkingStreamControllerOptions {
  agent?: string
  /** 实际打开飞书流式思考卡的工厂 */
  open: () => Promise<ThinkingStreamHandle | undefined>
  /** 两次流式推送最小间隔（毫秒），默认 400 */
  throttleMs?: number
  now?: () => number
}

const DEFAULT_THROTTLE_MS = 400
const REASONING_BLOCK_MAX = 2_400
const TOOL_NAME_MAX = 40
const TOOL_TARGET_MAX = 160
/** 段数上限：超过后并入最后一段，防卡片组件数超 200 */
const MAX_SEGMENTS = 40
/** 卡片正文总字数预算：超预算先淘汰最早的已收起段，防卡片 JSON 超 30KB */
const MAX_TOTAL_CHARS = 12_000

interface SegmentRec {
  kind: ThinkingSegmentKind
  handle?: ThinkingSegmentHandle
  text: string
  toolCount: number
  dirty: boolean
  closed: boolean
}

function cleanOneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

function cleanReasoningBlock(text: string, max: number): string {
  const trimmed = text.replace(/\r\n/g, '\n').trim()
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`
}

/** 把工具事件排成 `- **工具名** \`目标\`[, lines A to B]`；没有工具名时退回纯文本 */
function formatToolActivity(event: ThinkingActivityEvent): string {
  const name = event.toolName === undefined ? '' : cleanOneLine(event.toolName, TOOL_NAME_MAX)
  if (name === '') return cleanOneLine(event.text, TOOL_TARGET_MAX)
  const target = cleanOneLine(event.text, TOOL_TARGET_MAX)
  return formatToolLine({
    name,
    ...(target === '' || target === name ? {} : { target }),
    ...(event.lineFrom === undefined ? {} : { lineFrom: event.lineFrom }),
    ...(event.lineTo === undefined ? {} : { lineTo: event.lineTo }),
  })
}

export function createThinkingStreamController(
  options: ThinkingStreamControllerOptions,
): ThinkingStreamController {
  const throttleMs = Math.max(0, options.throttleMs ?? DEFAULT_THROTTLE_MS)
  const now = options.now ?? Date.now
  const startedAt = now()

  const segments: SegmentRec[] = []
  let toolCalls = 0
  let totalChars = 0
  let finished = false
  let handle: ThinkingStreamHandle | undefined
  let opening: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let queue: Promise<void> = Promise.resolve()

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    queue = queue.then(task).catch(() => undefined)
    return queue
  }

  const ensureOpen = (): void => {
    if (handle || opening || finished) return
    opening = enqueue(async () => {
      const opened = await options.open()
      if (opened) handle = opened
    })
  }

  const runningTitle = (rec: SegmentRec): string =>
    rec.kind === 'tool'
      ? formatToolSegmentTitle({ done: false, count: rec.toolCount })
      : formatReasoningSegmentTitle({ done: false })

  const closedTitle = (rec: SegmentRec): string =>
    rec.kind === 'tool'
      ? formatToolSegmentTitle({ done: true, count: rec.toolCount })
      : formatReasoningSegmentTitle({ done: true })

  const scheduleFlush = (): void => {
    if (finished || timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      flushActive()
    }, throttleMs)
    timer.unref?.()
  }

  const flushActive = (): void => {
    const rec = segments[segments.length - 1]
    if (!rec || !rec.dirty) return
    rec.dirty = false
    const content = clipThinkingContent(rec.text)
    enqueue(async () => {
      await rec.handle?.update(content)
    })
  }

  const closeSegment = (rec: SegmentRec): void => {
    if (rec.closed) return
    rec.closed = true
    enqueue(async () => {
      await rec.handle?.close(closedTitle(rec))
    })
  }

  /** 超预算时淘汰最早的已收起段（活动段永不淘汰） */
  const evictIfNeeded = (): void => {
    while (totalChars > MAX_TOTAL_CHARS) {
      const idx = segments.findIndex((seg) => seg.closed)
      if (idx < 0) break
      const removed = segments.splice(idx, 1)[0]
      if (!removed) break
      totalChars -= removed.text.length
      enqueue(async () => {
        await removed.handle?.remove()
      })
    }
  }

  /** 开一个新段：先刷出并收起活动段，再追加（新段展开、旧段收起） */
  const pushSegment = (kind: ThinkingSegmentKind, initialText: string): void => {
    const last = segments[segments.length - 1]
    if (segments.length >= MAX_SEGMENTS && last) {
      mergeIntoLast(kind, initialText)
      return
    }
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (last) {
      flushActive()
      closeSegment(last)
    }

    const rec: SegmentRec = {
      kind,
      text: initialText,
      toolCount: kind === 'tool' ? 1 : 0,
      dirty: false,
      closed: false,
    }
    segments.push(rec)
    totalChars += initialText.length
    const title = runningTitle(rec)
    ensureOpen()
    enqueue(async () => {
      if (!handle) return
      const opened = await handle.appendSegment(kind, title)
      if (!opened) return
      rec.handle = opened
      await opened.update(clipThinkingContent(rec.text))
    })
    evictIfNeeded()
  }

  /** 段数达上限后的降级：并入最后一段，不再新增折叠块 */
  const mergeIntoLast = (kind: ThinkingSegmentKind, text: string): void => {
    const last = segments[segments.length - 1]
    if (!last) return
    last.text = last.text ? `${last.text}\n\n${text}` : text
    if (kind === 'tool') last.toolCount += 1
    totalChars += text.length
    last.dirty = true
    scheduleFlush()
    evictIfNeeded()
  }

  return {
    onActivity(event: ThinkingActivityEvent): void {
      if (finished) return
      if (event.kind === 'tool') {
        const line = formatToolActivity(event)
        if (line === '') return
        toolCalls += 1
        const last = segments[segments.length - 1]
        if (last && last.kind === 'tool' && !last.closed) {
          last.text = last.text ? `${last.text}\n${line}` : line
          last.toolCount += 1
          totalChars += line.length + 1
          last.dirty = true
          scheduleFlush()
          evictIfNeeded()
          return
        }
        pushSegment('tool', line)
        return
      }

      const block = cleanReasoningBlock(event.text, REASONING_BLOCK_MAX)
      if (!block) return
      pushSegment('reasoning', block)
    },

    async finish(outcome?: { failed?: boolean }): Promise<void> {
      if (finished) return
      finished = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      // 等待可能正在进行的开卡和前序更新落地
      await opening?.catch(() => undefined)
      await queue
      if (!handle) return

      // 先把活动段尚未刷出的内容写出去，再统一收起所有段
      flushActive()
      await queue
      for (const rec of segments) closeSegment(rec)
      await queue

      const header = formatThinkingHeader({
        ...(options.agent ? { agent: options.agent } : {}),
        done: true,
        elapsedMs: Math.max(0, now() - startedAt),
        toolCalls,
        ...(outcome?.failed ? { failed: true } : {}),
      })
      await enqueue(async () => {
        await handle?.finish(header)
      })
    },
  }
}
