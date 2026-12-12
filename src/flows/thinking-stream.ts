/**
 * 工人思考过程流式控制器（编排层纯逻辑，无飞书 SDK 依赖）。
 *
 * 职责：
 * 1. 懒开卡：收到第一条思考或工具事件才向通信层申请流式卡片，纯文本秒回不发空卡；
 * 2. 分段：按 DSH 方式切段 —— 一段推理 = 一段，连续工具调用合并成一段；新段出现时
 *    收起旧段（最新段展开、旧段自动收起），保持卡片可读；**终端（shell）命令各自成段**，
 *    标题是命令本身（`▶ **Terminal** cmd`），正文只留输出末尾若干行；
 * 3. 节流合并：工具段高频追加按 `throttleMs`（默认 400ms）合并推送；
 * 4. 容错收口：所有推送异常静默吞掉（绝不拖垮工人主流程）；`finish` 刷完活动段、
 *    收起所有段并把外层总面板标题改为耗时与工具次数。
 */

import {
  clipThinkingContent,
  formatReasoningSegmentTitle,
  formatTerminalOutput,
  formatTerminalTitle,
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
  kind: 'tool' | 'reasoning' | 'tool-result'
  text: string
  /** 仅工具事件：工具名（排版成 `**工具名**`） */
  toolName?: string
  /** 仅工具事件：读取类工具的起始行 */
  lineFrom?: number
  /** 仅工具事件：读取类工具的结束行 */
  lineTo?: number
  /** 仅工具事件：终端 / shell 类工具（各自成段） */
  shell?: boolean
  /** 仅终端结果：命令是否失败（取运行时自己的成败判定） */
  ok?: boolean
  /** 仅终端结果：命令输出原文 */
  output?: string
  /** 仅终端结果：命令原文 */
  command?: string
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
  /** 本卡此前已消耗的时间（毫秒）：接管编排层预开的「已收到」占位卡时把计时接上，秒数不倒退 */
  elapsedMs?: number
  now?: () => number
}

const DEFAULT_THROTTLE_MS = 400
/** 外层标题的刷新节律：纯长命令跑着时秒数也要走，所以不挂在活动事件上 */
const HEADER_HEARTBEAT_MS = 5_000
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
  /** 终端段（shell 命令）：命令 + 结束状态；正文是输出末尾若干行 */
  terminal?: { command: string; ok?: boolean }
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
  const startedAt = now() - Math.max(0, options.elapsedMs ?? 0)

  const segments: SegmentRec[] = []
  let toolCalls = 0
  let totalChars = 0
  let finished = false
  let handle: ThinkingStreamHandle | undefined
  let opening: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let queue: Promise<void> = Promise.resolve()

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    queue = queue.then(task).catch(() => undefined)
    return queue
  }

  /** 运行中每 5 s 刷新外层标题，卡没开成或已收口时不动 */
  const refreshHeader = (): void => {
    const current = handle
    if (finished || !current) return
    const title = formatThinkingHeader({
      ...(options.agent ? { agent: options.agent } : {}),
      done: false,
      elapsedMs: Math.max(0, now() - startedAt),
      toolCalls,
    })
    enqueue(async () => {
      await current.retitle(title)
    })
  }

  const startHeartbeat = (): void => {
    if (heartbeat !== undefined) return
    heartbeat = setInterval(refreshHeader, HEADER_HEARTBEAT_MS)
    heartbeat.unref?.()
  }

  const ensureOpen = (): void => {
    if (handle || opening || finished) return
    opening = enqueue(async () => {
      const opened = await options.open()
      if (!opened) return
      handle = opened
      startHeartbeat()
    })
  }

  /** 段标题：终端段用命令本身，工具段用次数，推理段用固定短标签 */
  const segmentTitle = (rec: SegmentRec, done: boolean): string => {
    if (rec.terminal !== undefined) {
      return formatTerminalTitle({
        command: rec.terminal.command,
        ...(rec.terminal.ok === false ? { failed: true } : {}),
      })
    }
    return rec.kind === 'tool'
      ? formatToolSegmentTitle({ done, count: rec.toolCount })
      : formatReasoningSegmentTitle({ done })
  }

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
      await rec.handle?.close(segmentTitle(rec, true))
    })
  }

  /** 刷出并收起当前活动段（新段出现前调用） */
  const sealActive = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    const last = segments[segments.length - 1]
    if (!last) return
    flushActive()
    closeSegment(last)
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
  const pushSegment = (
    kind: ThinkingSegmentKind,
    initialText: string,
    terminal?: { command: string },
  ): void => {
    const last = segments[segments.length - 1]
    if (segments.length >= MAX_SEGMENTS && last) {
      mergeIntoLast(kind, terminal === undefined ? initialText : `- **Terminal** \`${terminal.command}\``)
      return
    }
    sealActive()

    const rec: SegmentRec = {
      kind,
      text: initialText,
      toolCount: kind === 'tool' && terminal === undefined ? 1 : 0,
      dirty: false,
      closed: false,
      ...(terminal === undefined ? {} : { terminal }),
    }
    segments.push(rec)
    totalChars += initialText.length
    const title = segmentTitle(rec, false)
    ensureOpen()
    enqueue(async () => {
      if (!handle) return
      const opened = await handle.appendSegment(kind, title)
      if (!opened) return
      rec.handle = opened
      if (rec.text !== '') await opened.update(clipThinkingContent(rec.text))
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

  /** 终端段收到命令结果：写入输出尾行；失败时立即把标题改成红叉（不等收口） */
  const applyToolResult = (event: ThinkingActivityEvent): void => {
    const command = event.command
    let found: SegmentRec | undefined
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      const rec = segments[i]
      if (rec === undefined || rec.terminal === undefined || rec.terminal.ok !== undefined) continue
      if (command === undefined || rec.terminal.command === command) {
        found = rec
        break
      }
      // 命令对不上时兜底：用最近一个尚未结束的终端段
      if (found === undefined) found = rec
    }
    if (found === undefined) return
    const rec = found
    rec.terminal!.ok = event.ok === true

    const body = event.output === undefined ? '' : formatTerminalOutput(event.output)
    if (body !== '') {
      rec.text = body
      totalChars += body.length
      rec.dirty = false
      const content = clipThinkingContent(body)
      enqueue(async () => {
        await rec.handle?.update(content)
      })
    }
    if (event.ok !== true) {
      const title = segmentTitle(rec, true)
      enqueue(async () => {
        await rec.handle?.retitle(title)
      })
    }
    evictIfNeeded()
  }

  return {
    onActivity(event: ThinkingActivityEvent): void {
      if (finished) return
      if (event.kind === 'tool-result') {
        applyToolResult(event)
        return
      }
      if (event.kind === 'tool') {
        toolCalls += 1
        if (event.shell === true) {
          const command = cleanOneLine(event.text, TOOL_TARGET_MAX)
          if (command === '') return
          // 终端命令各自成段：标题是命令本身，正文稍后填输出尾行
          pushSegment('tool', '', { command })
          return
        }
        const line = formatToolActivity(event)
        if (line === '') return
        const last = segments[segments.length - 1]
        if (last && last.kind === 'tool' && last.terminal === undefined && !last.closed) {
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
      if (heartbeat !== undefined) {
        clearInterval(heartbeat)
        heartbeat = undefined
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
