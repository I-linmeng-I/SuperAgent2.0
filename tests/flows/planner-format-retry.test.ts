/**
 * `DSML-RETRY`：planner 解析失败后的「隔离会话 + 带错重跑」（2026-12-11）。
 *
 * 三件必须成立的事：
 * 1. 重跑前先把出错那轮从 planner 会话里摘掉（abort + rewind），不让泄漏的标记污染重试；
 * 2. 摘干净了就只补一句格式纠正，摘不干净才补整包；
 * 3. `plannerPrevEventId` 与本轮回退点相同（本轮没落点）时**一步都不退**，避免退掉本轮输入。
 */

import { describe, expect, it, vi } from 'vitest'

import { HarnessError } from '../../src/domain/errors.js'
import {
  auditRound,
  discardPlannerRound,
  type AuditRoundDeps,
  type TaskSnapshot,
} from '../../src/flows/worker-report.js'
import type { AgentRuntimePort, AgentRunRequest } from '../../src/agents/runtime.js'
import type { RewindPoint, RewindPoints } from '../../src/harness/types.js'

function rewindPoint(eventId: string): RewindPoint {
  return {
    eventId,
    userMessage: 'audit',
    timestamp: '2026-01-01T00:00:00.000Z',
    canRestoreFiles: false,
    fileCount: 0,
    turnChangedFiles: false,
    linesAdded: 0,
    linesRemoved: 0,
    isAutopilotContinuation: false,
  }
}

function snapshot(): TaskSnapshot {
  return {
    charter: {
      phase: 'active',
      current_agent: 'worker',
      confirmed_facts: [],
      non_goals: [],
      next_step: '',
      deviation_patterns: [],
      counters: { auto_restart: 0, reject_streak: 0, gate_fail_streak: 0, nudge_count: 0, restate_round: 0 },
      worker_session_id: 'sess',
      web_port: 4402,
    },
    taskTitle: '任务',
    taskBody: '目标',
    workflow: [{ role: 'worker', isEntry: true, expectedOutput: '产出', handsOffTo: [] }] as never,
    memoryText: '',
  }
}

function makeRuntime(input: {
  points: RewindPoint[]
  /** 第 n 次（从 1 起）调用的回复；返回 Error 表示抛错。默认：第 1 次解析失败、第 2 次合法 */
  respond?: (attempt: number) => string | Error
}): AgentRuntimePort & {
  requests: AgentRunRequest[]
  abort: ReturnType<typeof vi.fn>
  rewind: ReturnType<typeof vi.fn>
} {
  const requests: AgentRunRequest[] = []
  const abort = vi.fn(async () => undefined)
  const rewind = vi.fn(async () => ({ outcome: 'success' as const, restoredFiles: [], skippedFiles: [] }))
  const respond =
    input.respond ??
    ((attempt: number): string | Error =>
      attempt === 1
        ? new HarnessError('invalid-options', 'decision parse failed: 工具调用标记（DSML）')
        : JSON.stringify({
            verdict: 'PASS',
            action: '正常流转',
            to_agent: null,
            cited_fact_ids: [],
            reason: 'ok',
          }))
  let calls = 0
  return {
    requests,
    abort,
    rewind,
    async run(req: AgentRunRequest) {
      requests.push(req)
      calls += 1
      const reply = respond(calls)
      if (reply instanceof Error) throw reply
      return {
        text: reply,
        sessionId: 'sess',
        toolCalls: 0,
        elapsedMs: 1,
        timedOut: false,
      }
    },
    async release() {},
    async listRewindPoints(): Promise<RewindPoints> {
      return { fileChangeTrackingEnabled: false, points: input.points }
    },
    rewind,
    async restart() {
      return { sessionId: 's' }
    },
    progress() {
      return undefined
    },
  } as unknown as AgentRuntimePort & {
    requests: AgentRunRequest[]
    abort: ReturnType<typeof vi.fn>
    rewind: ReturnType<typeof vi.fn>
  }
}

function makeDeps(runtime: AgentRuntimePort): AuditRoundDeps {
  return {
    runtime,
    transcript: { appendHandoff: vi.fn(async () => ({ handoffSeq: 1 })) },
    notify: { sendHandoff: vi.fn(async () => undefined) },
    loadSnapshot: async () => snapshot(),
    circuit: () => ({
      counters: { auto_restart: 0, reject_streak: 0, gate_fail_streak: 0, nudge_count: 0, restate_round: 0 },
      nudgeCount: 0,
      restateRound: 0,
    }),
  } as unknown as AuditRoundDeps
}

const input = {
  projectId: 'p1',
  taskId: 't1',
  worktreePath: '.',
  action: 'worker' as const,
  fromAgent: 'worker',
  toAgent: 'worker',
  workerOutput: '产出',
}

describe('DSML-RETRY planner 解析失败后的隔离重跑', () => {
  it('DSML-RETRY-01 摘干净后：先 abort+rewind，再只补一句格式纠正重跑', async () => {
    const runtime = makeRuntime({ points: [rewindPoint('ev-1'), rewindPoint('ev-2')] })
    await auditRound(makeDeps(runtime), { ...input, plannerPrevEventId: 'ev-1' })

    expect(runtime.abort).toHaveBeenCalledWith('review:p1/t1')
    expect(runtime.rewind).toHaveBeenCalledWith('p1', 'review:p1/t1', 'ev-2', 'conversation')
    expect(runtime.requests).toHaveLength(2)
    expect(runtime.requests[1]?.prompt).toContain('格式纠正')
    // 只补纠正，不重复整包
    expect(runtime.requests[1]?.prompt).not.toContain('这一轮是工人干完交回来的常规判定')
  })

  it('DSML-RETRY-02 本轮回退点与开始前相同：一步都不退，重试补整包', async () => {
    const runtime = makeRuntime({ points: [rewindPoint('ev-1')] })
    await auditRound(makeDeps(runtime), { ...input, plannerPrevEventId: 'ev-1' })

    expect(runtime.rewind).not.toHaveBeenCalled()
    expect(runtime.requests).toHaveLength(2)
    expect(runtime.requests[1]?.prompt).toContain('这一轮是工人干完交回来的常规判定')
    expect(runtime.requests[1]?.prompt).toContain('格式纠正')
  })

  it('DSML-RETRY-03 拿不到回退点时照常重试（退不掉历史也不卡住）', async () => {
    const runtime = makeRuntime({ points: [] })
    await auditRound(makeDeps(runtime), { ...input })
    expect(runtime.requests).toHaveLength(2)
    expect(runtime.requests[1]?.prompt).toContain('格式纠正')
  })
})

describe('VALIDATE-RETRY 校验拒收后的重试', () => {
  it('VALIDATE-RETRY-01 to_agent 写了不在 hands_off_to 里的名字：带原因重试 1 次，不再变成系統故障', async () => {
    const runtime = makeRuntime({
      points: [rewindPoint('ev-1'), rewindPoint('ev-2')],
      respond: (attempt) =>
        JSON.stringify({
          verdict: 'PASS',
          action: '正常流转',
          to_agent: attempt === 1 ? 'user' : null,
          cited_fact_ids: [],
          reason: 'ok',
        }),
    })

    const result = await auditRound(makeDeps(runtime), { ...input, plannerPrevEventId: 'ev-1' })

    expect(runtime.requests).toHaveLength(2)
    // 重试提示必须带拒收原因，否则只是把同样的话再念一遍
    expect(runtime.requests[1]?.prompt).toContain('上一次被拒原因')
    expect(runtime.requests[1]?.prompt).toContain('is not in workflow hands_off_to')
    expect(result.decision.to_agent).toBeNull()
  })

  it('VALIDATE-RETRY-02 两次都被拒收：仍然上抛（真模型反复抽风时转 R2）', async () => {
    const runtime = makeRuntime({
      points: [],
      respond: () =>
        JSON.stringify({
          verdict: 'PASS',
          action: '正常流转',
          to_agent: 'user',
          cited_fact_ids: [],
          reason: 'ok',
        }),
    })

    await expect(auditRound(makeDeps(runtime), { ...input })).rejects.toThrow('decision rejected')
    expect(runtime.requests).toHaveLength(2)
  })

  it('ABORT-01 planner 被 /stop 中止：不重试、不摘回退点，aborted 原样上抛', async () => {
    const runtime = makeRuntime({
      points: [rewindPoint('ev-1'), rewindPoint('ev-2')],
      respond: () => new HarnessError('aborted', 'The requested run was aborted before completion.'),
    })

    await expect(
      auditRound(makeDeps(runtime), { ...input, plannerPrevEventId: 'ev-1' }),
    ).rejects.toMatchObject({ code: 'aborted' })
    expect(runtime.requests).toHaveLength(1)
    expect(runtime.abort).not.toHaveBeenCalled()
    expect(runtime.rewind).not.toHaveBeenCalled()
  })
})

describe('discardPlannerRound 的退点判据', () => {
  it('与本轮开始前相同 → 不退；不同 → 退到最后一个点', async () => {
    const same = makeRuntime({ points: [rewindPoint('ev-1')] })
    expect(await discardPlannerRound(same, 'p1', 't1', 'ev-1')).toBe(false)
    expect(same.rewind).not.toHaveBeenCalled()

    const moved = makeRuntime({ points: [rewindPoint('ev-1'), rewindPoint('ev-2')] })
    expect(await discardPlannerRound(moved, 'p1', 't1', 'ev-1')).toBe(true)
    expect(moved.rewind).toHaveBeenCalledWith('p1', 'review:p1/t1', 'ev-2', 'conversation')
  })
})
