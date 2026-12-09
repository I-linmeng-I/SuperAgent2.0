/**
 * 会话包装与事件归一化。
 * 设计见 docs/framework.md §4.5。
 *
 * 边界：只负责「创建 / 复用会话、发一轮、订阅事件、中止、按轮回退、断开」。
 * 不拼装角色块、不选择工具集、不做重试与日志输出。
 * 回退只透传 SDK `session.rpc.history.*` 能力，不做「该不该回退」的判定 ——
 * 偏离判定属编排层（见 docs/architecture.md §6.3.1）。
 * 事件归一化把 SDK 的 100+ 事件类型收敛到 6 类语义事件 + 1 个透传兜底。
 */

import type {
  CopilotSession,
  MessageOptions,
  ResponseSchema,
  ResumeSessionOptions,
  SessionEvent,
  SessionEventType,
} from '@microsoft/copilot-sdk'
import { createHash } from 'node:crypto'

import {
  HarnessError,
  NO_LIMIT_TIMEOUT_MS,
  type ContextUsage,
  type HarnessEvent,
  type HarnessEventHandler,
  type InferenceSpec,
  type RewindMode,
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
import type { CopilotClientHandle } from './client.js'
import { toHarnessError } from './errors.js'
import { buildSessionOptions } from './options.js'
import { attachRawStructuredText, tryParseStructuredText } from '../json-repair.js'

/**
 * 高频流式事件黑名单。
 *
 * 这些事件在单轮内可能产生数百到数千条，逐条向上归一化会淹没调用方。
 * 归一化时直接丢弃；需要原始流式内容的调用方直接订阅 SDK 会话。
 */
const NOISE_EVENTS: ReadonlySet<SessionEventType> = new Set<SessionEventType>([
  'assistant.message_delta',
  'assistant.reasoning_delta',
  'assistant.streaming_delta',
  'assistant.tool_call_delta',
  'tool.execution_progress',
  'tool.shell_output',
])

/**
 * 看门狗轮询间隔。
 *
 * 阈值本身是「分钟级」，1s 粒度已经足够；用 `setInterval` 而不是 `setTimeout`，
 * 因为判定依赖**活的** `toolCallCount`，单次到期就 cancel 会漏掉「工具数已超但时间未到」。
 */
const WATCHDOG_TICK_MS = 1_000

/**
 * 工具调用的稳定指纹 = `toolName + 参数`（参数按键名字典序序列化）。
 *
 * 为什么不能只比工具名：工人连读 5 个文件、连改 5 个文件都是正常工作形态，
 * 按工具名判「原地打转」会大量误杀。真正的病态是**同名 + 同参数反复重试**。
 *
 * 为什么不能直接 `JSON.stringify(args)`：对象键序不稳，同一组参数会得到不同串，
 * 打转永远数不到阈值。
 */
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

/**
 * 工具参数里最能说明「在动什么」的字段，按优先级取第一个。
 *
 * 只为进度播报服务：`name` 已单独给出，这里补路径 / 命令这类人类一眼能懂的线索。
 */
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

/**
 * 工具参数里的行范围（如 Copilot `view` 的 `view_range: [120, 200]`）。
 *
 * 只认语义明确的形式：`[起始, 结束]` 数组与 `startLine` / `endLine`。
 * 不做 `offset` / `limit` 猜测 —— 猜错会显示错误的行号，宁可不显示。
 */
function toolCallLineRange(args: unknown): { from: number; to?: number } | undefined {
  if (args === null || typeof args !== 'object') return undefined
  const record = args as Record<string, unknown>
  for (const key of ['view_range', 'line_range', 'range'] as const) {
    const value = record[key]
    if (!Array.isArray(value)) continue
    const [from, to] = value
    if (typeof from !== 'number' || !Number.isFinite(from)) continue
    if (typeof to === 'number' && Number.isFinite(to)) return { from, to }
    return { from }
  }
  const start = record.startLine ?? record.start_line
  if (typeof start !== 'number' || !Number.isFinite(start)) return undefined
  const end = record.endLine ?? record.end_line
  return typeof end === 'number' && Number.isFinite(end) ? { from: start, to: end } : { from: start }
}

/** CLI 在 shell 结果末尾追加的会话行（如 `<shellId: 1 completed with exit code 0>`） */
const SHELL_SESSION_MARKER = /^<shellId:.*>$/
/** CLI 在 shell 结果末尾追加的退出码行；标识名随命令变化（实测 `exit1` / `exit_literal` / `EXITCODE`） */
const SHELL_EXIT_MARKER = /^[A-Za-z_][A-Za-z0-9_]*=(-?\d+)$/

/**
 * 从 CLI shell 结果里剥出「命令真实退出码」与纯命令输出。
 *
 * CLI 会在结果尾部合成两类标记：`<shellId: N ... exit code M>`（会话退出码，恒 0）与
 * 一行 `<标识>=<退出码>`（**命令自身**的退出码，标识名随命令变化）。后者比
 * `shellExecution.exitCode`（外层 PowerShell 进程的退出码，实测恒 0）可靠，故优先取它。
 * 两者都拿不到时退回 `shellExecution.exitCode`，再退回 `success`；绝不猜测。
 */
export function readShellResult(
  raw: string,
  reportedExitCode: number | undefined,
  success: boolean,
): { output: string; exitCode?: number; ok: boolean } {
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  while (lines.length > 0 && (lines[lines.length - 1] ?? '').trim() === '') lines.pop()
  let exitCode: number | undefined
  for (let guard = 0; guard < 3 && lines.length > 0; guard += 1) {
    const last = (lines[lines.length - 1] ?? '').trim()
    if (SHELL_SESSION_MARKER.test(last)) {
      lines.pop()
      continue
    }
    const marker = SHELL_EXIT_MARKER.exec(last)
    if (marker?.[1] !== undefined) {
      exitCode ??= Number(marker[1])
      lines.pop()
      continue
    }
    break
  }
  const resolved = exitCode ?? reportedExitCode
  return {
    output: lines.join('\n'),
    ...(resolved === undefined ? {} : { exitCode: resolved }),
    ok: resolved === undefined ? success : resolved === 0,
  }
}

/**
 * 把 SDK 会话事件归一化成语义事件。
 *
 * 命中黑名单返回 `undefined`（调用方应跳过）。
 * 未识别的类型走 `raw` 兜底，保留原始事件供上层自行判断。
 */
export function normalizeEvent(event: SessionEvent): HarnessEvent | undefined {
  if (NOISE_EVENTS.has(event.type)) return undefined

  switch (event.type) {
    case 'assistant.message':
      return { type: 'message', text: event.data.content }
    // 只转完整推理块；`assistant.reasoning_delta` 在黑名单里（单轮上千条）。
    case 'assistant.reasoning':
      return { type: 'reasoning', text: event.data.content }
    case 'tool.execution_start': {
      const detail = toolCallDetail(event.data.arguments)
      const lines = toolCallLineRange(event.data.arguments)
      return {
        type: 'tool-call',
        name: event.data.toolName,
        ...(detail === undefined ? {} : { detail }),
        ...(lines === undefined ? {} : { lineFrom: lines.from }),
        ...(lines?.to === undefined ? {} : { lineTo: lines.to }),
        // `shellToolInfo` 只在终端 / shell 类工具上出现，是「是不是终端」的权威判据
        ...(event.data.shellToolInfo === undefined ? {} : { shell: true as const }),
      }
    }
    case 'assistant.idle':
      return { type: 'idle', aborted: event.data.aborted === true }
    case 'session.error':
      return {
        type: 'error',
        message: event.data.message,
        errorType: event.data.errorType,
        errorCode: event.data.errorCode,
        statusCode: event.data.statusCode,
        url: event.data.url,
      }
    default:
      return { type: 'raw', payload: event }
  }
}

/**
 * 校验回退边界事件 id。
 *
 * 空 id 在 SDK 侧只会得到一句模糊的 RPC 错误，这里提前拒掉，
 * 与 `send` / `resumeSession` 的空值校验保持同一风格。
 */
function requireEventId(eventId: string): void {
  if (typeof eventId !== 'string' || eventId.trim() === '') {
    throw new HarnessError('invalid-options', 'eventId 不能为空')
  }
}

/** 把 `sendAndWait` 的结构化结果压成文本。 */
function toText(result: unknown): string {
  if (typeof result === 'string') return result
  try {
    return JSON.stringify(result)
  } catch {
    return String(result)
  }
}

/** 超时后尽力中止本轮；失败不掩盖超时本身，由 `abortedOnTimeout` 上报。 */
async function abortQuietly(raw: CopilotSession): Promise<boolean> {
  try {
    await raw.abort()
    return true
  } catch {
    return false
  }
}

/** 包装 SDK 会话为执行层句柄。 */
function wrapSession(raw: CopilotSession, spec: SessionSpec): SessionHandle {
  /**
   * 单轮互斥。
   *
   * `send` 并发会让 `toolCallCount` 串味（同一会话的工具事件被两个计数器抢），
   * 且两轮同时推进历史无法归因。上一轮未结束时直接拒绝，调用方应先 `abort()`。
   */
  let busy = false

  /**
   * 上下文占用：SDK 的 `session.usage_info` 事件，由执行层上报真实 token 数。
   *
   * 订阅挂在句柄生命周期上而不是单轮内 —— 事件可能在轮次收尾时才发出，
   * 单轮内订阅会漏掉最后一次读数。上游从不发该事件时保持 `undefined`，
   * 上层据此显示「用量未知」，不得按字数估算。
   */
  let latestUsage: ContextUsage | undefined
  raw.on('session.usage_info', (event) => {
    latestUsage = {
      tokens: event.data.currentTokens,
      limit: event.data.tokenLimit,
      messages: event.data.messagesLength,
    }
  })
  const usageField = (): { contextUsage?: ContextUsage } =>
    latestUsage === undefined ? {} : { contextUsage: { ...latestUsage } }

  return {
    sessionId: raw.sessionId,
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
      let toolCallCount = 0
      let partialText: string | undefined
      // 同一工具 + 同一参数连续调用次数（原地打转检测，见 toolCallFingerprint）
      let identicalRun = 0
      let lastFingerprint: string | undefined
      const unsubscribeTools = raw.on('tool.execution_start', (event) => {
        toolCallCount += 1
        const fingerprint = toolCallFingerprint(event.data.toolName, event.data.arguments)
        identicalRun = fingerprint === lastFingerprint ? identicalRun + 1 : 1
        lastFingerprint = fingerprint
      })
      // 超时后 SDK 抛错不带最终文本，靠这层订阅保住已生成的部分产出。
      const unsubscribeText = raw.on('assistant.message', (event) => {
        partialText = event.data.content
      })

      const elapsed = (): number => Date.now() - startedAt

      // 「未指定」不能透传 undefined：SDK 会退回内部默认 60s，真实一轮就被掐断。
      const timeoutMs = options?.timeoutMs ?? NO_LIMIT_TIMEOUT_MS

      /**
       * 慢轮看门狗（docs/orchestration.md §9.2）。
       *
       * 三个维度任一达阈即主动 `abort()`：SDK 的 `sendAndWait` 会因此报错，
       * 靠 `nudged` 标记把它与真实失败区分开。`abort()` 失败时清掉标记，
       * 下个 tick 重试，而不是把「仍在跑」误报成已中止。
       */
      let nudged = false
      let nudgeReason: WatchdogReason | undefined
      let watchdogTimer: ReturnType<typeof setInterval> | undefined
      const watchdog = options?.watchdog
      if (watchdog !== undefined) {
        watchdogTimer = setInterval(() => {
          if (nudged) return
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
          void abortQuietly(raw).then((ok) => {
            if (ok) return
            nudged = false
            nudgeReason = undefined
          })
        }, WATCHDOG_TICK_MS)
      }

      try {
        if (options?.responseSchema !== undefined) {
          const result = await raw.sendAndWait(
            { prompt } as MessageOptions,
            options.responseSchema as unknown as ResponseSchema<unknown>,
            timeoutMs,
          )
          return {
            text: toText(result),
            timedOut: false,
            elapsedMs: elapsed(),
            toolCallCount,
            ...usageField(),
          }
        }

        const event = await raw.sendAndWait(prompt, timeoutMs)
        const text = event?.data.content ?? partialText
        return {
          ...(text === undefined ? {} : { text }),
          timedOut: false,
          elapsedMs: elapsed(),
          toolCallCount,
          ...usageField(),
        }
      } catch (error) {
        if (nudged) {
          // 看门狗已中止本轮：不是失败，交给上层决定续跑还是计入熔断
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
        const harness = toHarnessError(error)
        if (harness.code === 'timeout') {
          // 超时只报告不中止，会让本轮在后台继续跑工具（工人会真的改 worktree）。
          const abortedOnTimeout = await abortQuietly(raw)
          return {
            ...(partialText === undefined ? {} : { text: partialText }),
            timedOut: true,
            abortedOnTimeout,
            elapsedMs: elapsed(),
            toolCallCount,
            ...usageField(),
          }
        }
        // SDK 的 sendAndWait(prompt, responseSchema) 直接 JSON.parse 原始文本，
        // 模型输出 ```json 围栏或 <think> 时必然抛 SyntaxError。这里先做确定性剥离，
        // 剥离仍失败则把原始文本附在错误上，交给上层调一次裸 OpenAI API 修复。
        if (
          options?.responseSchema !== undefined &&
          harness.code !== 'aborted' &&
          partialText !== undefined &&
          partialText.trim() !== ''
        ) {
          const recovered = tryParseStructuredText(partialText, options.responseSchema)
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
            new HarnessError('invalid-options', recovered.reason, error),
            partialText,
          )
        }
        throw harness
      } finally {
        if (watchdogTimer !== undefined) clearInterval(watchdogTimer)
        unsubscribeTools()
        unsubscribeText()
        busy = false
      }
    },

    async abort(): Promise<void> {
      try {
        await raw.abort()
      } catch (error) {
        throw toHarnessError(error)
      }
    },

    on(handler: HarnessEventHandler): () => void {
      // shell 工具的开始信息（命令 + 名称）按 `toolCallId` 暂存，供完成事件拼出「命令 + 输出」
      const shellCalls = new Map<string, { name: string; command?: string }>()
      return raw.on((event: SessionEvent) => {
        if (event.type === 'tool.execution_start') {
          if (event.data.shellToolInfo !== undefined) {
            const args: unknown = event.data.arguments
            const rawCommand =
              args !== null && typeof args === 'object'
                ? (args as { command?: unknown }).command
                : undefined
            const command =
              event.data.shellToolInfo.displayCommand ??
              (typeof rawCommand === 'string' && rawCommand.trim() !== ''
                ? rawCommand.trim().replace(/\s+/g, ' ')
                : undefined)
            shellCalls.set(event.data.toolCallId, {
              name: event.data.toolName,
              ...(command === undefined ? {} : { command }),
            })
          }
          const normalized = normalizeEvent(event)
          if (normalized !== undefined) handler(normalized)
          return
        }
        if (event.type === 'tool.execution_complete') {
          const info = shellCalls.get(event.data.toolCallId)
          if (info === undefined) return
          shellCalls.delete(event.data.toolCallId)
          const raw = event.data.result?.detailedContent ?? event.data.result?.content ?? ''
          const summary = readShellResult(
            raw,
            event.data.shellExecution?.exitCode,
            event.data.success === true,
          )
          handler({
            type: 'tool-result',
            name: info.name,
            ...(info.command === undefined ? {} : { command: info.command }),
            ok: summary.ok,
            ...(summary.exitCode === undefined ? {} : { exitCode: summary.exitCode }),
            ...(summary.output === '' ? {} : { output: summary.output }),
          })
          return
        }
        const normalized = normalizeEvent(event)
        if (normalized !== undefined) handler(normalized)
      })
    },

    async listRewindPoints(): Promise<RewindPoints> {
      try {
        const result = await raw.rpc.history.listRewindPoints()
        return {
          fileChangeTrackingEnabled: result.fileChangeTrackingEnabled,
          ...(result.unavailableReason === undefined
            ? {}
            : { unavailableReason: result.unavailableReason }),
          points: result.points.map((point) => ({ ...point })),
        }
      } catch (error) {
        throw toHarnessError(error)
      }
    },

    async previewRewind(eventId: string): Promise<RewindPreview> {
      requireEventId(eventId)
      try {
        const result = await raw.rpc.history.previewRewind({ eventId })
        return {
          available: result.available,
          ...(result.reason === undefined ? {} : { reason: result.reason }),
          fileCount: result.fileCount,
          files: result.files.map((file) => ({ ...file })),
        }
      } catch (error) {
        throw toHarnessError(error)
      }
    },

    async rewind(eventId: string, mode?: RewindMode): Promise<RewindResult> {
      requireEventId(eventId)
      try {
        const result = await raw.rpc.history.rewind({ eventId, mode: mode ?? 'conversation' })
        return {
          outcome: result.outcome,
          ...(result.eventsRemoved === undefined
            ? {}
            : { eventsRemoved: result.eventsRemoved }),
          restoredFiles: [...result.restoredFiles],
          skippedFiles: result.skippedFiles.map((file) => ({ ...file })),
          ...(result.error === undefined ? {} : { error: result.error }),
        }
      } catch (error) {
        throw toHarnessError(error)
      }
    },

    async truncate(eventId: string): Promise<TruncateResult> {
      requireEventId(eventId)
      try {
        const result = await raw.rpc.history.truncate({ eventId })
        return {
          eventsRemoved: result.eventsRemoved,
          ...(result.checkpointCleanupFailed === undefined
            ? {}
            : { checkpointCleanupFailed: result.checkpointCleanupFailed }),
          ...(result.checkpointCleanupError === undefined
            ? {}
            : { checkpointCleanupError: result.checkpointCleanupError }),
        }
      } catch (error) {
        throw toHarnessError(error)
      }
    },

    async disconnect(): Promise<void> {
      try {
        await raw.disconnect()
      } catch (error) {
        throw toHarnessError(error)
      }
    },
  }
}

/**
 * 创建会话。
 *
 * `spec.sessionId` 若给出则复用该 id；否则由 SDK 生成。
 */
export async function createSession(
  client: CopilotClientHandle,
  spec: SessionSpec,
  inference: InferenceSpec,
): Promise<SessionHandle> {
  const options = buildSessionOptions(spec, inference, client.mode)
  let raw: CopilotSession
  try {
    raw = await client.raw.createSession(options)
  } catch (error) {
    throw toHarnessError(error)
  }
  return wrapSession(raw, spec)
}

/**
 * 复用既有会话。
 *
 * `sessionId` 必须非空。`spec.sessionId` 会被忽略，避免与入参冲突。
 */
export async function resumeSession(
  client: CopilotClientHandle,
  sessionId: string,
  spec: SessionSpec,
  inference: InferenceSpec,
): Promise<SessionHandle> {
  if (sessionId.trim() === '') {
    throw new HarnessError('invalid-options', 'sessionId 不能为空')
  }

  const built = buildSessionOptions(spec, inference, client.mode)
  const { sessionId: _ignoredSessionId, ...rest } = built
  const options = rest as ResumeSessionOptions

  let raw: CopilotSession
  try {
    raw = await client.raw.resumeSession(sessionId, options)
  } catch (error) {
    throw toHarnessError(error)
  }
  return wrapSession(raw, spec)
}
