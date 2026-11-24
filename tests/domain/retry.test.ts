/**
 * 重试载荷与幂等门 —— 离线单元测试。
 * 覆盖 docs/test/harness-boundaries.md §三 的「幂等规则」四条。
 */

import { describe, expect, it } from 'vitest'

import {
  RETRY_MESSAGES,
  RetryGate,
  attemptNoOf,
  parseRetryPayload,
  type RetryPayload,
} from '../../src/domain/retry.js'

const valid: RetryPayload = {
  action: 'retry',
  taskId: 'T-2026-0001',
  projectId: 'html-tools',
  retryKey: 'T-2026-0001:2:1732000000',
}

describe('parseRetryPayload', () => {
  it('四字段齐全 → ok:true', () => {
    const result = parseRetryPayload(valid)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.payload).toEqual(valid)
    }
  })

  it('abandon 动作同样接受', () => {
    const result = parseRetryPayload({ ...valid, action: 'abandon' })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.payload.action).toBe('abandon')
  })

  it('非对象 → ok:false', () => {
    for (const bad of [null, undefined, 'x', 42, true]) {
      const result = parseRetryPayload(bad)
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.reason).toContain('不是对象')
    }
  })

  it('数组 → ok:false（数组不是记录）', () => {
    const result = parseRetryPayload([])
    expect(result.ok).toBe(false)
  })

  it('缺 action → ok:false', () => {
    const { action: _drop, ...rest } = valid
    const result = parseRetryPayload(rest)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain('action')
  })

  it('未知 action → ok:false', () => {
    const result = parseRetryPayload({ ...valid, action: 'reopen' })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain('未知 action')
  })

  it('缺 taskId → ok:false', () => {
    const { taskId: _drop, ...rest } = valid
    const result = parseRetryPayload(rest)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain('taskId')
  })

  it('缺 projectId → ok:false', () => {
    const { projectId: _drop, ...rest } = valid
    const result = parseRetryPayload(rest)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain('projectId')
  })

  it('缺 retryKey → ok:false', () => {
    const { retryKey: _drop, ...rest } = valid
    const result = parseRetryPayload(rest)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain('retryKey')
  })

  it('纯空白字段视同缺失', () => {
    const result = parseRetryPayload({ ...valid, taskId: '   ' })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain('taskId')
  })

  it('字段类型不是字符串 → ok:false', () => {
    const result = parseRetryPayload({ ...valid, taskId: 123 })
    expect(result.ok).toBe(false)
  })

  it('解析后各字段已 trim', () => {
    const result = parseRetryPayload({
      action: ' retry ',
      taskId: ' T-1 ',
      projectId: ' p ',
      retryKey: ' T-1:1:1 ',
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.payload).toEqual({
        action: 'retry',
        taskId: 'T-1',
        projectId: 'p',
        retryKey: 'T-1:1:1',
      })
    }
  })
})

describe('attemptNoOf', () => {
  it('标准格式取到尝试序号', () => {
    expect(attemptNoOf('T-2026-0001:2:1732000000')).toBe(2)
  })

  it('taskId 自身含冒号时从右往左取', () => {
    expect(attemptNoOf('proj:sub:T-1:3:1732000000')).toBe(3)
  })

  it('段数不足 → undefined', () => {
    expect(attemptNoOf('T-1:2')).toBeUndefined()
    expect(attemptNoOf('T-1')).toBeUndefined()
    expect(attemptNoOf('')).toBeUndefined()
  })

  it('尝试序号非整数 → undefined', () => {
    expect(attemptNoOf('T-1:abc:1')).toBeUndefined()
    expect(attemptNoOf('T-1:1.5:1')).toBeUndefined()
  })

  it('尝试序号小于 1 → undefined', () => {
    expect(attemptNoOf('T-1:0:1')).toBeUndefined()
    expect(attemptNoOf('T-1:-1:1')).toBeUndefined()
  })
})

describe('RetryGate', () => {
  it('首次请求 accepted', () => {
    const gate = new RetryGate()
    expect(gate.decide(valid, 2)).toEqual({ kind: 'accepted' })
  })

  it('同一 retryKey 第二次 → duplicate', () => {
    const gate = new RetryGate()
    expect(gate.decide(valid, 2).kind).toBe('accepted')
    gate.markHandled(valid)
    const second = gate.decide(valid, 2)
    expect(second.kind).toBe('duplicate')
    if (second.kind === 'duplicate') {
      expect(second.retryKey).toBe(valid.retryKey)
    }
  })

  it('尝试序号与当前不匹配 → stale', () => {
    const gate = new RetryGate()
    const decision = gate.decide(valid, 3)
    expect(decision.kind).toBe('stale')
    if (decision.kind === 'stale') {
      expect(decision.expected).toBe(3)
      expect(decision.got).toBe(2)
    }
  })

  it('retryKey 无法解析尝试序号 → stale 且 got 为 undefined', () => {
    const gate = new RetryGate()
    const decision = gate.decide({ ...valid, retryKey: 'bad' }, 2)
    expect(decision.kind).toBe('stale')
    if (decision.kind === 'stale') expect(decision.got).toBeUndefined()
  })

  it('duplicate 优先于 stale 判定', () => {
    const gate = new RetryGate()
    gate.markHandled(valid)
    // 即使当前 attemptNo 已经推进，已处理过的键仍判 duplicate（不误判为旧卡片）
    expect(gate.decide(valid, 9).kind).toBe('duplicate')
  })

  it('不同任务互不干扰', () => {
    const gate = new RetryGate()
    gate.markHandled(valid)
    const other: RetryPayload = {
      action: 'retry',
      taskId: 'T-2026-0002',
      projectId: 'html-tools',
      retryKey: 'T-2026-0002:2:1732000000',
    }
    // decide 只判定不记录：另一个任务的键未被处理过 → accepted
    expect(gate.decide(other, 2).kind).toBe('accepted')
    expect(gate.size).toBe(1)
    gate.markHandled(other)
    expect(gate.size).toBe(2)
    // 两个任务各自的键都已记录，重复点击都判 duplicate
    expect(gate.decide(valid, 2).kind).toBe('duplicate')
    expect(gate.decide(other, 2).kind).toBe('duplicate')
  })

  it('同一任务不同尝试序号 → 各自 accepted', () => {
    const gate = new RetryGate()
    const first: RetryPayload = { ...valid, retryKey: 'T-2026-0001:2:1732000000' }
    const second: RetryPayload = { ...valid, retryKey: 'T-2026-0001:3:1732000100' }
    expect(gate.decide(first, 2).kind).toBe('accepted')
    gate.markHandled(first)
    expect(gate.decide(second, 3).kind).toBe('accepted')
  })

  it('forget 后同一键重新 accepted', () => {
    const gate = new RetryGate()
    gate.markHandled(valid)
    expect(gate.decide(valid, 2).kind).toBe('duplicate')
    gate.forget(valid.taskId)
    expect(gate.size).toBe(0)
    expect(gate.decide(valid, 2).kind).toBe('accepted')
  })

  it('未 markHandled 时不产生幂等记录', () => {
    const gate = new RetryGate()
    expect(gate.decide(valid, 2).kind).toBe('accepted')
    expect(gate.decide(valid, 2).kind).toBe('accepted')
    expect(gate.size).toBe(0)
  })
})

describe('RETRY_MESSAGES', () => {
  it('三种判定都有非空文案', () => {
    expect(Object.keys(RETRY_MESSAGES).sort()).toEqual([
      'accepted',
      'duplicate',
      'stale',
    ])
    for (const text of Object.values(RETRY_MESSAGES)) {
      expect(text.length).toBeGreaterThan(0)
    }
  })
})
