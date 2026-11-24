/**
 * B. ERR —— 错误映射（7 条，离线）。
 *
 * 对应 docs/test/harness-copilot.md 的 ERR-01..ERR-07。
 * 判定顺序见 src/harness/copilot/errors.ts 的 classifyError。
 */

import { describe, expect, it } from 'vitest'

import { classifyError, messageOf, toHarnessError } from '../../src/harness/copilot/errors.js'
import { HarnessError } from '../../src/harness/types.js'

describe('ERR 错误分类', () => {
  it('ERR-01 认证失败 → auth', () => {
    expect(classifyError({ statusCode: 401 })).toBe('auth')
    expect(classifyError({ statusCode: 403 })).toBe('auth')
    expect(classifyError({ code: 'authentication' })).toBe('auth')
    expect(classifyError(Object.assign(new Error('unauthorized'), { code: 'invalid_api_key' }))).toBe(
      'auth',
    )
    // message 兜底分支
    expect(classifyError(new Error('Unauthorized'))).toBe('auth')
    expect(classifyError(new Error('Invalid API key provided'))).toBe('auth')
  })

  it('ERR-02 超时 → timeout', () => {
    expect(classifyError({ code: 'ETIMEDOUT' })).toBe('timeout')
    expect(classifyError({ code: 'ESOCKETTIMEDOUT' })).toBe('timeout')
    expect(classifyError(new Error('request timed out'))).toBe('timeout')
    expect(classifyError(new Error('operation timeout'))).toBe('timeout')
  })

  it('ERR-03 主动中止 → aborted', () => {
    const abortError = new Error('aborted by user')
    abortError.name = 'AbortError'
    expect(classifyError(abortError)).toBe('aborted')
    expect(classifyError({ code: 'ABORT_ERR' })).toBe('aborted')
    expect(classifyError({ code: 'ERR_ABORTED' })).toBe('aborted')
    // 缺陷 A：SDK 中止只给这句固定文案，不带 code / name（BND-LIVE-01 实测）
    expect(classifyError(new Error('The requested run was aborted before completion.'))).toBe(
      'aborted',
    )
  })

  it('ERR-04 连接失败 → connection', () => {
    expect(classifyError({ code: 'ECONNREFUSED' })).toBe('connection')
    expect(classifyError({ code: 'ENOTFOUND' })).toBe('connection')
    expect(classifyError({ code: 'ECONNRESET' })).toBe('connection')
    expect(classifyError({ code: 'EAI_AGAIN' })).toBe('connection')
    // 上游不可用：5xx 与 429
    expect(classifyError({ statusCode: 500 })).toBe('connection')
    expect(classifyError({ statusCode: 503 })).toBe('connection')
    expect(classifyError({ statusCode: 429 })).toBe('connection')
  })

  it('ERR-05 模型不存在 → model-not-found', () => {
    expect(classifyError({ statusCode: 404 })).toBe('model-not-found')
    expect(classifyError(new Error('model gpt-9 not found'))).toBe('model-not-found')
  })

  it('ERR-05b 上游把模型不可用包成 400 → 靠文案识别为 model-not-found', () => {
    // BND-LIVE-04 实测：statusCode 是 400，只能从文案判断
    expect(classifyError(new Error("模型 'no-such-model' 暂不可用"))).toBe('model-not-found')
    expect(classifyError(new Error('model_not_available'))).toBe('model-not-found')
    expect(classifyError(new Error('the model not available on this endpoint'))).toBe(
      'model-not-found',
    )
  })

  it('ERR-05c hint 补齐错误对象缺失的上游字段', () => {
    // sendAndWait 抛的是汇总错误，状态码只出现在 session.error 事件里（缺陷 B）
    const summary = new Error('retried 5 times in 23.00 seconds.')
    expect(classifyError(summary)).toBe('unknown')
    expect(classifyError(summary, { statusCode: 401 })).toBe('auth')
    expect(classifyError(summary, { errorType: 'authentication' })).toBe('auth')
    expect(classifyError(summary, { statusCode: 500 })).toBe('connection')
    expect(classifyError(summary, { statusCode: 404 })).toBe('model-not-found')
  })

  it('ERR-06 未知错误 → unknown，原始 message 保留', () => {
    expect(classifyError(new Error('something odd happened'))).toBe('unknown')

    const wrapped = toHarnessError(new Error('something odd happened'))
    expect(wrapped).toBeInstanceOf(HarnessError)
    expect(wrapped.code).toBe('unknown')
    expect(wrapped.message).toBe('something odd happened')
    expect(wrapped.name).toBe('HarnessError')
  })

  it('ERR-07 抛非 Error（字符串 / null）→ 包装成 HarnessError，code=unknown，cause 保留原值', () => {
    const fromString = toHarnessError('boom')
    expect(fromString).toBeInstanceOf(HarnessError)
    expect(fromString.code).toBe('unknown')
    expect(fromString.message).toBe('boom')
    expect(fromString.cause).toBe('boom')

    const fromNull = toHarnessError(null)
    expect(fromNull).toBeInstanceOf(HarnessError)
    expect(fromNull.code).toBe('unknown')
    expect(fromNull.message).toBe('null')
    expect(fromNull.cause).toBe(null)

    const fromUndefined = toHarnessError(undefined)
    expect(fromUndefined).toBeInstanceOf(HarnessError)
    expect(fromUndefined.message).toBe('undefined')
    expect(fromUndefined.cause).toBe(undefined)
  })
})

describe('ERR 辅助导出', () => {
  it('toHarnessError 对已是 HarnessError 的输入原样返回', () => {
    const original = new HarnessError('timeout', 'already wrapped')
    expect(toHarnessError(original)).toBe(original)
  })

  it('messageOf 对各类输入给出可读文本', () => {
    expect(messageOf(new Error('plain'))).toBe('plain')
    expect(messageOf('raw string')).toBe('raw string')
    expect(messageOf(null)).toBe('null')
    expect(messageOf(undefined)).toBe('undefined')
    expect(messageOf({ a: 1 })).toBe('{"a":1}')
  })
})
