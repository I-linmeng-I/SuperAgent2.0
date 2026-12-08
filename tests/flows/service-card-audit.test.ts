/**
 * 播报卡之后的「启动服务」卡片接线（`auditRound`）。
 *
 * 验证三件事：
 * 1. 工人这一棒声明了端口服务 → 播报卡之后发一张启动卡片，端口取章程 `web_port`；
 * 2. 发完清空 `service.json`，下一棒不重写就不会再发一遍；
 * 3. 复述只读轮（`audit_restate`）不发卡。
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it, vi } from 'vitest'

import { auditRound, type AuditRoundDeps, type TaskSnapshot } from '../../src/flows/worker-report.js'
import { parseServiceFile } from '../../src/flows/service-file.js'

const roots: string[] = []
function tempWorktree(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa-service-audit-'))
  roots.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true })
})

function snapshot(webPort = 4402): TaskSnapshot {
  return {
    charter: {
      phase: 'active',
      current_agent: 'worker',
      confirmed_facts: [],
      non_goals: [],
      next_step: '',
      deviation_patterns: [],
      counters: { auto_restart: 0, reject_streak: 0, gate_fail_streak: 0 },
      worker_session_id: 'sess',
      web_port: webPort,
    },
    taskTitle: '任务',
    taskBody: '目标',
    workflow: [{ role: 'worker', isEntry: true, expectedOutput: '产出', handsOffTo: [] }] as never,
    memoryText: '',
  }
}

const passDecision = {
  verdict: 'PASS',
  action: '正常流转',
  to_agent: null,
  cited_fact_ids: [],
  reason: 'ok',
}

function makeDeps(snap: TaskSnapshot = snapshot()): {
  deps: AuditRoundDeps
  sendServiceCard: ReturnType<typeof vi.fn>
} {
  const sendServiceCard = vi.fn(async () => 'sent')
  const deps = {
    runtime: {
      run: vi.fn(async () => ({ text: JSON.stringify(passDecision), sessionId: 'sess' })),
    },
    transcript: { appendHandoff: vi.fn(async () => ({ handoffSeq: 7 })) },
    notify: { sendHandoff: vi.fn(async () => undefined), sendServiceCard },
    loadSnapshot: async () => snap,
    circuit: () => ({
      counters: { auto_restart: 0, reject_streak: 0, gate_fail_streak: 0 },
      nudgeCount: 0,
      restateRound: 0,
    }),
  } as unknown as AuditRoundDeps
  return { deps, sendServiceCard }
}

function writeService(worktree: string): void {
  writeFileSync(
    join(worktree, 'service.json'),
    JSON.stringify({
      service: {
        label: '网页预览',
        command: 'npm',
        args: ['run', 'dev'],
        nextSteps: '先点「开始」，再看结果区。',
      },
    }),
    'utf8',
  )
}

describe('SVC-AUDIT 播报卡之后附启动服务卡片', () => {
  it('SVC-AUDIT-01 声明了服务 → 发卡（端口取章程），随后清空 service.json', async () => {
    const worktree = tempWorktree()
    writeService(worktree)
    const { deps, sendServiceCard } = makeDeps()

    await auditRound(deps, {
      projectId: 'p',
      taskId: 't',
      worktreePath: worktree,
      action: 'worker',
      fromAgent: 'worker',
      toAgent: 'worker',
      workerOutput: '服务起好了',
    })

    expect(sendServiceCard).toHaveBeenCalledTimes(1)
    expect(sendServiceCard).toHaveBeenCalledWith({
      projectId: 'p',
      taskId: 't',
      handoffSeq: 7,
      label: '网页预览',
      command: 'npm',
      args: ['run', 'dev'],
      port: 4402,
      nextSteps: '先点「开始」，再看结果区。',
    })

    const after = parseServiceFile(readFileSync(join(worktree, 'service.json'), 'utf8'))
    expect(after.service).toBeUndefined()
  })

  it('SVC-AUDIT-02 没有声明服务 → 不发卡', async () => {
    const worktree = tempWorktree()
    writeFileSync(join(worktree, 'service.json'), JSON.stringify({ service: null }), 'utf8')
    const { deps, sendServiceCard } = makeDeps()

    await auditRound(deps, {
      projectId: 'p',
      taskId: 't',
      worktreePath: worktree,
      action: 'worker',
      fromAgent: 'worker',
      toAgent: 'worker',
      workerOutput: '只改了个 Unity 场景',
    })

    expect(sendServiceCard).not.toHaveBeenCalled()
  })

  it('SVC-AUDIT-02b 无效服务声明 → 记录原因且不发卡', async () => {
    const worktree = tempWorktree()
    writeFileSync(
      join(worktree, 'service.json'),
      JSON.stringify({ service: { command: 'npm run sim' } }),
      'utf8',
    )
    const { deps, sendServiceCard } = makeDeps()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      await auditRound(deps, {
        projectId: 'p',
        taskId: 't',
        worktreePath: worktree,
        action: 'worker',
        fromAgent: 'worker',
        toAgent: 'worker',
        workerOutput: '服务起好了',
      })

      expect(sendServiceCard).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('service.json 声明无效，跳过启动卡片 task=t'),
      )
    } finally {
      warn.mockRestore()
    }
  })

  it('SVC-AUDIT-03 复述只读轮不发卡，也不动 service.json', async () => {
    const worktree = tempWorktree()
    writeService(worktree)
    const { deps, sendServiceCard } = makeDeps()

    await auditRound(deps, {
      projectId: 'p',
      taskId: 't',
      worktreePath: worktree,
      action: 'worker',
      fromAgent: 'worker',
      toAgent: 'worker',
      workerOutput: '复述一下',
      mode: 'audit_restate',
    })

    expect(sendServiceCard).not.toHaveBeenCalled()
    expect(parseServiceFile(readFileSync(join(worktree, 'service.json'), 'utf8')).service).toBeDefined()
  })

  it('SVC-AUDIT-04 卡片发送失败不影响审计与播报', async () => {
    const worktree = tempWorktree()
    writeService(worktree)
    const { deps, sendServiceCard } = makeDeps()
    sendServiceCard.mockRejectedValueOnce(new Error('lark down'))

    const result = await auditRound(deps, {
      projectId: 'p',
      taskId: 't',
      worktreePath: worktree,
      action: 'worker',
      fromAgent: 'worker',
      toAgent: 'worker',
      workerOutput: '服务起好了',
    })

    expect(result.decision.verdict).toBe('PASS')
    expect(deps.notify.sendHandoff).toHaveBeenCalledTimes(1)
  })

  it('SVC-AUDIT-05 任务没有分配端口 → 不发卡（没法确认也没法回收）', async () => {
    const worktree = tempWorktree()
    writeService(worktree)
    const snap = snapshot()
    delete (snap.charter as { web_port?: number }).web_port
    const { deps, sendServiceCard } = makeDeps(snap)

    await auditRound(deps, {
      projectId: 'p',
      taskId: 't',
      worktreePath: worktree,
      action: 'worker',
      fromAgent: 'worker',
      toAgent: 'worker',
      workerOutput: '服务起好了',
    })

    expect(sendServiceCard).not.toHaveBeenCalled()
  })
})
