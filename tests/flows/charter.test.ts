/**
 * ORC-CHARTER-01/02：章程事实来源校验与 `active-tasks` 分权
 * （docs/orchestration.md §13.S2、docs/memory.md §6.1.1）。
 */

import { describe, expect, it } from 'vitest'

import { buildFlowCharterMerge, validateConfirmedFacts } from '../../src/flows/charter.js'
import { planMemoryBatch } from '../../src/memory/apply.js'
import type { ActiveTaskExtra, MemoryEntry, SourceRef } from '../../src/memory/index.js'
import type { RawTurnRecord } from '../../src/session/transcript.js'

const REF: SourceRef = {
  kind: 'task_turn',
  project_id: 'p1',
  task_id: 't1',
  turn_seq: 1,
  ts: '2026-11-28T00:00:00.000Z',
}

function turn(turnSeq: number, speakerRole: 'user' | 'worker'): RawTurnRecord {
  return {
    turnSeq,
    sessionId: 's1',
    speakerRole,
    workerName: speakerRole === 'worker' ? 'writer' : null,
    content: `t${turnSeq}`,
    attachments: [],
    createdAt: REF.ts,
  }
}

function charterExtra(over: Partial<ActiveTaskExtra> = {}): ActiveTaskExtra {
  return {
    task_id: 't1',
    topic_id: 'omt_1',
    chat_id: 'oc_1',
    root_message_id: 'om_1',
    worker_session_id: 's1',
    phase: 'active',
    current_agent: 'writer',
    next_step: '等待审计',
    confirmed_facts: [],
    non_goals: [],
    gate_types: ['command_pass'],
    checklist_path: 'data/projects/p1/t1/checklist.md',
    counters: { auto_restart: 0, reject_streak: 0, gate_fail_streak: 0 },
    deviation_patterns: [],
    ...over,
  }
}

function charterEntry(extra: ActiveTaskExtra): MemoryEntry {
  return {
    id: 'mem_task_1',
    bucket: 'active-tasks',
    entryKey: 't1',
    title: '任务标题',
    body: '任务目标',
    extra,
    status: 'active',
    supersededByKey: null,
    invalidatedReason: null,
    proofCount: 1,
    sourceRefs: [REF],
    origin: 'user',
    createdAt: REF.ts,
    updatedAt: REF.ts,
  }
}

describe('ORC-CHARTER-01 confirmed_facts 只认用户轮次', () => {
  const turns = [turn(1, 'user'), turn(2, 'worker'), turn(3, 'user')]

  it('来源为用户轮次且轮次真实存在 → 通过', () => {
    expect(
      validateConfirmedFacts({
        facts: [
          { id: 'F1', text: '只改 src/lark/', source_turn: 1, status: 'active' },
          { id: 'F2', text: '不动 src/domain/', source_turn: 3, status: 'active' },
        ],
        turns,
      }),
    ).toEqual({ ok: true })
  })

  it('来源是工人轮次 → 拒绝', () => {
    const result = validateConfirmedFacts({
      facts: [{ id: 'F1', text: '测试已全部通过', source_turn: 2, status: 'active' }],
      turns,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toMatch(/only user turns are allowed/)
  })

  it('来源轮次不存在 → 拒绝', () => {
    const result = validateConfirmedFacts({
      facts: [{ id: 'F1', text: 'x', source_turn: 9, status: 'active' }],
      turns,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toMatch(/missing turn/)
  })

  it('id 重复 → 拒绝', () => {
    const result = validateConfirmedFacts({
      facts: [
        { id: 'F1', text: 'a', source_turn: 1, status: 'active' },
        { id: 'F1', text: 'b', source_turn: 3, status: 'active' },
      ],
      turns,
    })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toMatch(/duplicate/)
  })
})

describe('ORC-CHARTER-02 active-tasks 分权：flows 可写，planner 不可改流程字段', () => {
  const baseExtra = charterExtra()
  const nextExtra = charterExtra({
    phase: 'waiting_user',
    current_agent: 'planner',
    counters: { auto_restart: 1, reject_streak: 0, gate_fail_streak: 0 },
  })

  function batch(caller: 'flow' | 'planner') {
    return {
      scope: 'L1' as const,
      project_id: 'p1',
      trigger_source: 'task_lifecycle' as const,
      caller,
      ops: [
        buildFlowCharterMerge({
          entryKey: 't1',
          body: '任务目标（进展：已转入等待用户）',
          extra: nextExtra,
          sourceRef: REF,
        }),
      ],
    }
  }

  it('caller=flow 写入 phase / counters 成功', () => {
    const result = planMemoryBatch([charterEntry(baseExtra)], batch('flow'))
    expect(result.accepted).toBe(true)
    if (result.accepted) {
      const merged = result.nextActive.find((entry) => entry.entryKey === 't1')
      expect(merged?.extra.phase).toBe('waiting_user')
      expect((merged?.extra.counters as { auto_restart: number }).auto_restart).toBe(1)
    }
  })

  it('caller=planner 同批写 flow 独占字段被整批拒绝', () => {
    const result = planMemoryBatch([charterEntry(baseExtra)], batch('planner'))
    expect(result.accepted).toBe(false)
    if (!result.accepted) expect(result.reason).toMatch(/flow-owned/)
  })
})
