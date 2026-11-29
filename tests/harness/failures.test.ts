/**
 * F. 失败分类（failures）—— 离线单元测试。
 * 覆盖 docs/test/harness-boundaries.md §一 的 BND-01..07 分类映射。
 */

import { describe, expect, it } from 'vitest'

import {
  FAILURE_KIND_LABELS,
  HarnessAbortedError,
  HarnessConstructionError,
  HarnessFailure,
  HarnessLifecycleError,
  HarnessPermissionDeniedError,
  HarnessProviderError,
  HarnessRuntimeError,
  HarnessTimeoutError,
  toFailure,
} from '../../src/harness/failures.js'
import { HarnessError } from '../../src/harness/types.js'

describe('失败分类（BND-01..07）', () => {
  it('BND-01 超时错误携带 elapsedMs / timeoutMs', () => {
    const error = new HarnessTimeoutError(
      'sendAndWait timed out',
      { elapsedMs: 30000, timeoutMs: 30000 },
      { taskId: 'T-1', projectId: 'p' },
    )
    expect(error.kind).toBe('timeout')
    expect(error.code).toBe('timeout')
    expect(error.elapsedMs).toBe(30000)
    expect(error.timeoutMs).toBe(30000)
    expect(error.meta.taskId).toBe('T-1')
    expect(error.name).toBe('HarnessTimeoutError')
  })

  it('BND-02 中止错误携带 abortReason', () => {
    const error = new HarnessAbortedError('aborted by user', {
      abortReason: 'user',
      elapsedMs: 1200,
    })
    expect(error.kind).toBe('aborted')
    expect(error.code).toBe('aborted')
    expect(error.abortReason).toBe('user')
    expect(error.elapsedMs).toBe(1200)
  })

  it('BND-03 运行时错误携带 errorType / errorCode / statusCode / url', () => {
    const error = new HarnessRuntimeError('provider returned 500', {
      errorType: 'provider_error',
      errorCode: 'internal',
      statusCode: 500,
      url: 'https://api.example.com/v1',
    })
    expect(error.kind).toBe('runtime')
    expect(error.errorType).toBe('provider_error')
    expect(error.errorCode).toBe('internal')
    expect(error.statusCode).toBe(500)
    expect(error.url).toBe('https://api.example.com/v1')
  })

  it('BND-04 provider 错误保留原始 code', () => {
    const error = new HarnessProviderError('auth', 'bad api key', {
      providerName: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      errorCode: 'invalid_api_key',
    })
    expect(error.kind).toBe('provider')
    expect(error.code).toBe('auth')
    expect(error.providerName).toBe('deepseek')
    expect(error.baseUrl).toBe('https://api.deepseek.com/v1')
    expect(error.errorCode).toBe('invalid_api_key')
  })

  it('BND-04b 自身 unknown + hint 上游线索 → provider 类可达（缺陷 B 回归）', () => {
    // sendAndWait 抛的是汇总错误，自身没有 statusCode；线索来自并行的 session.error 事件
    const summary = new Error('retried 5 times in 23.00 seconds.')
    expect(toFailure(summary).kind).toBe('runtime')

    expect(toFailure(summary, {}, { statusCode: 401 }).kind).toBe('provider')
    expect(toFailure(summary, {}, { errorType: 'authentication' }).kind).toBe('provider')
    expect(toFailure(summary, {}, { statusCode: 404 }).kind).toBe('provider')
    expect(toFailure(summary, {}, { statusCode: 429 }).kind).toBe('provider')
    // 5xx 只说明上游暂时不可用，不改变归属
    expect(toFailure(summary, {}, { statusCode: 503 }).kind).toBe('runtime')

    const provider = toFailure(summary, {}, { statusCode: 401, errorCode: 'invalid_api_key' })
    expect(provider).toBeInstanceOf(HarnessProviderError)
    expect(provider.code).toBe('auth')
  })

  it('BND-05 权限拒绝错误携带 toolName / decisionKind', () => {
    const error = new HarnessPermissionDeniedError('tool rejected', {
      toolName: 'shell',
      decisionKind: 'reject',
      feedback: '不允许执行 shell',
    })
    expect(error.kind).toBe('permission-denied')
    expect(error.toolName).toBe('shell')
    expect(error.decisionKind).toBe('reject')
    expect(error.feedback).toBe('不允许执行 shell')
  })

  it('BND-06 构造期错误携带 stage', () => {
    const error = new HarnessConstructionError('createSession', 'session construction failed')
    expect(error.kind).toBe('construction')
    expect(error.stage).toBe('createSession')
    expect(error.code).toBe('construction')
  })

  it('BND-07 生命周期错误携带 cleanupErrors', () => {
    const cleanup: Error[] = [new Error('dispose failed')]
    const error = new HarnessLifecycleError('stop failed', cleanup)
    expect(error.kind).toBe('lifecycle')
    expect(error.code).toBe('lifecycle')
    expect(error.cleanupErrors).toHaveLength(1)
    expect(error.cleanupErrors[0]?.message).toBe('dispose failed')
  })

  it('code 与 kind 一一对齐（消除双轴冲突）', () => {
    const pairs: Array<[HarnessFailure, string]> = [
      [new HarnessTimeoutError('t', { elapsedMs: 1, timeoutMs: 1 }), 'timeout'],
      [new HarnessAbortedError('a'), 'aborted'],
      [new HarnessRuntimeError('r'), 'runtime'],
      [new HarnessPermissionDeniedError('d'), 'permission-denied'],
      [new HarnessConstructionError('createSession', 'c'), 'construction'],
      [new HarnessLifecycleError('l'), 'lifecycle'],
    ]
    for (const [error, expected] of pairs) {
      // 按 code 分流与按 kind 分流必须得到同一结论
      expect(error.code).toBe(expected)
    }
  })

  it('所有领域错误都是 HarnessError 的子类（既有 catch 不破）', () => {
    const errors = [
      new HarnessTimeoutError('t', { elapsedMs: 1, timeoutMs: 1 }),
      new HarnessAbortedError('a'),
      new HarnessRuntimeError('r'),
      new HarnessProviderError('auth', 'p'),
      new HarnessPermissionDeniedError('d'),
      new HarnessConstructionError('createSession', 'c'),
      new HarnessLifecycleError('l'),
    ]
    for (const error of errors) {
      expect(error).toBeInstanceOf(HarnessError)
      expect(error).toBeInstanceOf(HarnessFailure)
      expect(error).toBeInstanceOf(Error)
    }
  })
})

describe('toFailure 分类器', () => {
  it('已是 HarnessFailure 时原样返回（不重新包装）', () => {
    const original = new HarnessTimeoutError('t', { elapsedMs: 1, timeoutMs: 1 })
    expect(toFailure(original)).toBe(original)
  })

  it('hint.stage = construction → HarnessConstructionError', () => {
    const error = toFailure(new Error('boom'), { taskId: 'T-1' }, { stage: 'construction' })
    expect(error).toBeInstanceOf(HarnessConstructionError)
    expect((error as HarnessConstructionError).stage).toBe('construction')
    expect(error.meta.taskId).toBe('T-1')
  })

  it('hint.stage = construction 且给 stageName → 用 stageName', () => {
    const error = toFailure(
      new Error('boom'),
      {},
      { stage: 'construction', stageName: 'resumeSession' },
    )
    expect((error as HarnessConstructionError).stage).toBe('resumeSession')
  })

  it('hint.stage = lifecycle → HarnessLifecycleError 且带上 cleanupErrors', () => {
    const cleanup: Error[] = [new Error('x')]
    const error = toFailure(
      new Error('stop failed'),
      {},
      { stage: 'lifecycle', cleanupErrors: cleanup },
    )
    expect(error).toBeInstanceOf(HarnessLifecycleError)
    expect((error as HarnessLifecycleError).cleanupErrors).toBe(cleanup)
  })

  it('code = timeout → HarnessTimeoutError', () => {
    const error = toFailure(new HarnessError('timeout', 'timed out'), {}, { elapsedMs: 5, timeoutMs: 5 })
    expect(error).toBeInstanceOf(HarnessTimeoutError)
    expect((error as HarnessTimeoutError).elapsedMs).toBe(5)
  })

  it('code = aborted → HarnessAbortedError', () => {
    const error = toFailure(new HarnessError('aborted', 'aborted'), {}, { errorCode: 'user' })
    expect(error).toBeInstanceOf(HarnessAbortedError)
    expect((error as HarnessAbortedError).abortReason).toBe('user')
  })

  it.each(['auth', 'connection', 'model-not-found'] as const)(
    'code = %s → HarnessProviderError',
    (code) => {
      const error = toFailure(new HarnessError(code, 'provider down'), {}, {
        providerName: 'deepseek',
        baseUrl: 'https://api.deepseek.com/v1',
        errorCode: 'x',
      })
      expect(error).toBeInstanceOf(HarnessProviderError)
      expect((error as HarnessProviderError).code).toBe(code)
      expect((error as HarnessProviderError).providerName).toBe('deepseek')
    },
  )

  it('hint.toolName 存在 → HarnessPermissionDeniedError', () => {
    const error = toFailure(new Error('denied'), {}, { toolName: 'shell', decisionKind: 'reject' })
    expect(error).toBeInstanceOf(HarnessPermissionDeniedError)
    expect((error as HarnessPermissionDeniedError).toolName).toBe('shell')
  })

  it('其余 → HarnessRuntimeError，并保留 errorType / statusCode', () => {
    const error = toFailure(new Error('boom'), {}, { errorType: 'internal', statusCode: 502 })
    expect(error).toBeInstanceOf(HarnessRuntimeError)
    expect((error as HarnessRuntimeError).errorType).toBe('internal')
    expect((error as HarnessRuntimeError).statusCode).toBe(502)
  })

  it('classification 顺序：construction 优先于 timeout code', () => {
    const error = toFailure(new HarnessError('timeout', 't'), {}, { stage: 'construction' })
    expect(error).toBeInstanceOf(HarnessConstructionError)
    expect(error).not.toBeInstanceOf(HarnessTimeoutError)
  })

  it('classification 顺序：provider code 优先于 toolName', () => {
    const error = toFailure(new HarnessError('auth', 'x'), {}, { toolName: 'shell' })
    expect(error).toBeInstanceOf(HarnessProviderError)
    expect(error).not.toBeInstanceOf(HarnessPermissionDeniedError)
  })

  it.each([
    [new Error('plain error'), 'plain error'],
    ['string error', 'string error'],
    [null, 'null'],
    [undefined, 'undefined'],
    [{ code: 1 }, '{"code":1}'],
  ])('messageOf 兜底：%s', (input, expected) => {
    const error = toFailure(input)
    expect(error.message).toBe(expected)
  })

  it('保留原始 cause', () => {
    const original = new Error('root cause')
    const error = toFailure(original)
    expect(error.cause).toBe(original)
  })
})

describe('FAILURE_KIND_LABELS', () => {
  it('7 个类别全部有中文名', () => {
    expect(Object.keys(FAILURE_KIND_LABELS)).toHaveLength(7)
    for (const label of Object.values(FAILURE_KIND_LABELS)) {
      expect(label.length).toBeGreaterThan(0)
    }
  })
})
