/**
 * Codex 错误 → 执行层错误映射。
 *
 * `@openai/codex-sdk` 无结构化错误类型，退出失败仅抛字符串 Error；
 * 本模块把字符串错误、`turn.failed` 与顶层 `error` 事件统一映射到 `HarnessErrorCode`。
 */

import { HarnessError, type HarnessErrorCode } from '../types.js'
import { classifyError, messageOf, type ErrorHint } from '../copilot/errors.js'

const CODEX_ABORT_RE = /\b(aborted|abort_err|err_aborted|cancelled|canceled)\b/i
const CODEX_AUTH_RE =
  /\b(401|403|unauthorized|authentication|invalid_api_key|invalid api key|missing bearer|not logged in)\b/i
const CODEX_MODEL_RE =
  /model.*not supported|not supported when using codex|model_not_found|model not found|unknown model/i
const CODEX_PERMISSION_RE =
  /access to the path .* is denied|blocked by policy|permission[\s_-]*denied|not allowed/i
const CODEX_CONSTRUCTION_RE = /\bENOENT\b|未找到 Codex CLI|spawn .* ENOENT/i
const CODEX_TRANSIENT_RE =
  /\b(429|500|502|503|504)\b|websocket|econnrefused|econnreset|socket hang up|network error|failed to connect/i

function extractStatusCode(text: string): number | undefined {
  const match = /\b(401|403|404|429|500|502|503|504)\b/.exec(text)
  return match ? Number(match[1]) : undefined
}

export function classifyCodexError(error: unknown, hint: ErrorHint = {}): HarnessErrorCode {
  if (error instanceof HarnessError) return error.code

  const name =
    typeof error === 'object' && error !== null && typeof (error as { name?: unknown }).name === 'string'
      ? (error as { name: string }).name
      : undefined
  const code =
    typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : undefined

  const msg = messageOf(error)
  if (name === 'AbortError' || code === 'ABORT_ERR' || code === 'ERR_ABORTED' || CODEX_ABORT_RE.test(msg)) {
    return 'aborted'
  }
  if (code === 'ENOENT' || CODEX_CONSTRUCTION_RE.test(msg)) {
    return 'construction'
  }
  if (CODEX_MODEL_RE.test(msg)) {
    return 'model-not-found'
  }
  if (CODEX_AUTH_RE.test(msg)) {
    return 'auth'
  }
  if (CODEX_PERMISSION_RE.test(msg)) {
    return 'permission-denied'
  }
  if (CODEX_TRANSIENT_RE.test(msg)) {
    return 'connection'
  }

  const statusCode = hint.statusCode ?? extractStatusCode(msg)
  return classifyError(error, {
    ...hint,
    ...(statusCode !== undefined ? { statusCode } : {}),
  })
}

export function toCodexHarnessError(error: unknown, hint: ErrorHint = {}): HarnessError {
  if (error instanceof HarnessError) return error
  const msg = messageOf(error)
  const code = classifyCodexError(error, hint)
  if (code === 'construction' && /\bENOENT\b/i.test(msg) && !msg.includes('CODEX_CLI_PATH')) {
    return new HarnessError(
      'construction',
      `启动 Codex CLI 失败（ENOENT）：请先打开 Codex 桌面端后重试，或设置 CODEX_CLI_PATH。原始错误：${msg}`,
      error,
    )
  }
  return new HarnessError(code, msg || 'Codex execution failed', error)
}

export function codexEventToHarnessError(message: string): HarnessError {
  const clean = message.trim() || 'Codex turn failed'
  const code = classifyCodexError(new Error(clean))
  return new HarnessError(code, clean)
}
