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

  it('服务端不识别运行时偏好字段时提示更新 ZCode', () => {
    const detail = [
      {
        code: 'unrecognized_keys',
        keys: ['totalTokensReminderEnabled', 'agentAlwaysBackgroundEnabled'],
        path: [],
        message:
          'Unrecognized keys: "totalTokensReminderEnabled", "agentAlwaysBackgroundEnabled"',
      },
    ]
    const inMessage = toZCodeHarnessError(
      new ZCodeRpcError({ code: -32603, message: JSON.stringify(detail) }, 'session/create'),
    )
    expect(inMessage.code).toBe('invalid-options')
    expect(inMessage.message).toContain('更新 ZCode')
    expect(inMessage.message).toContain('totalTokensReminderEnabled')
    expect(inMessage.message).not.toContain('-32603')

    const inData = toZCodeHarnessError(
      new ZCodeRpcError(
        { code: -32603, message: 'Internal error', data: detail },
        'session/create',
      ),
    )
    expect(inData.message).toContain('agentAlwaysBackgroundEnabled')

    const unrelated = toZCodeHarnessError(
      new ZCodeRpcError(
        {
          code: -32603,
          message: JSON.stringify([{ code: 'unrecognized_keys', keys: ['fooBar'] }]),
        },
        'session/create',
      ),
    )
    expect(unrelated.code).toBe('runtime')
  })

  it('Provider Registry 缺 Provider / Model 时翻译成可操作的中文提示', () => {
    const noProvider = toZCodeHarnessError(
      new ZCodeRpcError(
        { code: -32603, message: 'Provider Registry 中不存在 Provider: account:bigmodel-start-plan' },
        'session/create',
      ),
    )
    expect(noProvider.code).toBe('invalid-options')
    expect(noProvider.message).toContain('ZCode 里确认已登录')
    expect(noProvider.message).toContain('account:bigmodel-start-plan')

    const noModel = toZCodeHarnessError(
      new ZCodeRpcError(
        {
          code: -32603,
          message: 'Provider Registry 中不存在 Model: account:bigmodel-start-plan/GLM-5.3-Flash',
        },
        'session/create',
      ),
    )
    expect(noModel.code).toBe('model-not-found')
    expect(noModel.message).toContain('订阅计划')
    expect(noModel.message).toContain('GLM-5.3-Flash')
  })
})
