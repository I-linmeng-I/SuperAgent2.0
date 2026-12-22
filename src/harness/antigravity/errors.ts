/**
 * Antigravity 错误 → 执行层错误映射。
 *
 * 覆盖 ACP JSON-RPC 错误、headless `status: ERROR` 文案、进程启动失败与通用网络错误，
 * 统一分类到 `HarnessErrorCode`（与 copilot / codex / zcode 同一错误语义）。
 */

import { HarnessError, type HarnessErrorCode } from '../types.js'
import { classifyError, messageOf, type ErrorHint } from '../copilot/errors.js'
import { ANTIGRAVITY_INSTALL_HINT } from './locate.js'
import type { AntigravityRpcErrorBody } from './protocol.js'

const ANTIGRAVITY_AUTH_RE =
  /\b(401|403|unauthorized|not signed in|sign in|login|invalid api key|invalid_api_key|authentication required|missing bearer|no cached credentials)\b/i
const ANTIGRAVITY_MODEL_RE =
  /model .* (?:not recognized|not found|is not available|not available|unrecognized)|invalid model selection|no available model|unknown model/i
const ANTIGRAVITY_MODEL_CONFLICT_RE = /conflicts with --effort/i
const ANTIGRAVITY_PERMISSION_RE =
  /permission[\s_-]*denied|permission check failed|not allowed/i
const ANTIGRAVITY_ABORT_RE = /\b(cancelled|canceled|aborted|stopped|interrupted)\b/i
const ANTIGRAVITY_TRANSIENT_RE =
  /\b(429|500|502|503|504)\b|fetch failed|econnreset|econnrefused|econnreset|socket hang up|network error|failed to connect/i
const ANTIGRAVITY_INVALID_RE = /invalid (?:params|param|argument|option|value)|must be one of|unknown flag|flags provided but not defined/i
const ANTIGRAVITY_SESSION_MISSING_RE = /session not found|session .* not found|no such session/i

export class AntigravityRpcError extends Error {
  readonly rpcCode: number
  readonly data?: unknown

  constructor(body: AntigravityRpcErrorBody, method?: string) {
    super(method ? `${method}: [${body.code}] ${body.message}` : `[${body.code}] ${body.message}`)
    this.name = 'AntigravityRpcError'
    this.rpcCode = body.code
    this.data = body.data
  }
}

function extractStatusCode(text: string): number | undefined {
  const match = /\b(401|403|404|429|500|502|503|504)\b/.exec(text)
  return match ? Number(match[1]) : undefined
}

export function classifyAntigravityError(error: unknown, hint: ErrorHint = {}): HarnessErrorCode {
  if (error instanceof HarnessError) return error.code

  if (error instanceof AntigravityRpcError) {
    if (error.rpcCode === -32602) return 'invalid-options'
    const msg = error.message
    if (ANTIGRAVITY_SESSION_MISSING_RE.test(msg)) return 'invalid-options'
    if (ANTIGRAVITY_AUTH_RE.test(msg) || error.rpcCode === -32000) return 'auth'
    if (ANTIGRAVITY_MODEL_RE.test(msg)) return 'model-not-found'
    if (ANTIGRAVITY_PERMISSION_RE.test(msg)) return 'permission-denied'
    return 'runtime'
  }

  const name =
    typeof error === 'object' && error !== null && typeof (error as { name?: unknown }).name === 'string'
      ? (error as { name: string }).name
      : undefined
  const code =
    typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : undefined
  const msg = messageOf(error)

  if (name === 'AbortError' || code === 'ABORT_ERR' || code === 'ERR_ABORTED' || ANTIGRAVITY_ABORT_RE.test(msg)) {
    return 'aborted'
  }
  if (code === 'ENOENT' || /ENOENT|未找到 Antigravity CLI|not installed/i.test(msg)) {
    return 'construction'
  }
  if (ANTIGRAVITY_MODEL_CONFLICT_RE.test(msg)) return 'invalid-options'
  if (ANTIGRAVITY_MODEL_RE.test(msg)) return 'model-not-found'
  if (ANTIGRAVITY_AUTH_RE.test(msg)) return 'auth'
  if (ANTIGRAVITY_PERMISSION_RE.test(msg)) return 'permission-denied'
  if (ANTIGRAVITY_INVALID_RE.test(msg)) return 'invalid-options'
  if (ANTIGRAVITY_TRANSIENT_RE.test(msg)) return 'connection'

  const statusCode = hint.statusCode ?? extractStatusCode(msg)
  return classifyError(error, {
    ...hint,
    ...(statusCode !== undefined ? { statusCode } : {}),
  })
}

export function toAntigravityHarnessError(error: unknown, hint: ErrorHint = {}): HarnessError {
  if (error instanceof HarnessError) return error
  const msg = messageOf(error)
  const code = classifyAntigravityError(error, hint)
  if (code === 'construction' && /\bENOENT\b/i.test(msg) && !msg.includes('ANTIGRAVITY_CLI_PATH')) {
    return new HarnessError('construction', `启动 Antigravity CLI 失败（ENOENT）：${ANTIGRAVITY_INSTALL_HINT} 原始错误：${msg}`, error)
  }
  return new HarnessError(code, msg || 'Antigravity execution failed', error)
}

/** headless `result.status !== SUCCESS` 的 error 文案 → HarnessError。 */
export function antigravityHeadlessError(
  status: string | undefined,
  errorMessage: string | undefined,
): HarnessError {
  const message = (errorMessage ?? '').trim() || `Antigravity 轮次失败（status=${status ?? 'unknown'}）`
  if (status === 'CANCELED') return new HarnessError('aborted', message)
  if (status === 'INTERRUPTED') return new HarnessError('aborted', message)
  const code = classifyAntigravityError(new Error(message))
  return new HarnessError(code === 'unknown' ? 'runtime' : code, message)
}
