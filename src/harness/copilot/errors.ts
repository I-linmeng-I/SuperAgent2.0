/**
 * SDK 错误 → 执行层错误映射。
 * 设计见 docs/framework.md §4.5。
 *
 * 边界：只做分类与包装，不做重试、不做日志输出。
 * 分类字段来源 = 错误对象自身的字段（code / statusCode / name / errorType / message）
 * ∪ 调用方显式传入的 `ErrorHint`。hint 只补错误对象上缺失的字段，不覆盖已有值；
 * 函数对同一组入参恒返回同一结果，仍是纯函数。
 */

import { HarnessError, type HarnessErrorCode } from '../types.js'

/** 认证类错误码。 */
const AUTH_CODES = new Set(['authentication', 'unauthorized', 'invalid_api_key', 'invalidapikey'])

/** 超时类错误码。 */
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ERR_TIMEOUT'])

/** 中止类错误码。 */
const ABORT_CODES = new Set(['ABORT_ERR', 'ERR_ABORTED'])

/** 连接类错误码。 */
const CONNECTION_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
])

/**
 * 中止类错误文案。
 *
 * SDK 主动中止时不抛带 `code` 的错误，只有一句固定文案
 * `The requested run was aborted before completion.`（BND-LIVE-01 实测）。
 * 缺这一条会让中止落到 `unknown`，`toFailure` 第 ⑤ 步永远不可达。
 */
const ABORT_MESSAGES = ['aborted before completion', 'was aborted', 'operation aborted']

/**
 * 上游「模型不可用」文案。
 *
 * 部分 OpenAI 兼容服务把模型缺失包成 `400` 而非 `404`，只能靠文案识别（BND-LIVE-04 实测）。
 */
const MODEL_UNAVAILABLE_MESSAGES = ['暂不可用', 'model_not_available', 'model not available']

/**
 * 思考模式多轮工具调用时，偶发缺少 `reasoning_content` 回传导致的 400 报错。
 */
const REASONING_CONTENT_RE = /reasoning_content[\s\S]*must be passed back/i

/** 瞬态网络 / 网关 / 限流报错文案。 */
const TRANSIENT_NETWORK_RE =
  /fetch failed|econnreset|econnrefused|etimedout|socket hang up|network error|bad gateway|service unavailable|gateway timeout|\b(?:429|502|503|504)\b/i

/** 是否属于 `reasoning_content` 缺失 400 报错。 */
export function isReasoningContentError(error: unknown): boolean {
  return REASONING_CONTENT_RE.test(messageOf(error))
}

/**
 * 是否属于适合自动短重试的瞬态报错（`reasoning_content` 400、网络抖动、限流、5xx）。
 * 绝不重试中止、鉴权、模型不存在、参数错误或权限拒绝。
 */
export function isTransientRetryableError(error: unknown): boolean {
  if (error instanceof HarnessError) {
    if (
      error.code === 'aborted' ||
      error.code === 'auth' ||
      error.code === 'model-not-found' ||
      error.code === 'invalid-options' ||
      error.code === 'permission-denied' ||
      error.code === 'construction'
    ) {
      return false
    }
    if (error.code === 'connection') return true
  }
  const msg = messageOf(error)
  if (REASONING_CONTENT_RE.test(msg)) return true
  return TRANSIENT_NETWORK_RE.test(msg)
}

/** 上游不可用的状态码：限流与服务端错误。 */
function isUpstreamUnavailable(statusCode: number | undefined): boolean {
  if (statusCode === undefined) return false
  return statusCode === 429 || statusCode >= 500
}

/** 从任意值里安全读一个字符串字段。 */
function readString(source: unknown, key: string): string | undefined {
  if (typeof source !== 'object' || source === null) return undefined
  const value = (source as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : undefined
}

/** 从任意值里安全读一个数字字段。 */
function readNumber(source: unknown, key: string): number | undefined {
  if (typeof source !== 'object' || source === null) return undefined
  const value = (source as Record<string, unknown>)[key]
  return typeof value === 'number' ? value : undefined
}

/** 提取错误消息文本；非 Error 也能给出可读文本。 */
export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (error === null) return 'null'
  if (error === undefined) return 'undefined'
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/**
 * 分类线索。用于补错误对象自身拿不到的字段。
 *
 * `sendAndWait` 抛出的是 SDK 的汇总错误（message 形如 `retried 5 times ...`），
 * 真正的状态码与错误类别只出现在并行的 `session.error` 事件里（见 normalizeEvent）。
 */
export interface ErrorHint {
  /** 上游错误类别（如 `authentication`、`rate_limit`、`query`）。 */
  errorType?: string
  /** 上游细粒度错误码。 */
  errorCode?: string
  /** 上游 HTTP 状态码。 */
  statusCode?: number
}

/** 判定错误分类码。纯函数，可离线测试。 */
export function classifyError(error: unknown, hint: ErrorHint = {}): HarnessErrorCode {
  const code = readString(error, 'code') ?? hint.errorCode
  const name = readString(error, 'name')
  const statusCode = readNumber(error, 'statusCode') ?? hint.statusCode
  const errorType = (readString(error, 'errorType') ?? hint.errorType)?.toLowerCase()
  const message = messageOf(error).toLowerCase()

  if (name === 'AbortError') return 'aborted'
  if (code !== undefined && ABORT_CODES.has(code)) return 'aborted'
  if (ABORT_MESSAGES.some((pattern) => message.includes(pattern))) return 'aborted'
  if (errorType === 'authentication' || errorType === 'authorization') return 'auth'
  if (code !== undefined && AUTH_CODES.has(code)) return 'auth'
  if (statusCode === 401 || statusCode === 403) return 'auth'
  if (code !== undefined && TIMEOUT_CODES.has(code)) return 'timeout'
  if (message.includes('timed out') || message.includes('timeout')) return 'timeout'
  if (code !== undefined && CONNECTION_CODES.has(code)) return 'connection'
  if (errorType === 'rate_limit' || errorType === 'quota') return 'connection'
  if (isUpstreamUnavailable(statusCode)) return 'connection'
  if (statusCode === 404) return 'model-not-found'
  if (MODEL_UNAVAILABLE_MESSAGES.some((pattern) => message.includes(pattern))) return 'model-not-found'
  if (message.includes('model') && message.includes('not found')) return 'model-not-found'
  if (message.includes('unauthorized') || message.includes('invalid api key')) return 'auth'
  return 'unknown'
}

/** 把任意抛出物转成 `HarnessError`。已是 `HarnessError` 则原样返回。 */
export function toHarnessError(error: unknown, hint: ErrorHint = {}): HarnessError {
  if (error instanceof HarnessError) return error
  const code = classifyError(error, hint)
  const message = messageOf(error)
  return new HarnessError(code, message, error)
}
