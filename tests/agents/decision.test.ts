/**
 * 决策校验与长度截断（docs/orchestration.md §5.2 / §6 第 6 步）。
 */

import { describe, expect, it } from 'vitest'

import {
  REASON_MAX_CHARS,
  validateTaskDecision,
  type TaskDecision,
} from '../../src/agents/decision.js'

function decision(over: Partial<TaskDecision> = {}): TaskDecision {
  return {
    verdict: 'PASS',
    action: '正常流转',
    to_agent: 'checker',
    cited_fact_ids: [],
    reason: 'ok',
    ...over,
  }
}

const ctx = {
  allowedAgents: ['writer', 'checker'],
  allowedFactIds: ['F1', 'F2', 'NG1'],
}

describe('validateTaskDecision', () => {
  it('REJECT 无引用 → 拒绝', () => {
    const result = validateTaskDecision({
      decision: decision({ verdict: 'REJECT', to_agent: 'writer' }),
      ...ctx,
    })
    expect(result.ok).toBe(false)
  })

  it('REJECT 引用不存在的条款 → 拒绝', () => {
    const result = validateTaskDecision({
      decision: decision({ verdict: 'REJECT', to_agent: 'writer', cited_fact_ids: ['F9'] }),
      ...ctx,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain('F9')
  })

  it('REJECT 引用真实条款 → 通过', () => {
    const result = validateTaskDecision({
      decision: decision({ verdict: 'REJECT', to_agent: 'writer', cited_fact_ids: ['F1', 'NG1'] }),
      ...ctx,
    })
    expect(result.ok).toBe(true)
  })

  it('to_agent 不在 workflow → 拒绝', () => {
    const result = validateTaskDecision({
      decision: decision({ to_agent: 'ghost' }),
      ...ctx,
    })
    expect(result.ok).toBe(false)
  })

  it('UNCERTAIN 的 to_agent 一律钉成 null（不拒绝，防模型抽风白跑一轮）', () => {
    const normalized = validateTaskDecision({
      decision: decision({ verdict: 'UNCERTAIN', action: '人工介入', to_agent: 'writer' }),
      ...ctx,
    })
    expect(normalized.ok).toBe(true)
    expect(normalized.ok && normalized.decision.to_agent).toBeNull()
    // action 原样保留：它是模型抽风的证据，verdict 才是权威判据。
    expect(normalized.ok && normalized.decision.action).toBe('人工介入')

    const ok = validateTaskDecision({
      decision: decision({ verdict: 'UNCERTAIN', to_agent: null, reason: '需确认' }),
      ...ctx,
    })
    expect(ok.ok).toBe(true)
  })

  it('RESTART 必须带 deviation_pattern', () => {
    const bad = validateTaskDecision({
      decision: decision({ verdict: 'RESTART', to_agent: 'writer' }),
      ...ctx,
    })
    expect(bad.ok).toBe(false)
  })

  it('reason 超过 80 字被截断', () => {
    const result = validateTaskDecision({
      decision: decision({ reason: '原'.repeat(200) }),
      ...ctx,
    })
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect([...result.decision.reason].length).toBe(REASON_MAX_CHARS + 1)
      expect(result.decision.reason.endsWith('…')).toBe(true)
    }
  })

  it('审计决策混入 action="更新章程" → 拒绝（防章程模式串台）', () => {
    const result = validateTaskDecision({
      decision: decision({ verdict: 'PASS', action: '更新章程', to_agent: null }),
      ...ctx,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toContain('更新章程')
  })
})
