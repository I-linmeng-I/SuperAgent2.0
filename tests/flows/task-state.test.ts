/**
 * ORC-STATE-01..05：任务阶段状态机（docs/framework.md §4.2）。
 *
 * 只验断言层：词表与 `memory/apply.ts` 一致、非法转移被拒但不抛错、原阶段保持不变。
 */

import { describe, expect, it } from 'vitest'

import {
  canTransition,
  checkPhaseTransition,
  isPhase,
  PHASES,
  type Phase,
} from '../../src/flows/task-state.js'

describe('ORC-STATE-01 词表', () => {
  it('与 active-tasks schema 完全一致（多一个少一个都会让 apply 整批拒绝）', () => {
    expect([...PHASES]).toEqual(['active', 'reviewing', 'waiting_user', 'blocked'])
  })

  it('isPhase 只认这四个值', () => {
    for (const phase of PHASES) expect(isPhase(phase)).toBe(true)
    expect(isPhase('merged')).toBe(false)
    expect(isPhase('rework')).toBe(false)
    expect(isPhase(undefined)).toBe(false)
    expect(isPhase(1)).toBe(false)
  })
})

describe('ORC-STATE-02 转移表', () => {
  it('同态幂等', () => {
    for (const phase of PHASES) expect(canTransition(phase, phase)).toBe(true)
  })

  it('任何态都能回 active', () => {
    for (const phase of PHASES) expect(canTransition(phase, 'active')).toBe(true)
  })

  it('waiting_user 不能直接进 reviewing（必须经 active）', () => {
    const from: Phase = 'waiting_user'
    expect(canTransition(from, 'reviewing')).toBe(false)
    expect(canTransition(from, 'blocked')).toBe(true)
  })
})

describe('ORC-STATE-03 合法转移原样通过', () => {
  it('active → waiting_user', () => {
    expect(checkPhaseTransition('active', 'waiting_user')).toEqual({
      ok: true,
      phase: 'waiting_user',
    })
  })
})

describe('ORC-STATE-04 非法转移被拒但不抛错，阶段保持原值', () => {
  it('waiting_user → reviewing 被拒，phase 仍是 waiting_user', () => {
    const result = checkPhaseTransition('waiting_user', 'reviewing')
    expect(result.ok).toBe(false)
    expect(result.phase).toBe('waiting_user')
    expect(result.reason).toContain('非法阶段转移')
  })

  it('写入 schema 不认的值直接被拦（否则 apply 整批拒绝）', () => {
    const result = checkPhaseTransition('active', 'merged')
    expect(result.ok).toBe(false)
    expect(result.phase).toBe('active')
    expect(result.reason).toContain('非法阶段值')
  })
})

describe('ORC-STATE-05 历史脏数据不阻断', () => {
  it('from 非法（旧数据）按 active 处理，正常放行', () => {
    expect(checkPhaseTransition(undefined, 'waiting_user')).toEqual({
      ok: true,
      phase: 'waiting_user',
    })
    expect(checkPhaseTransition('weird', 'active')).toEqual({ ok: true, phase: 'active' })
  })
})
