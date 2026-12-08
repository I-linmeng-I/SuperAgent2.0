import { describe, expect, it } from 'vitest'

import {
  classifyCodexError,
  codexEventToHarnessError,
  toCodexHarnessError,
} from '../../../src/harness/codex/errors.js'

describe('codex 错误分类', () => {
  it('ChatGPT 账号不支持模型映射为 model-not-found', () => {
    const err = codexEventToHarnessError(
      "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.",
    )
    expect(err.code).toBe('model-not-found')
  })

  it('401 / 缺失凭证映射为 auth', () => {
    expect(classifyCodexError(new Error('HTTP 401 Unauthorized'))).toBe('auth')
    expect(classifyCodexError(new Error('Missing bearer token'))).toBe('auth')
  })

  it('AbortError 映射为 aborted', () => {
    const abortErr = new Error('The operation was aborted')
    abortErr.name = 'AbortError'
    expect(classifyCodexError(abortErr)).toBe('aborted')
  })

  it('Windows 沙箱拒绝与策略拦截映射为 permission-denied', () => {
    expect(classifyCodexError(new Error('Access to the path C:\\x is denied'))).toBe(
      'permission-denied',
    )
    expect(classifyCodexError(new Error('command blocked by policy'))).toBe('permission-denied')
  })

  it('ENOENT 映射为 construction 并附带可操作提示', () => {
    const err = toCodexHarnessError(Object.assign(new Error('spawn codex ENOENT'), { code: 'ENOENT' }))
    expect(err.code).toBe('construction')
    expect(err.message).toContain('CODEX_CLI_PATH')
  })

  it('429 / websocket / 5xx 映射为 connection', () => {
    expect(classifyCodexError(new Error('websocket connect error 503'))).toBe('connection')
    expect(classifyCodexError(new Error('rate limited 429'))).toBe('connection')
  })
})
