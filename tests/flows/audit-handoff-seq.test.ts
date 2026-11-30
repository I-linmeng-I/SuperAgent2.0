/**
 * 回归：播报去重键必须来自 `handoff_logs` 自增主键。
 *
 * 2026-11-30 实测：`inbound` 把「本次 inbound 内的循环计数 round」当 handoffSeq 传入，
 * 导致同一任务的第 2 条消息里第 1 棒的播报与第 1 条消息里第 1 棒算成同一个 effectKey，
 * 被 `Notifier.sendHandoff` 静默吞掉 —— 用户看到「工人干完了但没有任何消息」。
 */

import { describe, expect, it, vi } from 'vitest'

import { auditRound } from '../../src/flows/worker-report.js'
import type { TaskSnapshot } from '../../src/flows/worker-report.js'
import type { AgentRuntimePort } from '../../src/agents/runtime.js'
import type { TranscriptPort } from '../../src/flows/ports.js'
import type { Notifier } from '../../src/flows/notify.js'
import type { ActiveTaskExtra } from '../../src/memory/index.js'

const charter: ActiveTaskExtra = {
  task_id: 't1',
  topic_id: 'omt_1',
  chat_id: 'oc_1',
  root_message_id: 'om_1',
  worker_session_id: 's1',
  phase: 'active',
  current_agent: 'worker',
  next_step: '',
  confirmed_facts: [],
  non_goals: [],
  gate_types: [],
  checklist_path: 'data/projects/p1/t1/checklist.md',
  counters: { auto_restart: 0, reject_streak: 0, gate_fail_streak: 0 },
  deviation_patterns: [],
}

const snapshot: TaskSnapshot = {
  charter,
  taskTitle: '任务标题',
  taskBody: '任务目标',
  workflow: [
    { role: 'worker', isEntry: true, expectedOutput: '', handsOffTo: [], maxRejectRounds: 0 },
  ],
  memoryText: '',
}

describe('auditRound 播报去重键', () => {
  it('用落库返回的 handoff_seq，忽略调用方传入的循环计数', async () => {
    const runtime = {
      run: vi.fn(async () => ({
        text: JSON.stringify({
          verdict: 'PASS',
          action: '完成',
          to_agent: null,
          cited_fact_ids: [],
          reason: 'ok',
        }),
        sessionId: 's',
        toolCalls: 0,
        elapsedMs: 1,
        timedOut: false,
      })),
    } as unknown as AgentRuntimePort

    const appendHandoff = vi.fn(() => ({ handoffSeq: 7 }))
    const transcript = { appendHandoff } as unknown as TranscriptPort

    const sendHandoff = vi.fn(async () => 'sent' as const)
    const notify = { sendHandoff } as unknown as Notifier

    const result = await auditRound(
      {
        runtime,
        transcript,
        notify,
        loadSnapshot: async () => snapshot,
        circuit: () => ({ counters: charter.counters, nudgeCount: 0, restateRound: 0 }),
      },
      {
        projectId: 'p1',
        taskId: 't1',
        worktreePath: '.',
        action: 'worker',
        fromAgent: 'worker',
        toAgent: 'worker',
        workerOutput: 'done',
        // 调用方仍传旧字段 1：不得影响实际播报键
        handoffSeq: 1,
      },
    )

    expect(appendHandoff).toHaveBeenCalledTimes(1)
    expect(result.handoffSeq).toBe(7)
    const sent = sendHandoff.mock.calls[0]?.[0] as { handoffSeq: number }
    expect(sent.handoffSeq).toBe(7)
  })
})
