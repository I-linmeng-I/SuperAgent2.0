/**
 * 工人思考过程流式控制器（编排层纯逻辑，无飞书 SDK 依赖）。
 *
 * 职责：
 * 1. 懒开卡：收到第一条思考或工具事件才向通信层申请流式卡片，纯文本秒回不发空卡；
 * 2. 节流合并：高频事件按 `throttleMs`（默认 400ms）合并推送，远低于飞书 10 次/秒上限；
 * 3. 容错收口：所有推送异常静默吞掉（绝不拖垮工人主流程）；`finish` 保证刷完最后一次并收起面板。
 */

import { clipThinkingContent, formatThinkingHeader } from '../lark/thinking-card.js'
import type { ThinkingStreamHandle } from '../domain/ports.js'

export interface ThinkingActivityEvent {
  kind: 'tool' | 'reasoning'
  text: string
}

export interface ThinkingStreamController {
  /** 接入运行层事件流 */
  onActivity(event: ThinkingActivityEvent): void
  /** 本棒结束（成功或异常）时调用：刷出最后内容并自动折叠面板 */
  finish(outcome?: { failed?: boolean }): Promise<void>
}

export interface ThinkingStreamControllerOptions {
  agent?: string
  /** 实际打开飞书流式卡片的工厂 */
  open: (initialContent: string) => Promise<ThinkingStreamHandle | undefined>
  /** 两次流式推送最小间隔（毫秒），默认 400 */
  throttleMs?: number
  now?: () => number
}

const DEFAULT_THROTTLE_MS = 400
const REASONING_LINE_MAX = 600
const TOOL_LINE_MAX = 160

function cleanOneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

function cleanReasoningBlock(text: string, max: number): string {
  const trimmed = text.replace(/\r\n/g, '\n').trim()
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}…`
}

export function createThinkingStreamController(
  options: ThinkingStreamControllerOptions,
): ThinkingStreamController {
  const throttleMs = Math.max(0, options.throttleMs ?? DEFAULT_THROTTLE_MS)
  const now = options.now ?? Date.now
  const startedAt = now()

  const entries: string[] = []
  let toolCalls = 0
  let finished = false
  let dirty = false
  let handle: ThinkingStreamHandle | undefined
  let opening: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let queue: Promise<void> = Promise.resolve()

  const buildContent = (): string => clipThinkingContent(entries.join('\n\n'))

  const scheduleFlush = (): void => {
    if (finished || timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      void flushNow()
    }, throttleMs)
    timer.unref?.()
  }

  const enqueue = (task: () => Promise<void>): Promise<void> => {
    queue = queue.then(task).catch(() => undefined)
    return queue
  }

  const flushNow = (): Promise<void> => {
    if (!dirty || !handle) return Promise.resolve()
    dirty = false
    const content = buildContent()
    return enqueue(async () => {
      await handle?.update(content)
    })
  }

  const ensureOpen = (): void => {
    if (handle || opening || finished) return
    dirty = false
    const initial = buildContent()
    opening = enqueue(async () => {
      const opened = await options.open(initial)
      if (!opened) return
      handle = opened
      if (dirty && !finished) {
        dirty = false
        await handle.update(buildContent())
      }
    })
  }

  return {
    onActivity(event: ThinkingActivityEvent): void {
      if (finished) return
      if (event.kind === 'tool') {
        const line = cleanOneLine(event.text, TOOL_LINE_MAX)
        if (!line) return
        toolCalls += 1
        entries.push(`- 🔧 ${line}`)
      } else {
        const block = cleanReasoningBlock(event.text, REASONING_LINE_MAX)
        if (!block) return
        entries.push(`💭 ${block}`)
      }

      dirty = true
      if (!handle && !opening) {
        ensureOpen()
        return
      }
      scheduleFlush()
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

      const header = formatThinkingHeader({
        ...(options.agent ? { agent: options.agent } : {}),
        done: true,
        elapsedMs: Math.max(0, now() - startedAt),
        toolCalls,
        ...(outcome?.failed ? { failed: true } : {}),
      })
      const finalContent = dirty ? buildContent() : undefined
      dirty = false
      await enqueue(async () => {
        await handle?.finish(header, finalContent)
      })
    },
  }
}
