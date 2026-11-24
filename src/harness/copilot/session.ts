/**
 * 会话包装与事件归一化。
 * 设计见 docs/framework.md §4.5。
 *
 * 边界：只负责「创建 / 复用会话、发一轮、订阅事件、中止、按轮回退、断开」。
 * 不拼装角色块、不选择工具集、不做重试与日志输出。
 * 回退只透传 SDK `session.rpc.history.*` 能力，不做「该不该回退」的判定 ——
 * 偏离判定属编排层（见 docs/architecture.md §6.3.1）。
 * 事件归一化把 SDK 的 100+ 事件类型收敛到 4 类语义事件 + 1 个透传兜底。
 */

import type {
  CopilotSession,
  MessageOptions,
  ResponseSchema,
  ResumeSessionOptions,
  SessionEvent,
  SessionEventType,
} from '@microsoft/copilot-sdk'

import {
  HarnessError,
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
} from '../types.js'
import type { CopilotClientHandle } from './client.js'
import { toHarnessError } from './errors.js'
import { buildSessionOptions } from './options.js'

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
    case 'tool.execution_start':
      return { type: 'tool-call', name: event.data.toolName }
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

/** 包装 SDK 会话为执行层句柄。 */
function wrapSession(raw: CopilotSession, spec: SessionSpec): SessionHandle {
  return {
    sessionId: raw.sessionId,
    ...(spec.name === undefined ? {} : { name: spec.name }),

    async send(prompt: string, options?: TurnOptions): Promise<TurnResult> {
      if (prompt.trim() === '') {
        throw new HarnessError('invalid-options', 'prompt 不能为空')
      }

      const startedAt = Date.now()
      let toolCallCount = 0
      const unsubscribe = raw.on('tool.execution_start', () => {
        toolCallCount += 1
      })

      const elapsed = (): number => Date.now() - startedAt

      try {
        if (options?.responseSchema !== undefined) {
          const result = await raw.sendAndWait(
            { prompt } as MessageOptions,
            options.responseSchema as unknown as ResponseSchema<unknown>,
            options.timeoutMs,
          )
          return {
            text: toText(result),
            timedOut: false,
            elapsedMs: elapsed(),
            toolCallCount,
          }
        }

        const event = await raw.sendAndWait(prompt, options?.timeoutMs)
        const text = event?.data.content
        return {
          ...(text === undefined ? {} : { text }),
          timedOut: false,
          elapsedMs: elapsed(),
          toolCallCount,
        }
      } catch (error) {
        const harness = toHarnessError(error)
        if (harness.code === 'timeout') {
          return { timedOut: true, elapsedMs: elapsed(), toolCallCount }
        }
        throw harness
      } finally {
        unsubscribe()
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
      return raw.on((event: SessionEvent) => {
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
  const options = buildSessionOptions(spec, inference)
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

  const built = buildSessionOptions(spec, inference)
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
