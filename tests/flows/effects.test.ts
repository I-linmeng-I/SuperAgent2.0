/**
 * ORC-EFF-01..03：`effectKey` 规约与 `flow_effects` 幂等登记
 * （docs/orchestration.md §11.2 / §11.4）。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { computeEffectKey } from '../../src/flows/effect-key.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'

const tempRoots: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa2-eff-'))
  tempRoots.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true })
})

describe('ORC-EFF-01 effectKey 五段规约', () => {
  it('同入参恒等', () => {
    const input = {
      projectId: 'p1',
      taskId: 't1',
      step: 'send-handoff' as const,
      sourceId: '7',
      ordinal: 0,
    }
    expect(computeEffectKey(input)).toBe(computeEffectKey({ ...input }))
  })

  it('ordinal / taskId / step 任一变化 → 不同的键', () => {
    const base = {
      projectId: 'p1',
      taskId: 't1',
      step: 'send-handoff' as const,
      sourceId: '7',
      ordinal: 0,
    }
    const key = computeEffectKey(base)
    expect(computeEffectKey({ ...base, ordinal: 1 })).not.toBe(key)
    expect(computeEffectKey({ ...base, taskId: 't2' })).not.toBe(key)
    expect(computeEffectKey({ ...base, step: 'charter-write' })).not.toBe(key)
  })

  it('项目级副作用允许省略 taskId', () => {
    const key = computeEffectKey({
      projectId: 'p1',
      step: 'session-create',
      sourceId: 'memory:p1',
      ordinal: 1,
    })
    expect(key).toMatch(/^[0-9a-f]{64}$/)
  })

  it('非法 step / ordinal 抛错（不静默产键）', () => {
    expect(() =>
      computeEffectKey({
        projectId: 'p1',
        step: 'not-a-step' as never,
        sourceId: 'x',
        ordinal: 0,
      }),
    ).toThrow(/Invalid effect step/)
    expect(() =>
      computeEffectKey({
        projectId: 'p1',
        step: 'send-handoff',
        sourceId: 'x',
        ordinal: -1,
      }),
    ).toThrow(/non-negative integer/)
  })
})

describe('ORC-EFF-02/03 flow_effects 幂等与崩溃续跑扫描', () => {
  it('EFF-02 同一 effectKey 第二次返回 duplicate，payload 可读回', () => {
    const store = new TaskTranscriptStore(makeTempRoot())
    const entry = {
      effectKey: 'k-1',
      kind: 'send' as const,
      payload: { messageId: 'om_1', step: 'send-handoff' },
    }

    expect(store.recordEffect('p1', 't1', entry)).toBe('applied')
    expect(store.recordEffect('p1', 't1', entry)).toBe('duplicate')
    expect(store.getEffect('p1', 't1', 'k-1')?.payload.messageId).toBe('om_1')

    expect(() =>
      store.recordEffect('p1', 't1', { effectKey: 'k-2', kind: 'bogus' as never, payload: {} }),
    ).toThrow(/Invalid effect kind/)

    store.closeAll()
  })

  it('EFF-03 只有「worker 产出、无 handoff_logs」的任务算未完成', () => {
    const store = new TaskTranscriptStore(makeTempRoot())

    const userTurn = store.appendTurn('p1', 't1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '开始吧',
    })
    expect(userTurn.turnSeq).toBe(1)
    // 只有用户轮 → 不算未完成
    expect(store.listUnfinishedTasks('p1')).toEqual([])

    const workerTurn = store.appendTurn('p1', 't1', {
      sessionId: 's1',
      speakerRole: 'worker',
      workerName: 'writer',
      content: '我完成了',
    })
    expect(store.listUnfinishedTasks('p1')).toEqual([{ taskId: 't1', lastTurnSeq: workerTurn.turnSeq }])

    store.appendHandoffLog('p1', 't1', {
      sessionId: 's1',
      fromAgent: 'writer',
      toAgent: 'checker',
      verdict: 'PASS',
      action: '正常流转',
      reason: '满足 F1',
      sourceTurnSeq: workerTurn.turnSeq,
    })
    expect(store.listUnfinishedTasks('p1')).toEqual([])

    // 不存在的项目返回空数组，且不建库
    expect(store.listUnfinishedTasks('p_missing')).toEqual([])

    store.closeAll()
  })
})
