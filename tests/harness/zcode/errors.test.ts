import { describe, expect, it } from 'vitest'

import {
  ZCodeRpcError,
  toZCodeHarnessError,
  zcodePayloadToHarnessError,
} from '../../../src/harness/zcode/errors.js'

describe('zcode/errors 错误分类', () => {
  it('turn.failed 各类错误映射到现有 HarnessErrorCode', () => {
    expect(zcodePayloadToHarnessError({ type: 'cancelled', message: 'user stopped' }).code).toBe(
      'aborted',
    )
    expect(
      zcodePayloadToHarnessError({ type: 'authentication', message: 'invalid api key' }).code,
    ).toBe('auth')
    expect(
      zcodePayloadToHarnessError({ message: 'HTTP 404 model not found' }).code,
    ).toBe('model-not-found')
    expect(
      zcodePayloadToHarnessError({ message: 'Permission denied for Bash' }).code,
    ).toBe('permission-denied')
    expect(
      zcodePayloadToHarnessError({ message: 'upstream 503 bad gateway', retryable: true }).code,
    ).toBe('connection')
    expect(
      zcodePayloadToHarnessError({ message: 'request timed out' }).code,
    ).toBe('timeout')
  })

  it('ZCodeRpcError 参数错误与 reasoning level 错误映射为 invalid-options', () => {
    const invalid = toZCodeHarnessError(
      new ZCodeRpcError({ code: -32602, message: 'Invalid params' }, 'session/create'),
    )
    expect(invalid.code).toBe('invalid-options')

    const reasoning = toZCodeHarnessError(
      new ZCodeRpcError(
        { code: -32603, message: 'Reasoning level is required for p/m' },
        'session/create',
      ),
    )
    expect(reasoning.code).toBe('invalid-options')
  })
})
