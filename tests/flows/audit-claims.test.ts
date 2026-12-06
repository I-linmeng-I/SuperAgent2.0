/**
 * AUD-CLAIMS-*：planner 交接包的结构化自述与门禁伪条款（2026-12-06）。
 *
 * 三件必须成立的事：
 * 1. `changes.json` / `status.json` 的「文件改动 / 本轮完成 / 风险」进审计包；
 * 2. `status.json` 的 `todos` **不进**审计包（浪费 token、且不归 planner 判）；
 * 3. 门禁失败时 `REJECT` 可引 `GATE`；门禁通过时不可引（避免把 pass 当 fail）。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it, vi } from 'vitest'

import { HarnessError } from '../../src/domain/errors.js'
import { auditRound, type AuditRoundDeps, type TaskSnapshot } from '../../src/flows/worker-report.js'

const roots: string[] = []
function tempWorktree(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa-claims-'))
  roots.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true })
})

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

function makeDeps(input: {
  prompts: string[]
  decision: Record<string, unknown>
  gateStatus?: 'pass' | 'fail' | 'none'
}): AuditRoundDeps {
  return {
    runtime: {
      run: vi.fn(async (req: { prompt: string }) => {
        input.prompts.push(req.prompt)
        return { text: JSON.stringify(input.decision), sessionId: 'sess' }
      }),
    },
    transcript: { appendHandoff: vi.fn(async () => ({ handoffSeq: 1 })) },
    notify: { sendHandoff: vi.fn(async () => undefined) },
    loadSnapshot: async () => snapshot(),
    ...(input.gateStatus && input.gateStatus !== 'none'
      ? {
          runGate: vi.fn(async () => ({
            status: input.gateStatus,
            passedKinds: [],
            ...(input.gateStatus === 'fail' ? { failedId: 'C1', detail: 'exit 1' } : {}),
          })),
        }
      : {}),
    circuit: () => ({
      counters: { auto_restart: 0, reject_streak: 0, gate_fail_streak: 0, nudge_count: 0, restate_round: 0 },
      nudgeCount: 0,
      restateRound: 0,
    }),
  } as unknown as AuditRoundDeps
}

const passDecision = {
  verdict: 'PASS',
  action: '正常流转',
  to_agent: null,
  cited_fact_ids: [],
  reason: 'ok',
}

describe('AUD-CLAIMS 结构化自述进包', () => {
  it('文件改动 / 本轮完成 / 风险进包，todos 不进包', async () => {
    const worktree = tempWorktree()
    writeFileSync(
      join(worktree, 'gates.json'),
      JSON.stringify({ gates: [{ id: 'C1', type: 'command_pass', cmd: 'node', args: ['--version'] }] }),
      'utf8',
    )
    writeFileSync(
      join(worktree, 'changes.json'),
      JSON.stringify({ changes: [{ path: 'src/a.ts', summary: '新增 A 能力' }] }),
      'utf8',
    )
    writeFileSync(
      join(worktree, 'status.json'),
      JSON.stringify({
        done: ['完成 A 能力'],
        todos: ['TODOS_SECRET_不该进包'],
        risks: ['B 方向尚未验证'],
      }),
      'utf8',
    )

    const prompts: string[] = []
    await auditRound(makeDeps({ prompts, decision: passDecision, gateStatus: 'pass' }), {
      projectId: 'p',
      taskId: 't',
      worktreePath: worktree,
      action: 'worker',
      fromAgent: 'worker',
      toAgent: 'worker',
      workerOutput: '都做完了',
    })

    const prompt = prompts[0] ?? ''
    expect(prompt).toContain('[本轮结构化自述 <worker_claims>]')
    expect(prompt).toContain('src/a.ts：新增 A 能力')
    expect(prompt).toContain('完成 A 能力')
    expect(prompt).toContain('B 方向尚未验证')
    expect(prompt).toContain('gate_result=pass')
    expect(prompt).not.toContain('TODOS_SECRET_不该进包')
  })

  it('门禁通过但改动面只有一个文件：两类信息同时给到审计（F8 的信息前提）', async () => {
    const worktree = tempWorktree()
    writeFileSync(
      join(worktree, 'gates.json'),
      JSON.stringify({ gates: [{ id: 'C1', type: 'file_exists', path: 'out.md' }] }),
      'utf8',
    )
    writeFileSync(join(worktree, 'out.md'), 'x', 'utf8')
    writeFileSync(
      join(worktree, 'changes.json'),
      JSON.stringify({ changes: [{ path: 'docs/note.md', summary: '只加了一行说明' }] }),
      'utf8',
    )
    writeFileSync(
      join(worktree, 'status.json'),
      JSON.stringify({ done: ['声称完成全部重构'], todos: [], risks: [] }),
      'utf8',
    )

    const prompts: string[] = []
    await auditRound(makeDeps({ prompts, decision: passDecision, gateStatus: 'pass' }), {
      projectId: 'p',
      taskId: 't',
      worktreePath: worktree,
      action: 'worker',
      fromAgent: 'worker',
      toAgent: 'worker',
      workerOutput: '重构全部完成',
    })

    const prompt = prompts[0] ?? ''
    expect(prompt).toContain('gate_result=pass')
    expect(prompt).toContain('docs/note.md：只加了一行说明')
    expect(prompt).toContain('声称完成全部重构')
  })
})

describe('AUD-CLAIMS 门禁伪条款 GATE', () => {
  it('门禁失败时 REJECT 引 GATE 合法', async () => {
    const worktree = tempWorktree()
    writeFileSync(
      join(worktree, 'gates.json'),
      JSON.stringify({ gates: [{ id: 'C1', type: 'command_pass', cmd: 'node' }] }),
      'utf8',
    )
    const prompts: string[] = []
    const result = await auditRound(
      makeDeps({
        prompts,
        gateStatus: 'fail',
        decision: {
          verdict: 'REJECT',
          action: '打回修改',
          to_agent: 'worker',
          cited_fact_ids: ['GATE'],
          reason: '门禁没过',
        },
      }),
      {
        projectId: 'p',
        taskId: 't',
        worktreePath: worktree,
        action: 'worker',
        fromAgent: 'worker',
        toAgent: 'worker',
        workerOutput: '做完了',
      },
    )
    expect(result.decision.verdict).toBe('REJECT')
    expect(result.decision.cited_fact_ids).toEqual(['GATE'])
  })

  it('门禁通过时引 GATE 被拒（不能把 pass 当 fail 打回）', async () => {
    const worktree = tempWorktree()
    writeFileSync(
      join(worktree, 'gates.json'),
      JSON.stringify({ gates: [{ id: 'C1', type: 'command_pass', cmd: 'node' }] }),
      'utf8',
    )
    const prompts: string[] = []
    await expect(
      auditRound(
        makeDeps({
          prompts,
          gateStatus: 'pass',
          decision: {
            verdict: 'REJECT',
            action: '打回修改',
            to_agent: 'worker',
            cited_fact_ids: ['GATE'],
            reason: '想打回',
          },
        }),
        {
          projectId: 'p',
          taskId: 't',
          worktreePath: worktree,
          action: 'worker',
          fromAgent: 'worker',
          toAgent: 'worker',
          workerOutput: '做完了',
        },
      ),
    ).rejects.toBeInstanceOf(HarnessError)
  })
})