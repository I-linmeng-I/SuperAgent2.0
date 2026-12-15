/**
 * ZCode 会话包装、事件归一化、看门狗与 fork 回退。
 *
 * 边界：只负责「订阅会话事件、发一轮、中止、列回退点、fork 回退、关闭」。
 * 与 `copilot/session.ts` 保持同一 `SessionHandle` 契约。
 */

import { createHash } from 'node:crypto'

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
import { toZCodeHarnessError, zcodePayloadToHarnessError } from './errors.js'
import {
  ZCODE_METHODS,
  type ZCodeCheckpointCreatedPayload,
  type ZCodeMessageEntry,
  type ZCodeModelSelection,
  type ZCodeModelStreamingPayload,
  type ZCodeSessionEventEnvelope,
  type ZCodeSessionForkResult,
  type ZCodeSessionMessagesResult,
  type ZCodeSessionSnapshot,
  type ZCodeToolUpdatedPayload,
  type ZCodeTurnCompletedPayload,
  type ZCodeTurnFailedPayload,
} from './protocol.js'
import type { ZCodeTransport } from './transport.js'

const WATCHDOG_TICK_MS = 1_000

const TOOL_DETAIL_KEYS = [
  'path',
  'file_path',
  'filePath',
  'notebook_path',
  'command',
  'pattern',
  'query',
  'url',
] as const
const TOOL_DETAIL_MAX = 80

function toolCallFingerprint(name: string, args: unknown): string {
  const stable = (value: unknown): string => {
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
    if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
    const record = value as Record<string, unknown>
    const keys = Object.keys(record).sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stable(record[key])}`).join(',')}}`
  }
  const digest = createHash('sha1').update(`${name}\n${stable(args)}`).digest('hex')
  return `${name}#${digest}`
}

function toolCallDetail(args: unknown): string | undefined {
  if (args === null || typeof args !== 'object') return undefined
  const record = args as Record<string, unknown>
  for (const key of TOOL_DETAIL_KEYS) {
    const value = record[key]
    if (typeof value !== 'string') continue
    const flat = value.trim().replace(/\s+/g, ' ')
    if (flat === '') continue
    return flat.length <= TOOL_DETAIL_MAX ? flat : `${flat.slice(0, TOOL_DETAIL_MAX)}…`
  }
  return undefined
}

function requireEventId(eventId: string): void {
  if (typeof eventId !== 'string' || eventId.trim() === '') {
    throw new HarnessError('invalid-options', 'eventId 不能为空')
  }
}

function extractMessageText(entry: ZCodeMessageEntry): string {
  if (!Array.isArray(entry.parts)) return ''
  return entry.parts
    .map((part) => (typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('')
}

function isRealUserMessage(entry: ZCodeMessageEntry): boolean {
  if (entry.info.role !== 'user') return false
  const origin = entry.info.semantics?.origin
  return origin === undefined || origin === 'real_user'
}

/** 把单条 ZCode `session/event` 归一化为 `HarnessEvent`（无关高频事件返回 `undefined`）。 */
export function normalizeZCodeEvent(envelope: ZCodeSessionEventEnvelope): HarnessEvent | undefined {
  switch (envelope.type) {
    case 'model.streaming': {
      const payload = envelope.payload as ZCodeModelStreamingPayload | undefined
      if (!payload) return undefined
      const kind = payload.kind ?? ''
      const text = payload.delta ?? payload.text ?? payload.content ?? ''
      if (!text) return undefined
      if (kind.includes('reason') || kind.includes('think')) {
        return { type: 'reasoning', text }
      }
      if (kind === '' || kind.includes('text') || kind.includes('message')) {
        return { type: 'message', text }
      }
      return undefined
    }
    case 'tool.updated': {
      const payload = envelope.payload as ZCodeToolUpdatedPayload | undefined
      if (!payload) return undefined
      if (payload.kind !== 'scheduled' && payload.kind !== 'started') return undefined
      const name = payload.toolName ?? 'unknown'
      const detail = toolCallDetail(payload.input)
      return {
        type: 'tool-call',
        name,
        ...(detail === undefined ? {} : { detail }),
      }
    }
    case 'turn.completed': {
      const payload = envelope.payload as ZCodeTurnCompletedPayload | undefined
      return { type: 'idle', aborted: payload?.resultType === 'cancelled' }
    }
    case 'turn.failed': {
      const payload = envelope.payload as ZCodeTurnFailedPayload | undefined
      return {
        type: 'error',
        message: payload?.error?.message ?? 'ZCode turn failed',
        ...(payload?.error?.type ? { errorType: payload.error.type } : {}),
        ...(payload?.error?.code ? { errorCode: payload.error.code } : {}),
      }
    }
    case 'checkpoint.created':
      return { type: 'raw', payload: envelope }
    default:
      return undefined
  }
}

export interface WrapZCodeSessionOptions {
  transport: ZCodeTransport
  snapshot: ZCodeSessionSnapshot
  spec: SessionSpec
  modelSelection?: ZCodeModelSelection
  /** 回退到第 0 轮之前（空会话）时用于重建全新会话的参数 */
  createFreshSession?: () => Promise<ZCodeSessionSnapshot>
  onSessionIdChange?: (previousId: string, nextId: string) => void
  onClosed?: (sessionId: string) => void
}

export function wrapZCodeSession(opts: WrapZCodeSessionOptions): SessionHandle {
  const { transport, spec } = opts
  let currentSessionId = opts.snapshot.session.sessionId
  let busy = false
  // 本适配器没有 system 通道（`zcode` 只吃 user 消息），`spec.systemMessage` 只能
  // 退化成「首轮把正文拼在 prompt 前面」。`spec.sessionId` 只由 create 路径带给
  // `compileSessionSpec`（resume 传 `undefined`，见 `harness/router.ts` 的 `acquire`），
  // 所以「有 id = 新建」。续接的会话历史里已有那份正文，再拼一遍就是重复注入。
  let firstTurn = spec.sessionId !== undefined
  let latestUsage: ContextUsage | undefined
  let contextWindow: number | undefined = opts.snapshot.projection?.contextWindow

  /** messageId → checkpointId（收到 checkpoint.created 时记录，fork 优先走 checkpoint） */
  const checkpointsByMessage = new Map<string, string>()
  const handlers = new Set<HarnessEventHandler>()

  let activeTurn:
    | {
        resolve: (payload: ZCodeTurnCompletedPayload) => void
        reject: (error: Error) => void
        onToolEvent: (payload: ZCodeToolUpdatedPayload) => void
        onTextDelta: (delta: string) => void
      }
    | undefined

  const emit = (event: HarnessEvent): void => {
    for (const handler of handlers) {
      try {
        handler(event)
      } catch {
        // 单个订阅方异常不影响其他订阅方
      }
    }
  }

  const updateUsage = (tokens: number | undefined, limit: number | undefined): void => {
    if (limit !== undefined && limit > 0) contextWindow = limit
    // 上报了用量就出一行；窗口未知时只报用量（卡片显示「窗口未知」并提醒补窗口）
    if (tokens === undefined) return
    const effectiveLimit = limit ?? contextWindow
    latestUsage =
      effectiveLimit !== undefined && effectiveLimit > 0
        ? { tokens, limit: effectiveLimit }
        : { tokens }
  }

  const usageField = (): { contextUsage?: ContextUsage } =>
    latestUsage === undefined ? {} : { contextUsage: { ...latestUsage } }

  const offNotification = transport.onNotification((method, params) => {
    if (method !== ZCODE_METHODS.sessionEvent) return
    const envelope = params as ZCodeSessionEventEnvelope | undefined
    if (!envelope || envelope.sessionId !== currentSessionId) return

    if (envelope.type === 'session.updated' && typeof envelope.payload === 'object' && envelope.payload !== null) {
      const p = envelope.payload as {
        contextWindow?: number
        usage?: { totalTokens?: number; inputTokens?: number }
      }
      const tokens = p.usage?.totalTokens ?? p.usage?.inputTokens
      updateUsage(tokens, p.contextWindow)
    }

    if (envelope.type === 'checkpoint.created' && typeof envelope.payload === 'object' && envelope.payload !== null) {
      const p = envelope.payload as ZCodeCheckpointCreatedPayload
      const cpId = p.checkpointId ?? p.id
      if (cpId && p.messageId) {
        checkpointsByMessage.set(p.messageId, cpId)
      }
    }

    if (envelope.type === 'model.streaming') {
      const p = envelope.payload as ZCodeModelStreamingPayload | undefined
      const kind = p?.kind ?? ''
      const delta = p?.delta ?? p?.text ?? p?.content ?? ''
      if (delta && (kind === '' || kind.includes('text') || kind.includes('message'))) {
        activeTurn?.onTextDelta(delta)
      }
    }

    if (envelope.type === 'tool.updated') {
      const p = envelope.payload as ZCodeToolUpdatedPayload | undefined
      if (p) activeTurn?.onToolEvent(p)
    }

    const normalized = normalizeZCodeEvent(envelope)
    if (normalized !== undefined) emit(normalized)

    if (envelope.type === 'turn.completed') {
      const payload = envelope.payload as ZCodeTurnCompletedPayload
      const tokens = payload.usage?.totalTokens ?? payload.tokenCount
      updateUsage(tokens, contextWindow)
      const turn = activeTurn
      activeTurn = undefined
      turn?.resolve(payload)
      return
    }

    if (envelope.type === 'turn.failed') {
      const payload = envelope.payload as ZCodeTurnFailedPayload
      const turn = activeTurn
      activeTurn = undefined
      turn?.reject(zcodePayloadToHarnessError(payload.error))
    }
  })

  const stopQuietly = async (): Promise<boolean> => {
    try {
      await transport.request(ZCODE_METHODS.sessionStop, { sessionId: currentSessionId })
      return true
    } catch {
      return false
    }
  }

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

      const startedAt = Date.now()
      const elapsed = (): number => Date.now() - startedAt
      let toolCallCount = 0
      let streamedText = ''
      let identicalRun = 0
      let lastFingerprint: string | undefined
      const countedToolCallIds = new Set<string>()

      let nudged = false
      let nudgeReason: WatchdogReason | undefined
      let timedOut = false
      let abortedOnTimeout: boolean | undefined
      let watchdogTimer: ReturnType<typeof setInterval> | undefined
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined

      const effectivePrompt =
        firstTurn && spec.systemMessage?.content?.trim()
          ? `${spec.systemMessage.content.trim()}\n\n${prompt}`
          : prompt
      firstTurn = false

      const timeoutMs = options?.timeoutMs ?? NO_LIMIT_TIMEOUT_MS

      try {
        const turnPromise = new Promise<ZCodeTurnCompletedPayload>((resolve, reject) => {
          activeTurn = {
            resolve,
            reject,
            onTextDelta: (delta) => {
              streamedText += delta
            },
            onToolEvent: (payload) => {
              // 同一 toolCallId 会依次发 scheduled → started，只计数一次
              if (payload.kind !== 'scheduled' && payload.kind !== 'started') return
              const key = payload.toolCallId
              if (key && countedToolCallIds.has(key)) return
              if (key) countedToolCallIds.add(key)

              toolCallCount += 1
              const fp = toolCallFingerprint(payload.toolName ?? 'unknown', payload.input)
              identicalRun = fp === lastFingerprint ? identicalRun + 1 : 1
              lastFingerprint = fp
            },
          }

          if (timeoutMs > 0 && timeoutMs < NO_LIMIT_TIMEOUT_MS) {
            timeoutTimer = setTimeout(() => {
              timedOut = true
              void stopQuietly().then((ok) => {
                abortedOnTimeout = ok
                const turn = activeTurn
                activeTurn = undefined
                turn?.reject(new HarnessError('timeout', `ZCode 单轮等待超时（${timeoutMs}ms）`))
              })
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
              void stopQuietly().then((ok) => {
                if (ok) return
                nudged = false
                nudgeReason = undefined
              })
            }, WATCHDOG_TICK_MS)
          }
        })

        // 主动 abort 会先 reject turnPromise：提前挂一个兜底 catch，避免 sessionSend 尚未返回时
        // 产生未处理拒绝告警（原来的 await turnPromise 仍会收到同一个拒绝）。
        void turnPromise.catch(() => undefined)

        await transport.request(ZCODE_METHODS.sessionSend, {
          sessionId: currentSessionId,
          content: effectivePrompt,
          ...(opts.modelSelection ? { modelSelection: opts.modelSelection } : {}),
        })

        const completed = await turnPromise
        const text = completed.response || streamedText || undefined
        const finalTools = Math.max(toolCallCount, completed.toolCallCount ?? 0)

        if (nudged) {
          return {
            ...(text === undefined ? {} : { text }),
            timedOut: false,
            nudged: true,
            ...(nudgeReason === undefined ? {} : { nudgeReason }),
            elapsedMs: elapsed(),
            toolCallCount: finalTools,
            ...usageField(),
          }
        }

        if (completed.resultType === 'cancelled') {
          throw new HarnessError('aborted', 'ZCode turn cancelled')
        }

        if (options?.responseSchema !== undefined) {
          const rawText = text ?? ''
          const recovered = tryParseStructuredText(rawText, options.responseSchema)
          if (recovered.ok) {
            return {
              text: recovered.text,
              timedOut: false,
              elapsedMs: elapsed(),
              toolCallCount: finalTools,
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
          toolCallCount: finalTools,
          ...usageField(),
        }
      } catch (error) {
        const partialText = streamedText || undefined
        if (nudged) {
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
          return {
            ...(partialText === undefined ? {} : { text: partialText }),
            timedOut: true,
            abortedOnTimeout: abortedOnTimeout ?? false,
            elapsedMs: elapsed(),
            toolCallCount,
            ...usageField(),
          }
        }
        throw toZCodeHarnessError(error)
      } finally {
        activeTurn = undefined
        if (watchdogTimer !== undefined) clearInterval(watchdogTimer)
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
        busy = false
      }
    },

    async abort(): Promise<void> {
      // 与 Copilot / Codex 保持同一契约：调用方 abort 后，正在等待的 send() 立即以
      // `HarnessError('aborted')` 结束，不依赖服务端是否回发 cancelled 事件。
      const turn = activeTurn
      activeTurn = undefined
      turn?.reject(new HarnessError('aborted', 'ZCode turn cancelled'))
      try {
        await transport.request(ZCODE_METHODS.sessionStop, { sessionId: currentSessionId })
      } catch (error) {
        throw toZCodeHarnessError(error)
      }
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
      try {
        const res = await transport.request<ZCodeSessionMessagesResult>(
          ZCODE_METHODS.sessionMessages,
          { sessionId: currentSessionId },
        )
        const points: RewindPoint[] = (res.messages ?? [])
          .filter(isRealUserMessage)
          .map((entry) => ({
            eventId: entry.info.messageId,
            userMessage: extractMessageText(entry),
            timestamp: new Date(entry.info.time?.created ?? Date.now()).toISOString(),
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
      } catch (error) {
        throw toZCodeHarnessError(error)
      }
    },

    async previewRewind(eventId: string): Promise<RewindPreview> {
      requireEventId(eventId)
      return {
        available: false,
        reason: 'file-change-tracking-disabled',
        fileCount: 0,
        files: [],
      }
    },

    async rewind(eventId: string, _mode?: RewindMode): Promise<RewindResult> {
      requireEventId(eventId)
      if (busy) {
        await stopQuietly()
      }

      const previousSessionId = currentSessionId

      try {
        // ZCode 的 `session/fork({ target: { kind: 'message', messageId } })` 是包含式
        // （保留目标消息），而 `SessionHandle.rewind(eventId)` 契约是排除式（回退到
        // `eventId` 这一轮之前，丢弃该轮及其后历史）。因此取 `eventId` 前一条消息作为
        // fork 边界；若 `eventId` 本身就是首条消息且提供了重建工厂，则直接开空会话。
        const history = await transport
          .request<ZCodeSessionMessagesResult>(ZCODE_METHODS.sessionMessages, {
            sessionId: previousSessionId,
          })
          .catch(() => ({ messages: [] as ZCodeMessageEntry[] }))
        const messages = history.messages ?? []
        const targetIdx = messages.findIndex((m) => m.info.messageId === eventId)

        let nextId: string
        if (targetIdx === 0 && opts.createFreshSession) {
          const fresh = await opts.createFreshSession()
          nextId = fresh.session.sessionId
        } else {
          const boundaryMessageId =
            targetIdx > 0 ? messages[targetIdx - 1]!.info.messageId : eventId
          const checkpointId = checkpointsByMessage.get(boundaryMessageId)
          const target = checkpointId
            ? ({ kind: 'checkpoint', checkpointId } as const)
            : ({ kind: 'message', messageId: boundaryMessageId } as const)
          const forked = await transport.request<ZCodeSessionForkResult>(
            ZCODE_METHODS.sessionFork,
            {
              sessionId: previousSessionId,
              target,
            },
          )
          nextId = forked.forkedSessionId
        }

        await transport.request(ZCODE_METHODS.sessionSubscribe, {
          sessionId: nextId,
          deliveryKind: 'desktop-continuous',
        })
        currentSessionId = nextId
        checkpointsByMessage.clear()
        opts.onSessionIdChange?.(previousSessionId, nextId)
        await transport
          .request(ZCODE_METHODS.sessionClose, { sessionId: previousSessionId })
          .catch(() => undefined)

        return {
          outcome: 'success',
          restoredFiles: [],
          skippedFiles: [],
          newSessionId: nextId,
        }
      } catch (error) {
        const harnessErr = toZCodeHarnessError(error)
        return {
          outcome: 'truncation-failed',
          restoredFiles: [],
          skippedFiles: [],
          error: harnessErr.message,
        }
      }
    },

    async truncate(eventId: string): Promise<TruncateResult> {
      requireEventId(eventId)
      const result = await this.rewind(eventId, 'conversation')
      if (result.outcome !== 'success') {
        throw new HarnessError('runtime', result.error ?? `ZCode truncate failed: ${result.outcome}`)
      }
      return { eventsRemoved: 0 }
    },

    async disconnect(): Promise<void> {
      offNotification()
      handlers.clear()
      const sid = currentSessionId
      opts.onClosed?.(sid)
      if (!transport.isRunning) return
      try {
        await transport.request(ZCODE_METHODS.sessionClose, { sessionId: sid })
      } catch (error) {
        throw toZCodeHarnessError(error)
      }
    },
  }
}
