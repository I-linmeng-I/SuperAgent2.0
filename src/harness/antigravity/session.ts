/**
 * Antigravity 会话包装（全部角色走 ACP）。
 *
 * `wrapAntigravityAcpSession`：`agy acp` 会话（事件归一、权限、结构化解析兜底、
 * 按轮回退 via `session/fork`、`session/load` 回放重建回退点）。
 *
 * 与 `copilot/session.ts` / `codex/session.ts` / `zcode/session.ts` 保持同一 `SessionHandle` 契约。
 */

import { createHash } from 'node:crypto'
import { resolve } from 'node:path'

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
import { toAntigravityHarnessError } from './errors.js'
import {
  antigravityToolCallDetail,
  antigravityToolCommand,
  isAntigravityShellTool,
  mapAntigravityEventToolName,
} from './options.js'
import {
  ANTIGRAVITY_ACP_METHODS,
  type AntigravityAcpUpdate,
  type AntigravityForkResult,
  type AntigravityPromptResult,
  type AntigravityTextChunkUpdate,
  type AntigravityToolUpdate,
  type AntigravityUsageUpdate,
} from './protocol.js'
import type { AntigravityAcpTransport } from './transport.js'

const WATCHDOG_TICK_MS = 1_000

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

function requireEventId(eventId: string): void {
  if (typeof eventId !== 'string' || eventId.trim() === '') {
    throw new HarnessError('invalid-options', 'eventId 不能为空')
  }
}

function extractToolOutput(update: AntigravityToolUpdate): string | undefined {
  const raw = update.rawOutput
  if (raw && typeof raw === 'object') {
    const output = (raw as { output?: unknown }).output
    if (typeof output === 'string') return output
  }
  if (Array.isArray(update.content)) {
    const parts = update.content
      .map((item) => (typeof item?.content?.text === 'string' ? item.content.text : ''))
      .filter(Boolean)
    if (parts.length > 0) return parts.join('\n')
  }
  return undefined
}

function isTerminalToolStatus(status: string | undefined): boolean {
  return status === 'completed' || status === 'failed' || status === 'error' || status === 'cancelled'
}

function isToolFailure(update: AntigravityToolUpdate): boolean {
  const status = update.status
  if (status === 'failed' || status === 'error' || status === 'cancelled') return true
  const raw = update.rawOutput
  if (raw && typeof raw === 'object') {
    const code = (raw as { exit_code?: unknown }).exit_code
    if (typeof code === 'number' && code !== 0) return true
  }
  return false
}

export interface AntigravityTurnPointRecord {
  eventId: string
  userMessage: string
  timestamp: string
  messageId: string
}

/**
 * 从 `session/load` 回放的通知里重建回退点。
 *
 * 回放顺序形如：`user_message_chunk` →（tool_call…）→ `agent_message_chunk`（带 `messageId`，如 `step-3`）。
 * 每个用户轮的 `eventId` 取该轮首个带 `messageId` 的 agent 块 —— `session/fork` 的
 * `_meta.jetbrains.air.fork.messageId` 按「消息所在轮之后」分叉，正好以它定位轮次。
 */
export function buildAntigravityTurnPoints(
  history: readonly AntigravityAcpUpdate[],
): AntigravityTurnPointRecord[] {
  const points: AntigravityTurnPointRecord[] = []
  let pending: { userMessage: string; messageId?: string; timestamp: string } | undefined

  const flush = (): void => {
    if (pending?.messageId) {
      points.push({
        eventId: pending.messageId,
        userMessage: pending.userMessage,
        timestamp: pending.timestamp,
        messageId: pending.messageId,
      })
    }
    pending = undefined
  }

  for (const update of history) {
    if (!update || typeof update !== 'object') continue
    const kind = (update as { sessionUpdate?: unknown }).sessionUpdate
    if (kind === 'user_message_chunk') {
      if (pending?.messageId) flush()
      if (!pending) pending = { userMessage: '', timestamp: new Date().toISOString() }
      const text = (update as AntigravityTextChunkUpdate).content?.text
      if (typeof text === 'string') pending.userMessage += text
      continue
    }
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      const id = (update as AntigravityTextChunkUpdate).messageId
      if (pending && !pending.messageId && typeof id === 'string' && id.trim() !== '') {
        pending.messageId = id.trim()
      }
    }
  }
  flush()
  return points
}

export interface AntigravityServerRequestHandlerOptions {
  getPermissionMode: (sessionId?: string) => import('../types.js').PermissionMode | undefined
}

/**
 * ACP 反向请求处理器：`session/request_permission` 按会话权限模式选 allow / deny 选项。
 *
 * `allow-all`（四个角色默认）选 allow 选项（自动批准）；其余模式选 deny / reject 选项
 * （没有审批人，不能放行）。未知方法回 `{}`，不卡死会话。
 */
export function createAntigravityServerRequestHandler(
  options: AntigravityServerRequestHandlerOptions,
): (method: string, params: unknown) => unknown {
  return (method, params) => {
    if (method !== ANTIGRAVITY_ACP_METHODS.requestPermission) return {}
    const request = (params ?? {}) as {
      sessionId?: string
      options?: Array<{ optionId?: string; name?: string; kind?: string }>
    }
    const sessionOptions = (request.options ?? []).filter(
      (item): item is { optionId: string; name?: string; kind?: string } =>
        typeof item?.optionId === 'string',
    )
    if (sessionOptions.length === 0) {
      return { outcome: { outcome: 'cancelled' } }
    }
    const mode = options.getPermissionMode(request.sessionId)
    const allowAll = mode === 'allow-all'
    const chosen = allowAll
      ? (sessionOptions.find(
          (item) =>
            item.kind === 'allow_once' ||
            item.kind === 'allow_always' ||
            /^allow/i.test(item.optionId),
        ) ?? sessionOptions[0]!)
      : (sessionOptions.find(
          (item) =>
            item.kind === 'reject_once' ||
            item.kind === 'reject_always' ||
            /^(?:deny|reject)/i.test(item.optionId),
        ) ?? sessionOptions[sessionOptions.length - 1]!)
    return { outcome: { outcome: 'selected', optionId: chosen.optionId } }
  }
}

export interface WrapAntigravityAcpSessionOptions {
  transport: AntigravityAcpTransport
  sessionId: string
  spec: SessionSpec
  /** `session/load` 回放的历史（resume 时传入，用于重建回退点） */
  history?: readonly AntigravityAcpUpdate[]
  /** 回退到第 0 轮之前（空会话）时创建全新会话 */
  createFreshSession?: () => Promise<{ sessionId: string }>
  onSessionIdChange?: (previousId: string, nextId: string) => void
  onClosed?: (sessionId: string) => void
}

interface ActiveAcpTurn {
  userPrompt: string
  startedAt: number
  text: string
  messageId?: string
  toolCallIds: Set<string>
  toolCallCount: number
  lastFingerprint?: string
  identicalRun: number
  toolInfo: Map<string, { name?: string; args?: unknown }>
  reject: (error: Error) => void
  settled: boolean
  cancelledBy?: 'abort' | 'watchdog' | 'timeout'
  nudged: boolean
  nudgeReason?: WatchdogReason
  timedOut: boolean
}

export function wrapAntigravityAcpSession(opts: WrapAntigravityAcpSessionOptions): SessionHandle {
  const { transport, spec } = opts
  const workingDirectory = spec.workingDirectory ? resolve(spec.workingDirectory) : undefined
  let currentSessionId = opts.sessionId
  let busy = false
  let turnPoints = buildAntigravityTurnPoints(opts.history ?? [])
  let latestUsage: ContextUsage | undefined
  let contextWindow: number | undefined
  let activeTurn: ActiveAcpTurn | undefined

  const handlers = new Set<HarnessEventHandler>()

  const emit = (event: HarnessEvent): void => {
    for (const handler of handlers) {
      try {
        handler(event)
      } catch {
        // 单个订阅方异常不影响其他订阅方
      }
    }
  }

  const updateUsage = (used: number | undefined, size: number | undefined): void => {
    if (typeof size === 'number' && size > 0) contextWindow = size
    if (typeof used !== 'number' || !Number.isFinite(used)) return
    latestUsage =
      contextWindow !== undefined && contextWindow > 0
        ? { tokens: used, limit: contextWindow }
        : { tokens: used }
  }

  const usageField = (): { contextUsage?: ContextUsage } =>
    latestUsage === undefined ? {} : { contextUsage: { ...latestUsage } }

  const handleToolUpdate = (update: AntigravityToolUpdate): void => {
    const tool = activeTurn
    if (!tool) return
    const id = update.toolCallId ?? update.title ?? update.name ?? 'unknown-tool'
    const info = tool.toolInfo.get(id) ?? {}
    if (typeof update.name === 'string' && update.name.trim() !== '') info.name = update.name
    if (update.args !== undefined) info.args = update.args
    tool.toolInfo.set(id, info)

    const rawName = info.name ?? update.name
    const firstSeen =
      !tool.toolCallIds.has(id) &&
      (update.sessionUpdate === 'tool_call' ||
        update.status === 'in_progress' ||
        update.status === 'pending')
    if (firstSeen) {
      tool.toolCallIds.add(id)
      tool.toolCallCount += 1
      const fp = toolCallFingerprint(rawName ?? 'unknown', info.args)
      tool.identicalRun = fp === tool.lastFingerprint ? tool.identicalRun + 1 : 1
      tool.lastFingerprint = fp
      const name = mapAntigravityEventToolName(rawName)
      const detail = antigravityToolCallDetail(info.args)
      emit({
        type: 'tool-call',
        name,
        ...(detail === undefined ? {} : { detail }),
        ...(isAntigravityShellTool(rawName) ? { shell: true as const } : {}),
      })
    }

    if (isTerminalToolStatus(update.status) && isAntigravityShellTool(rawName)) {
      const command = antigravityToolCommand(info.args ?? update.args)
      const output = extractToolOutput({ ...update, args: update.args ?? info.args })
      emit({
        type: 'tool-result',
        name: 'bash',
        ...(command === undefined ? {} : { command }),
        ok: !isToolFailure(update),
        ...(output === undefined ? {} : { output }),
      })
    }
  }

  const handleUpdate = (update: AntigravityAcpUpdate): void => {
    if (!update || typeof update !== 'object') return
    const kind = (update as { sessionUpdate?: unknown }).sessionUpdate
    switch (kind) {
      case 'agent_message_chunk': {
        const chunk = update as AntigravityTextChunkUpdate
        const text = chunk.content?.text
        if (typeof text !== 'string' || text === '') return
        if (activeTurn) {
          activeTurn.text += text
          if (activeTurn.messageId === undefined && typeof chunk.messageId === 'string' && chunk.messageId.trim() !== '') {
            activeTurn.messageId = chunk.messageId.trim()
          }
        }
        emit({ type: 'message', text })
        return
      }
      case 'agent_thought_chunk': {
        const chunk = update as AntigravityTextChunkUpdate
        const text = chunk.content?.text
        if (typeof text === 'string' && text !== '') {
          emit({ type: 'reasoning', text })
        }
        return
      }
      case 'tool_call':
      case 'tool_call_update':
        handleToolUpdate(update as AntigravityToolUpdate)
        return
      case 'usage_update': {
        const usage = update as AntigravityUsageUpdate
        updateUsage(usage.used, usage.size)
        return
      }
      default:
        return
    }
  }

  const offNotification = transport.onNotification((method, params) => {
    if (method !== ANTIGRAVITY_ACP_METHODS.sessionUpdate) return
    const payload = params as { sessionId?: string; update?: AntigravityAcpUpdate } | undefined
    if (!payload || payload.sessionId !== currentSessionId || !payload.update) return
    handleUpdate(payload.update)
  })

  const cancelActiveTurn = (reason: 'abort' | 'watchdog' | 'timeout', message: string): void => {
    const turn = activeTurn
    if (!turn || turn.settled) return
    turn.cancelledBy = reason
    try {
      transport.notify(ANTIGRAVITY_ACP_METHODS.sessionCancel, { sessionId: currentSessionId })
    } catch {
      // 进程已退出时忽略
    }
    turn.settled = true
    const error =
      reason === 'timeout'
        ? new HarnessError('timeout', message)
        : reason === 'watchdog'
          ? new HarnessError('aborted', message)
          : new HarnessError('aborted', message)
    turn.reject(error)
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

      let rejectTurn!: (error: Error) => void
      const turn: ActiveAcpTurn = {
        userPrompt: prompt,
        startedAt,
        text: '',
        toolCallIds: new Set(),
        toolCallCount: 0,
        identicalRun: 0,
        toolInfo: new Map(),
        reject: (error) => rejectTurn(error),
        settled: false,
        nudged: false,
        timedOut: false,
      }
      const turnPromise = new Promise<never>((_, reject) => {
        rejectTurn = reject
      })
      // 外部 abort / 超时 / 看门狗会先 reject 这个 promise；挂一个兜底 catch 避免未处理拒绝告警。
      void turnPromise.catch(() => undefined)
      activeTurn = turn

      const timeoutMs = options?.timeoutMs ?? NO_LIMIT_TIMEOUT_MS
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined
      let watchdogTimer: ReturnType<typeof setInterval> | undefined

      if (timeoutMs > 0 && timeoutMs < NO_LIMIT_TIMEOUT_MS) {
        timeoutTimer = setTimeout(() => {
          turn.timedOut = true
          cancelActiveTurn('timeout', `Antigravity 单轮等待超时（${timeoutMs}ms）`)
        }, timeoutMs)
        timeoutTimer.unref?.()
      }

      const watchdog = options?.watchdog
      if (watchdog !== undefined) {
        watchdogTimer = setInterval(() => {
          if (turn.settled || turn.nudged || turn.timedOut) return
          const reason: WatchdogReason | undefined =
            watchdog.maxElapsedMs !== undefined && elapsed() >= watchdog.maxElapsedMs
              ? 'elapsed'
              : watchdog.maxToolCalls !== undefined && turn.toolCallCount >= watchdog.maxToolCalls
                ? 'tool-calls'
                : watchdog.maxIdenticalToolCalls !== undefined &&
                    turn.identicalRun >= watchdog.maxIdenticalToolCalls
                  ? 'identical-tool-calls'
                  : undefined
          if (reason === undefined) return
          turn.nudged = true
          turn.nudgeReason = reason
          cancelActiveTurn('watchdog', 'Antigravity 轮次触发看门狗')
        }, WATCHDOG_TICK_MS)
        watchdogTimer.unref?.()
      }

      try {
        const promptPromise = transport.request<AntigravityPromptResult>(
          ANTIGRAVITY_ACP_METHODS.sessionPrompt,
          {
            sessionId: currentSessionId,
            prompt: [{ type: 'text', text: prompt }],
          },
          0,
        )
        void promptPromise.catch(() => undefined)
        const response = await Promise.race([promptPromise, turnPromise])

        if (turn.nudged) {
          return {
            ...(turn.text === '' ? {} : { text: turn.text }),
            timedOut: false,
            nudged: true,
            ...(turn.nudgeReason === undefined ? {} : { nudgeReason: turn.nudgeReason }),
            elapsedMs: elapsed(),
            toolCallCount: turn.toolCallCount,
            ...usageField(),
          }
        }
        if (turn.timedOut) {
          return {
            ...(turn.text === '' ? {} : { text: turn.text }),
            timedOut: true,
            abortedOnTimeout: true,
            elapsedMs: elapsed(),
            toolCallCount: turn.toolCallCount,
            ...usageField(),
          }
        }
        if (turn.cancelledBy === 'abort' || response.stopReason === 'cancelled') {
          throw new HarnessError('aborted', 'Antigravity turn cancelled')
        }

        if (latestUsage === undefined && response.usage?.totalTokens !== undefined) {
          updateUsage(response.usage.totalTokens, undefined)
        }
        emit({ type: 'idle', aborted: false })

        const text = turn.text === '' ? undefined : turn.text
        if (turn.messageId !== undefined) {
          turnPoints.push({
            eventId: turn.messageId,
            userMessage: prompt,
            timestamp: new Date(startedAt).toISOString(),
            messageId: turn.messageId,
          })
        }

        if (options?.responseSchema !== undefined) {
          const rawText = text ?? ''
          const recovered = tryParseStructuredText(rawText, options.responseSchema)
          if (recovered.ok) {
            return {
              text: recovered.text,
              timedOut: false,
              elapsedMs: elapsed(),
              toolCallCount: turn.toolCallCount,
              ...usageField(),
            }
          }
          throw attachRawStructuredText(new HarnessError('invalid-options', recovered.reason), rawText)
        }

        return {
          ...(text === undefined ? {} : { text }),
          timedOut: false,
          elapsedMs: elapsed(),
          toolCallCount: turn.toolCallCount,
          ...usageField(),
        }
      } catch (error) {
        if (turn.nudged) {
          return {
            ...(turn.text === '' ? {} : { text: turn.text }),
            timedOut: false,
            nudged: true,
            ...(turn.nudgeReason === undefined ? {} : { nudgeReason: turn.nudgeReason }),
            elapsedMs: elapsed(),
            toolCallCount: turn.toolCallCount,
            ...usageField(),
          }
        }
        if (turn.timedOut) {
          return {
            ...(turn.text === '' ? {} : { text: turn.text }),
            timedOut: true,
            abortedOnTimeout: true,
            elapsedMs: elapsed(),
            toolCallCount: turn.toolCallCount,
            ...usageField(),
          }
        }
        throw toAntigravityHarnessError(error)
      } finally {
        if (activeTurn === turn) activeTurn = undefined
        if (watchdogTimer !== undefined) clearInterval(watchdogTimer)
        if (timeoutTimer !== undefined) clearTimeout(timeoutTimer)
        busy = false
      }
    },

    async abort(): Promise<void> {
      cancelActiveTurn('abort', 'Antigravity turn aborted')
    },

    on(handler: HarnessEventHandler): () => void {
      handlers.add(handler)
      return () => {
        handlers.delete(handler)
      }
    },

    async listRewindPoints(): Promise<RewindPoints> {
      if (busy) {
        return { fileChangeTrackingEnabled: false, unavailableReason: 'session-busy', points: [] }
      }
      const points: RewindPoint[] = turnPoints.map((record) => ({
        eventId: record.eventId,
        userMessage: record.userMessage,
        timestamp: record.timestamp,
        canRestoreFiles: false,
        fileCount: 0,
        turnChangedFiles: false,
        linesAdded: 0,
        linesRemoved: 0,
        isAutopilotContinuation: false,
      }))
      return { fileChangeTrackingEnabled: false, points }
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
        return { outcome: 'session-busy', restoredFiles: [], skippedFiles: [] }
      }

      const targetIdx = turnPoints.findIndex((record) => record.eventId === eventId)
      if (targetIdx < 0) {
        return {
          outcome: 'truncation-failed',
          restoredFiles: [],
          skippedFiles: [],
          error: `找不到 Antigravity 回退点 ${eventId}`,
        }
      }

      const previousSessionId = currentSessionId
      try {
        let nextId: string
        let remaining: typeof turnPoints
        if (targetIdx === 0) {
          if (!opts.createFreshSession) {
            throw new HarnessError('runtime', 'Antigravity 会话无法回退到首轮之前（缺少新建会话入口）')
          }
          const fresh = await opts.createFreshSession()
          nextId = fresh.sessionId
          remaining = []
        } else {
          // `session/fork` 的 `_meta.jetbrains.air.fork.messageId` 是「保留到该 messageId 所在轮」
          // （包含式）；`rewind(eventId)` 契约是排除式，故取目标轮的前一轮 messageId 作为边界。
          const boundary = turnPoints[targetIdx - 1]!.messageId
          const forked = await transport.request<AntigravityForkResult>(
            ANTIGRAVITY_ACP_METHODS.sessionFork,
            {
              sessionId: previousSessionId,
              ...(workingDirectory ? { cwd: workingDirectory } : {}),
              mcpServers: [],
              _meta: { jetbrains: { air: { fork: { messageId: boundary } } } },
            },
          )
          if (!forked?.sessionId) {
            throw new HarnessError('runtime', 'Antigravity session/fork 未返回新 sessionId')
          }
          nextId = forked.sessionId
          remaining = turnPoints.slice(0, targetIdx)
        }

        currentSessionId = nextId
        turnPoints = remaining
        opts.onSessionIdChange?.(previousSessionId, nextId)
        await transport
          .request(ANTIGRAVITY_ACP_METHODS.sessionClose, { sessionId: previousSessionId })
          .catch(() => undefined)

        return {
          outcome: 'success',
          restoredFiles: [],
          skippedFiles: [],
          newSessionId: nextId,
        }
      } catch (error) {
        const harnessError = toAntigravityHarnessError(error)
        return {
          outcome: 'truncation-failed',
          restoredFiles: [],
          skippedFiles: [],
          error: harnessError.message,
        }
      }
    },

    async truncate(eventId: string): Promise<TruncateResult> {
      requireEventId(eventId)
      const result = await this.rewind(eventId, 'conversation')
      if (result.outcome !== 'success') {
        throw new HarnessError('runtime', result.error ?? `Antigravity truncate failed: ${result.outcome}`)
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
        await transport.request(ANTIGRAVITY_ACP_METHODS.sessionClose, { sessionId: sid })
      } catch (error) {
        throw toAntigravityHarnessError(error)
      }
    },
  }
}
