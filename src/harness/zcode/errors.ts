/**
 * ZCode 错误 → 执行层错误映射。
 *
 * 把 `turn.failed` 的 `ZCodeErrorPayload`、协议错误、传输层错误分类到
 * 现有 `HarnessErrorCode`，与 `copilot/errors.ts` 保持同一错误语义。
 */

import { HarnessError, type HarnessErrorCode } from '../types.js'
import { classifyError, messageOf, type ErrorHint } from '../copilot/errors.js'
import type { ZCodeErrorBody, ZCodeErrorPayload } from './protocol.js'

const ZCODE_ABORT_RE = /\b(cancelled|canceled|aborted|stopped)\b/i
const ZCODE_PERMISSION_RE = /permission[\s_-]*denied|not allowed|forbidden tool/i
const ZCODE_INVALID_PARAMS_CODE = -32602

export class ZCodeRpcError extends Error {
  readonly rpcCode: number
  readonly data?: unknown

  constructor(body: ZCodeErrorBody, method?: string) {
    super(method ? `${method}: [${body.code}] ${body.message}` : `[${body.code}] ${body.message}`)
    this.name = 'ZCodeRpcError'
    this.rpcCode = body.code
    this.data = body.data
  }
}

function extractStatusCode(payload: ZCodeErrorPayload): number | undefined {
  if (typeof payload.data === 'object' && payload.data !== null) {
    const rec = payload.data as Record<string, unknown>
    if (typeof rec.statusCode === 'number') return rec.statusCode
    if (typeof rec.status === 'number') return rec.status
  }
  const combined = [payload.message, payload.detail, payload.underlyingErrorMessage]
    .filter((item): item is string => typeof item === 'string')
    .join(' ')
  const match = /\b(401|403|404|429|500|502|503|504)\b/.exec(combined)
  return match ? Number(match[1]) : undefined
}

export function zcodePayloadToHarnessError(payload: ZCodeErrorPayload): HarnessError {
  const parts = [
    payload.message,
    payload.underlyingErrorMessage && payload.underlyingErrorMessage !== payload.message
      ? payload.underlyingErrorMessage
      : undefined,
    payload.detail && payload.detail !== payload.message ? payload.detail : undefined,
  ].filter((item): item is string => Boolean(item && item.trim()))
  const message = parts.join(' | ') || 'ZCode turn failed'

  const combinedLower = `${payload.type ?? ''} ${payload.code ?? ''} ${message}`.toLowerCase()

  if (ZCODE_ABORT_RE.test(payload.type ?? '') || ZCODE_ABORT_RE.test(payload.code ?? '')) {
    return new HarnessError('aborted', message, payload)
  }
  if (ZCODE_PERMISSION_RE.test(combinedLower)) {
    return new HarnessError('permission-denied', message, payload)
  }

  const statusCode = extractStatusCode(payload)
  const hint: ErrorHint = {
    ...(payload.type ? { errorType: payload.type } : {}),
    ...(payload.code ? { errorCode: payload.code } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
  }
  let code: HarnessErrorCode = classifyError(new Error(message), hint)
  if (code === 'unknown' && payload.retryable === true) {
    code = 'connection'
  }
  return new HarnessError(code, message, payload)
}

export function toZCodeHarnessError(error: unknown): HarnessError {
  if (error instanceof HarnessError) return error
  if (error instanceof ZCodeRpcError) {
    if (error.rpcCode === ZCODE_INVALID_PARAMS_CODE) {
      return new HarnessError('invalid-options', error.message, error)
    }
    const lower = error.message.toLowerCase()
    if (lower.includes('reasoning level') || lower.includes('invalid params')) {
      return new HarnessError('invalid-options', error.message, error)
    }
    if (lower.includes('not found') && lower.includes('model')) {
      return new HarnessError('model-not-found', error.message, error)
    }
    const classified = classifyError(error)
    return new HarnessError(classified === 'unknown' ? 'runtime' : classified, error.message, error)
  }

  const msg = messageOf(error)
  if (ZCODE_PERMISSION_RE.test(msg)) {
    return new HarnessError('permission-denied', msg, error)
  }
  const classified = classifyError(error)
  return new HarnessError(classified, msg, error)
}
