/**
 * 真实事件形状的构造器。
 *
 * 依据：2026-11-19 用 copilot 1.0.112 + BYOK 实测采样。
 * 信封固定为 `{type, data, id, timestamp, parentId}`，字段名与真实输出一致。
 */

export function event(type: string, data: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type,
    data,
    id: 'evt-' + Math.random().toString(16).slice(2),
    timestamp: '2026-11-19T00:00:00.000Z',
    parentId: null,
  })
}

/** 裸事件（无 data 信封），用于 result 这类真实形状 */
export function bareEvent(type: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type, timestamp: '2026-11-19T00:00:00.000Z', ...extra })
}

export const delta = (text: string): string => event('assistant.message_delta', { messageId: 'm1', deltaContent: text })

export const message = (content: string, extra: Record<string, unknown> = {}): string =>
  event('assistant.message', { messageId: 'm1', model: 'deepseek-flash', content, toolRequests: [], ...extra })

export const toolCallDelta = (id: string, name: string, inputDelta: string): string =>
  event('assistant.tool_call_delta', { toolCallId: id, toolName: name, toolType: 'function', inputDelta })

export const toolExecutionStart = (id: string, name: string, args: unknown): string =>
  event('tool.execution_start', { toolCallId: id, toolName: name, arguments: args, model: 'deepseek-flash', turnId: '0' })

export const toolExecutionComplete = (id: string, success: boolean, result: unknown): string =>
  event('tool.execution_complete', { toolCallId: id, success, result, model: 'deepseek-flash', turnId: '0' })

/** 可重试的中间失败 */
export const callFailure = (errorMessage: string): string =>
  event('model.call_failure', { model: 'deepseek-flash', durationMs: 10_000, source: 'top_level', errorMessage })

export const turnRetry = (reason = 'transport'): string => event('assistant.turn_retry', { turnId: '0', model: 'deepseek-flash', reason })

export const finalResult = (result = 'success'): string => event('model.call_final_result', { model: 'deepseek-flash', isByok: true, result })

export const instructionUpdate = (name: string, content: string, authority = 'repository'): string =>
  event('instruction.update', { name, content, authority, lifetime: 'session', boundary: 'repository', fallback: false, postInitial: false })

export const userMessage = (content: string): string =>
  event('user.message', { content, hasSubmittedTask: false, messageId: 'u1', interactionId: 'i1', turnId: '0' })

export const sessionInfo = (message: string, infoType = 'error'): string => event('session.info', { infoType, message })

export const toolRequestsMessage = (content: string, requests: unknown[]): string =>
  message(content, { toolRequests: requests })

/** 进程级结束事件 */
export const resultEvent = (exitCode = 0): string => bareEvent('result', { sessionId: 's1', exitCode })

export function jsonl(...lines: string[]): string {
  return lines.join('\n') + '\n'
}
