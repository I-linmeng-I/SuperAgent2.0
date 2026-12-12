/**
 * 复述短轮（Restate-before-Act）的接线（docs/orchestration.md §7.2）：
 *
 * 1. `runWorkerRound` 把 `restate` 透传给 `runWorker` → 工具面收窄为只读；
 * 2. `auditRound` 把 `mode` 拼进 planner 的附加指令；
 * 3. `auditRound` 用 `restateRound` 判熔断，默认上限 N 允许 N 次。
 */

import { describe, expect, it, vi } from 'vitest'

import { auditRound, runWorkerRound } from '../../src/flows/worker-report.js'
import type { TaskSnapshot } from '../../src/flows/worker-report.js'
import type { TranscriptPort } from '../../src/flows/ports.js'
import type { Notifier } from '../../src/flows/notify.js'
import type { ActiveTaskExtra } from '../../src/memory/index.js'
import { makeFakeRuntime } from './fakes.js'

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

function fakeTranscript() {
  return {
    appendTurn: vi.fn(() => ({ turnSeq: 1, createdAt: '2026-01-01T00:00:00.000Z' })),
    appendHandoff: vi.fn(() => ({ handoffSeq: 1 })),
    recordEffect: vi.fn(() => 'applied' as const),
  } as unknown as TranscriptPort
}

function auditDeps() {
  const runtime = makeFakeRuntime([
    {
      text: JSON.stringify({
        verdict: 'PASS',
        action: '复述通过',
        to_agent: null,
        cited_fact_ids: [],
        reason: 'ok',
      }),
    },
  ])
  const appendHandoff = vi.fn(() => ({ handoffSeq: 7 }))
  const transcript = { appendHandoff } as unknown as TranscriptPort
  const sendHandoff = vi.fn(async () => 'sent' as const)
  const notify = { sendHandoff } as unknown as Notifier
  return { runtime, transcript, notify, appendHandoff, sendHandoff }
}

describe('runWorkerRound 的 restate 透传', () => {
  it('RESTATE-01 restate=true 透传给 runtime.run', async () => {
    const runtime = makeFakeRuntime([{ text: '本轮目标：X' }])

    await runWorkerRound(
      { runtime, transcript: fakeTranscript() },
      {
        projectId: 'p1',
        taskId: 't1',
        worktreePath: '.',
        toAgent: 'worker',
        userMessage: '[重开上下文]',
        memoryText: '',
        charterText: '章程',
        expectedOutput: '只输出 3–5 行「本轮目标 + 避坑点」即停',
        restate: true,
      },
    )

    expect(runtime.requests[0]?.restate).toBe(true)
  })

  it('RESTATE-02 缺省不带 restate', async () => {
    const runtime = makeFakeRuntime([{ text: 'done' }])

    await runWorkerRound(
      { runtime, transcript: fakeTranscript() },
      {
        projectId: 'p1',
        taskId: 't1',
        worktreePath: '.',
        toAgent: 'worker',
        userMessage: '继续',
        memoryText: '',
        charterText: '章程',
        expectedOutput: '产出',
      },
    )

    expect(runtime.requests[0]?.restate).toBeUndefined()
  })
})

describe('auditRound 的复述模式与熔断', () => {
  it('RESTATE-03 复述审校轮往 planner 附加指令里写人话，不写裸标识符', async () => {
    const d = auditDeps()

    await auditRound(
      {
        runtime: d.runtime,
        transcript: d.transcript,
        notify: d.notify,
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
        workerOutput: '复述内容',
        mode: 'audit_restate',
      },
    )

    expect(d.runtime.requests[0]?.prompt).toContain('这一轮是偏离重开后的前置复述审校')
  })

  it('RESTATE-04 restateRound=1 达默认上限 → halted', async () => {
    const d = auditDeps()

    const result = await auditRound(
      {
        runtime: d.runtime,
        transcript: d.transcript,
        notify: d.notify,
        loadSnapshot: async () => snapshot,
        circuit: () => ({ counters: charter.counters, nudgeCount: 0, restateRound: 1 }),
      },
      {
        projectId: 'p1',
        taskId: 't1',
        worktreePath: '.',
        action: 'worker',
        fromAgent: 'worker',
        toAgent: 'worker',
        workerOutput: '复述内容',
        mode: 'audit_restate',
        restateRound: 1,
      },
    )

    expect(result.halted).toBe(true)
  })

  it('MISMATCH-01 verdict=UNCERTAIN 却写 action=正常流转 → 留一条告警痕迹', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const runtime = makeFakeRuntime([
      {
        text: JSON.stringify({
          verdict: 'UNCERTAIN',
          action: '正常流转',
          to_agent: null,
          cited_fact_ids: [],
          reason: '还挂在他那儿等他拍板',
        }),
      },
    ])

    await auditRound(
      {
        runtime,
        transcript: fakeTranscript(),
        notify: { sendHandoff: vi.fn(async () => 'sent' as const) } as unknown as Notifier,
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
        workerOutput: '产出',
      },
    )

    const lines = warn.mock.calls.map((call) => String(call[0]))
    warn.mockRestore()
    expect(lines.some((line) => line.includes('[decision-mismatch]'))).toBe(true)
    expect(lines.some((line) => line.includes('verdict=UNCERTAIN'))).toBe(true)
  })

  it('MISMATCH-02 verdict=UNCERTAIN 配 action=人工介入 → 合法组合不告警', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const runtime = makeFakeRuntime([
      {
        text: JSON.stringify({
          verdict: 'UNCERTAIN',
          action: '人工介入',
          to_agent: null,
          cited_fact_ids: [],
          reason: '问他想按哪一档做',
        }),
      },
    ])

    await auditRound(
      {
        runtime,
        transcript: fakeTranscript(),
        notify: { sendHandoff: vi.fn(async () => 'sent' as const) } as unknown as Notifier,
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
        workerOutput: '产出',
      },
    )

    const lines = warn.mock.calls.map((call) => String(call[0]))
    warn.mockRestore()
    expect(lines.some((line) => line.includes('[decision-mismatch]'))).toBe(false)
  })

  it('RESTATE-05 restateRound=0 未达上限 → 不挂起', async () => {
    const d = auditDeps()

    const result = await auditRound(
      {
        runtime: d.runtime,
        transcript: d.transcript,
        notify: d.notify,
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
        workerOutput: '复述内容',
        mode: 'audit_restate',
        restateRound: 0,
      },
    )

    expect(result.halted).toBe(false)
  })
})
