/**
 * Codex 会话包装、事件归一化、看门狗与生命周期管理。
 *
 * 边界：只负责「消费 ThreadEvent 流、发一轮、中止、看门狗、结构化输出兜底、关闭」。
 * 通过最小结构接口 `CodexThreadLike` 依赖注入，不强绑真实 CLI 子进程，便于离线单测。
 */

import { createHash, randomUUID } from 'node:crypto'

import type {
  ThreadEvent,
  ThreadItem,
  TurnOptions as CodexTurnOptions,
  Usage,
} from '@openai/codex-sdk'

import {
  HarnessError,
  NO_LIMIT_TIMEOUT_MS,
  type ContextUsage,
  type HarnessEvent,
  type HarnessEventHandler,
  type RewindMode,
  type RewindPoint,
  type RewindPoints,
  type RewindPreview,
  type RewindResult,
  type SessionHandle,
  type SessionSpec,
  type TruncateResult,
  type TurnOptions,
  type TurnResult,
  type WatchdogReason,
} from '../types.js'
import { attachRawStructuredText, tryParseStructuredText } from '../json-repair.js'
import { codexEventToHarnessError, toCodexHarnessError } from './errors.js'
import { readCodexRolloutTurns, truncateRolloutBeforeTurn } from './rollout.js'

const WATCHDOG_TICK_MS = 1_000
const TOOL_DETAIL_MAX = 80

/** `@openai/codex-sdk` `Thread` 的最小结构契约（测试可直接 mock）。 */
export interface CodexThreadLike {
  readonly id: string | null
  runStreamed(
    input: string,
    turnOptions?: CodexTurnOptions,
  ): Promise<{ events: AsyncGenerator<ThreadEvent> }>
}

function truncateDetail(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const flat = raw.trim().replace(/\s+/g, ' ')
  if (!flat) return undefined
  return flat.length <= TOOL_DETAIL_MAX ? flat : `${flat.slice(0, TOOL_DETAIL_MAX)}…`
}

function toolCallFingerprint(name: string, detail: unknown): string {
  const stable = (value: unknown): string => {
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
    if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stable(record[key])}`).join(',')}}`
  }
  const digest = createHash('sha1').update(`${name}\n${stable(detail)}`).digest('hex')
  return `${name}#${digest}`
}

function requireEventId(eventId: string): void {
  if (typeof eventId !== 'string' || eventId.trim() === '') {
    throw new HarnessError('invalid-options', 'eventId 不能为空')
  }
}

interface ExtractedToolCall {
  id: string
  name: string
  detail?: string
  rawInput: unknown
}

function extractToolCall(item: ThreadItem): ExtractedToolCall | undefined {
  switch (item.type) {
    case 'command_execution': {
      const detail = truncateDetail(item.command)
      return {
        id: item.id,
        name: 'bash',
        ...(detail ? { detail } : {}),
        rawInput: item.command,
      }
    }
    case 'file_change': {
      const firstPath = item.changes?.[0]?.path
      const detail = truncateDetail(firstPath)
      return {
        id: item.id,
        name: 'edit',
        ...(detail ? { detail } : {}),
        rawInput: item.changes,
      }
    }
    case 'mcp_tool_call': {
      const name = `mcp__${item.server}__${item.tool}`
      const detail =
        typeof item.arguments === 'string'
          ? truncateDetail(item.arguments)
          : item.arguments !== undefined
            ? truncateDetail(JSON.stringify(item.arguments))
            : undefined
      return {
        id: item.id,
        name,
        ...(detail ? { detail } : {}),
        rawInput: item.arguments,
      }
    }
    case 'web_search': {
      const detail = truncateDetail(item.query)
      return {
        id: item.id,
        name: 'web_search',
        ...(detail ? { detail } : {}),
        rawInput: item.query,
      }
    }
    default:
      return undefined
  }
}

/** 把单条 Codex `ThreadEvent` 归一化为 `HarnessEvent`（无关高频事件返回 `undefined`）。 */
export function normalizeCodexEvent(event: ThreadEvent): HarnessEvent | undefined {
  switch (event.type) {
    case 'item.completed': {
      if (event.item.type === 'agent_message' && event.item.text) {
        return { type: 'message', text: event.item.text }
      }
      if (event.item.type === 'reasoning' && event.item.text) {
        return { type: 'reasoning', text: event.item.text }
      }
      if (event.item.type === 'error' && event.item.message) {
        return { type: 'error', message: event.item.message }
      }
      return undefined
    }
    case 'item.started': {
      const tool = extractToolCall(event.item)
      if (!tool) return undefined
      return {
        type: 'tool-call',
        name: tool.name,
        ...(tool.detail ? { detail: tool.detail } : {}),
      }
    }
    case 'turn.completed':
      return { type: 'idle', aborted: false }
    case 'turn.failed':
      return { type: 'error', message: event.error?.message || 'Codex turn failed' }
    case 'error':
      return { type: 'error', message: event.message || 'Codex stream error' }
    default:
      return undefined
  }
}

export interface WrapCodexSessionOptions {
  thread: CodexThreadLike
  spec: SessionSpec
  /** 隔离 CODEX_HOME 路径，用于读写本地 rollout JSONL 实现排除式回退 */
  codexHome?: string
  /** 回退到第 0 轮之前（空会话）时重建全新空 Thread */
  createFreshThread?: () => CodexThreadLike
  /**
   * 模型上下文窗口上限；拿不到时仍上报用量（卡片显示「窗口未知」并提醒去设置里补窗口），
   * 只有连用量都没有才不上报（绝不估算）。
   */
  contextLength?: number
  initialSessionId?: string
  onSessionIdChange?: (previousId: string, nextId: string) => void
  onClosed?: (sessionId: string) => void
}

export function wrapCodexSession(opts: WrapCodexSessionOptions): SessionHandle {
  const { spec, contextLength, codexHome } = opts
  let currentThread: CodexThreadLike = opts.thread
  let currentSessionId = currentThread.id ?? opts.initialSessionId ?? spec.sessionId ?? `codex-${randomUUID()}`
  let busy = false
  // 本适配器没有 system 通道（`codex` 只吃 user 消息），`spec.systemMessage` 只能
  // 退化成「首轮把正文拼在 prompt 前面」。因此只在**新建**会话的首轮拼一次：
  // `initialSessionId` 仅由 resume 路径传入，续接的会话历史里已经有那份正文，
  // 再拼一遍就是重复注入。
  let firstTurn = opts.initialSessionId === undefined
  let latestUsage: ContextUsage | undefined
  let activeAbortController: AbortController | undefined
  /**
   * 显式记录「这一轮被 abort() 主动中止」。
   *
   * Codex SDK 被 abort 时子进程以 SIGTERM 退出，抛的是「Codex Exec exited with signal SIGTERM」
   * 或直接结束事件流；都识别不成 `AbortError`。必须自己记下来，与 Copilot / ZCode 一样
   * 统一以 `HarnessError('aborted')` 结束，不能让它落成运行时报错或空产出。
   */
  let activeAborted = false

  const handlers = new Set<HarnessEventHandler>()
  const recordedTurns: Array<{ eventId: string; userMessage: string; timestamp: string }> = []

  const emit = (event: HarnessEvent): void => {
    for (const handler of handlers) {
      try {
        handler(event)
      } catch {
        // 单个订阅方异常不影响其他订阅方
      }
    }
  }

  const updateSessionId = (nextId: string | null | undefined): void => {
    if (!nextId || nextId === currentSessionId) return
    const prev = currentSessionId
    currentSessionId = nextId
    opts.onSessionIdChange?.(prev, nextId)
  }

  const updateUsage = (usage: Usage | undefined): void => {
    if (!usage) return
    const tokens = (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0)
    latestUsage =
      contextLength !== undefined && contextLength > 0
        ? { tokens, limit: contextLength }
        : { tokens }
  }

  const usageField = (): { contextUsage?: ContextUsage } =>
    latestUsage === undefined ? {} : { contextUsage: { ...latestUsage } }

  return {
    get sessionId(): string {
      return currentSessionId
    },
    ...(spec.name === undefined ? {} : { name: spec.name }),

    async send(prompt: string, options?: TurnOptions): Promise<TurnResult> {
      if (prompt.trim() === '') {
        throw new HarnessError('invalid-options', 'prompt 不能为空')
      }
      if (busy) {
        throw new HarnessError(
          'invalid-options',
          '会话上一轮尚未结束，禁止并发 send（请先 abort 或等待上一轮返回）',
        )
      }
      busy = true
      activeAborted = false

      const startedAt = Date.now()
      const elapsed = (): number => Date.now() - startedAt
      let toolCallCount = 0
      let identicalRun = 0
      let lastFingerprint: string | undefined
      const countedToolCallIds = new Set<string>()
      const agentMessages: string[] = []
      const fatalErrors: string[] = []

      let nudged = false
      let nudgeReason: WatchdogReason | undefined
      let timedOut = false
      let abortedOnTimeout: boolean | undefined
      let watchdogTimer: ReturnType<typeof setInterval> | undefined
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined

      const controller = new AbortController()
      activeAbortController = controller

      const effectivePrompt =
        firstTurn && spec.systemMessage?.content?.trim()
          ? `${spec.systemMessage.content.trim()}\n\n${prompt}`
          : prompt
      firstTurn = false

      const turnEventId = `codex-turn-${recordedTurns.length + 1}`
      recordedTurns.push({
        eventId: turnEventId,
        userMessage: prompt,
        timestamp: new Date(startedAt).toISOString(),
      })

      const timeoutMs = options?.timeoutMs ?? NO_LIMIT_TIMEOUT_MS
      if (timeoutMs > 0 && timeoutMs < NO_LIMIT_TIMEOUT_MS) {
        timeoutTimer = setTimeout(() => {
          timedOut = true
          abortedOnTimeout = true
          controller.abort()
        }, timeoutMs)
        timeoutTimer.unref?.()
      }

      const watchdog = options?.watchdog
      if (watchdog !== undefined) {
        watchdogTimer = setInterval(() => {
          if (nudged || timedOut) return
          const reason: WatchdogReason | undefined =
            watchdog.maxElapsedMs !== undefined && elapsed() >= watchdog.maxElapsedMs
              ? 'elapsed'
              : watchdog.maxToolCalls !== undefined && toolCallCount >= watchdog.maxToolCalls
                ? 'tool-calls'
                : watchdog.maxIdenticalToolCalls !== undefined &&
                    identicalRun >= watchdog.maxIdenticalToolCalls
                  ? 'identical-tool-calls'
                  : undefined
          if (reason === undefined) return
          nudged = true
          nudgeReason = reason
          controller.abort()
        }, WATCHDOG_TICK_MS)
        watchdogTimer.unref?.()
      }

      try {
        const codexTurnOptions: CodexTurnOptions = {
          signal: controller.signal,
          ...(options?.responseSchema !== undefined
            ? { outputSchema: options.responseSchema.toJSONSchema() }
            : {}),
        }

        const { events } = await currentThread.runStreamed(effectivePrompt, codexTurnOptions)

        for await (const event of events) {
          if (event.type === 'thread.started') {
            updateSessionId(event.thread_id)
          }

          if (event.type === 'item.started' || event.type === 'item.completed') {
            const tool = extractToolCall(event.item)
            if (tool && !countedToolCallIds.has(tool.id)) {
              countedToolCallIds.add(tool.id)
              toolCallCount += 1
              const fp = toolCallFingerprint(tool.name, tool.rawInput)
              identicalRun = fp === lastFingerprint ? identicalRun + 1 : 1
              lastFingerprint = fp
            }
          }

          if (event.type === 'item.completed' && event.item.type === 'agent_message' && event.item.text) {
            agentMessages.push(event.item.text)
          }

          if (event.type === 'turn.completed') {
            updateUsage(event.usage)
          }

          if (event.type === 'turn.failed') {
            fatalErrors.push(event.error?.message || 'Codex turn failed')
          }

          const normalized = normalizeCodexEvent(event)
          if (normalized !== undefined) emit(normalized)

          if (event.type === 'turn.failed') {
            throw codexEventToHarnessError(event.error?.message || 'Codex turn failed')
          }
        }

        updateSessionId(currentThread.id)

        const text = agentMessages.length > 0 ? agentMessages[agentMessages.length - 1] : undefined

        if (activeAborted) {
          emit({ type: 'idle', aborted: true })
          throw new HarnessError('aborted', 'Codex turn aborted')
        }

        if (nudged) {
          return {
            ...(text === undefined ? {} : { text }),
            timedOut: false,
            nudged: true,
            ...(nudgeReason === undefined ? {} : { nudgeReason }),
            elapsedMs: elapsed(),
            toolCallCount,
            ...usageField(),
          }
        }

        if (timedOut) {
          return {
            ...(text === undefined ? {} : { text }),
            timedOut: true,
            abortedOnTimeout: abortedOnTimeout ?? true,
            elapsedMs: elapsed(),
            toolCallCount,
            ...usageField(),
          }
        }

        if (options?.responseSchema !== undefined) {
          const rawText = text ?? ''
          const recovered = tryParseStructuredText(rawText, options.responseSchema)
          if (recovered.ok) {
            return {
              text: recovered.text,
              timedOut: false,
              elapsedMs: elapsed(),
              toolCallCount,
              ...usageField(),
            }
          }
          throw attachRawStructuredText(
            new HarnessError('invalid-options', recovered.reason),
            rawText,
          )
        }

        return {
          ...(text === undefined ? {} : { text }),
          timedOut: false,
          elapsedMs: elapsed(),
          toolCallCount,
          ...usageField(),
        }
      } catch (error) {
        updateSessionId(currentThread.id)
        const partialText =
          agentMessages.length > 0 ? agentMessages[agentMessages.length - 1] : undefined

        if (activeAborted) {
          emit({ type: 'idle', aborted: true })
          throw new HarnessError('aborted', 'Codex turn aborted', error)
        }

        if (nudged) {
          emit({ type: 'idle', aborted: true })
          return {
            ...(partialText === undefined ? {} : { text: partialText }),
            timedOut: false,
            nudged: true,
            ...(nudgeReason === undefined ? {} : { nudgeReason }),
            elapsedMs: elapsed(),
            toolCallCount,
            ...usageField(),
          }
        }
        if (timedOut) {
          emit({ type: 'idle', aborted: true })
          return {
            ...(partialText === undefined ? {} : { text: partialText }),
            timedOut: true,
            abortedOnTimeout: abortedOnTimeout ?? true,
            elapsedMs: elapsed(),
            toolCallCount,
            ...usageField(),
          }
        }
        if (fatalErrors.length > 0) {
          throw codexEventToHarnessError(fatalErrors[fatalErrors.length - 1]!)
        }
        throw toCodexHarnessError(error)
      } finally {
        activeAbortController = undefined
        activeAborted = false
        if (watchdogTimer !== undefined) clearInterval(watchdogTimer)
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
        busy = false
      }
    },

    async abort(): Promise<void> {
      activeAborted = true
      activeAbortController?.abort()
    },

    on(handler: HarnessEventHandler): () => void {
      handlers.add(handler)
      return () => {
        handlers.delete(handler)
      }
    },

    async listRewindPoints(): Promise<RewindPoints> {
      if (busy) {
        return {
          fileChangeTrackingEnabled: false,
          unavailableReason: 'session-busy',
          points: [],
        }
      }
      const rolloutTurns = codexHome
        ? await readCodexRolloutTurns(codexHome, currentSessionId)
        : undefined
      const source = rolloutTurns && rolloutTurns.length > 0 ? rolloutTurns : recordedTurns
      const points: RewindPoint[] = source.map((turn) => ({
        eventId: turn.eventId,
        userMessage: turn.userMessage,
        timestamp: turn.timestamp,
        canRestoreFiles: false,
        fileCount: 0,
        turnChangedFiles: false,
        linesAdded: 0,
        linesRemoved: 0,
        isAutopilotContinuation: false,
      }))
      return {
        fileChangeTrackingEnabled: false,
        points,
      }
    },

    async previewRewind(eventId: string): Promise<RewindPreview> {
      requireEventId(eventId)
      return {
        available: false,
        reason: busy ? 'session-busy' : 'file-change-tracking-disabled',
        fileCount: 0,
        files: [],
      }
    },

    async rewind(eventId: string, mode: RewindMode = 'conversation'): Promise<RewindResult> {
      requireEventId(eventId)
      if (busy) {
        return {
          outcome: 'session-busy',
          restoredFiles: [],
          skippedFiles: [],
          error: '会话正在运行，无法回退',
        }
      }
      if (mode === 'conversation-and-files') {
        return {
          outcome: 'file-change-tracking-disabled',
          restoredFiles: [],
          skippedFiles: [],
          error: 'Codex 文件回退由上层 git 快照负责，请使用 conversation 模式',
        }
      }
      if (!codexHome) {
        return {
          outcome: 'truncation-failed',
          restoredFiles: [],
          skippedFiles: [],
          error: '缺少 codexHome，无法定位本地 rollout 历史',
        }
      }

      try {
        const truncated = await truncateRolloutBeforeTurn(codexHome, currentSessionId, eventId)
        if (!truncated) {
          return {
            outcome: 'truncation-failed',
            restoredFiles: [],
            skippedFiles: [],
            error: `未在本地 rollout 中找到可回退轮次: ${eventId}`,
          }
        }

        if (truncated.resetToFresh) {
          if (!opts.createFreshThread) {
            return {
              outcome: 'truncation-failed',
              restoredFiles: [],
              skippedFiles: [],
              error: '无法重建空会话以回退第 0 轮',
            }
          }
          currentThread = opts.createFreshThread()
          const nextId = currentThread.id ?? `codex-${randomUUID()}`
          recordedTurns.length = 0
          firstTurn = true
          latestUsage = undefined
          updateSessionId(nextId)
          return {
            outcome: 'success',
            eventsRemoved: truncated.eventsRemoved,
            restoredFiles: [],
            skippedFiles: [],
            newSessionId: currentSessionId,
          }
        }

        // 原地截断后同步清理内存记录
        const idx = recordedTurns.findIndex((t) => t.eventId === eventId)
        if (idx >= 0) recordedTurns.splice(idx)
        return {
          outcome: 'success',
          eventsRemoved: truncated.eventsRemoved,
          restoredFiles: [],
          skippedFiles: [],
        }
      } catch (error) {
        return {
          outcome: 'truncation-failed',
          restoredFiles: [],
          skippedFiles: [],
          error: error instanceof Error ? error.message : String(error),
        }
      }
    },

    async truncate(eventId: string): Promise<TruncateResult> {
      requireEventId(eventId)
      const res = await this.rewind(eventId, 'conversation')
      if (res.outcome !== 'success') {
        throw new HarnessError('runtime', res.error ?? `Codex 历史截断失败: ${res.outcome}`)
      }
      return { eventsRemoved: res.eventsRemoved ?? 0 }
    },

    async disconnect(): Promise<void> {
      activeAborted = true
      activeAbortController?.abort()
      handlers.clear()
      opts.onClosed?.(currentSessionId)
    },
  }
}
