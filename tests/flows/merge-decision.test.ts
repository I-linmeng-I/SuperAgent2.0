/**
 * 合并卡片的三个出口（docs/orchestration.md §9.3 R5、§7.1）。
 *
 * 核心不变量：
 * - **批准**：先探合并，干净才真合；任一步冲突 → 共享自动修复后重新发卡；
 * - **驳回**：不合并，直接删 worktree + 结单；
 * - **打回**：不合并，接入共享结算时直接重跑结算流水线。
 *
 * 冲突分支必须走统一出口（`reworkForConflict`），两处触发点（探时冲突 / 真合时冲突）
 * 都只修复、重新发卡，绝不自动结单；direct 决策不注入修复服务时如实返回 conflict。
 */

import { describe, expect, it, vi } from 'vitest'

import { handleMergeDecision } from '../../src/flows/merge-decision.js'
import type { MergeDecisionDeps } from '../../src/flows/merge-decision.js'

const PROJECT = 'proj-md'
const TASK = 'task-md'

interface Fakes {
  deps: MergeDecisionDeps
  git: {
    probeMerge: ReturnType<typeof vi.fn>
    commitMerge: ReturnType<typeof vi.fn>
    abortMerge: ReturnType<typeof vi.fn>
    removeWorktree: ReturnType<typeof vi.fn>
  }
  memory: { closeTask: ReturnType<typeof vi.fn> }
  transcript: {
    recordEffect: ReturnType<typeof vi.fn>
    getEffect: ReturnType<typeof vi.fn>
  }
  notify: { sendText: ReturnType<typeof vi.fn> }
  maintenance: { onClose: ReturnType<typeof vi.fn> }
  resetGatesFile: ReturnType<typeof vi.fn>
  removeTaskDir: ReturnType<typeof vi.fn>
  removeTaskBinding: ReturnType<typeof vi.fn>
  releaseSessions: ReturnType<typeof vi.fn>
  patchCharter: ReturnType<typeof vi.fn>
}

/**
 * 最小依赖集。
 * `probeMerge` / `commitMerge` 默认走干净路径，用例按需 `mockResolvedValueOnce` 覆盖。
 */
function makeFakes(over: { withOptional?: boolean } = {}): Fakes {
  const withOptional = over.withOptional ?? true

  const git = {
    probeMerge: vi.fn(async () => ({ status: 'clean' as const })),
    commitMerge: vi.fn(async () => ({ status: 'merged' as const })),
    abortMerge: vi.fn(async () => undefined),
    removeWorktree: vi.fn(async () => undefined),
  }
  const memory = { closeTask: vi.fn(async () => undefined) }
  const notify = {
    sendText: vi.fn(async () => 'sent' as const),
    // ⑨ 失败可见性：`handleMergeDecision` 统一兜住异常并通知
    sendFailure: vi.fn(async () => undefined),
  }
  const maintenance = { onClose: vi.fn(async () => true) }
  const resetGatesFile = vi.fn(async () => undefined)
  const removeTaskDir = vi.fn(async () => undefined)
  const removeTaskBinding = vi.fn(async () => undefined)
  const releaseSessions = vi.fn(async () => undefined)
  const patchCharter = vi.fn(async () => undefined)

  // ⑧ 合并幂等：内存版 effect 账本，与真实 `TranscriptStore` 语义一致
  const effects = new Map<string, { kind: string; payload: Record<string, unknown> }>()
  const recordEffect = vi.fn(
    (
      _p: string,
      _t: string,
      e: { effectKey: string; kind: string; payload: Record<string, unknown> },
    ) => {
      if (effects.has(e.effectKey)) return 'duplicate' as const
      effects.set(e.effectKey, { kind: e.kind, payload: e.payload })
      return 'applied' as const
    },
  )
  const getEffect = vi.fn((_p: string, _t: string, key: string) => {
    const entry = effects.get(key)
    return entry ? { ...entry, createdAt: '' } : undefined
  })
  const transcript = { recordEffect, getEffect }

  const deps = {
    git,
    memory,
    transcript,
    notify,
    loadCharter: vi.fn(async () => undefined),
    patchCharter,
    ...(withOptional
      ? { maintenance, resetGatesFile, removeTaskDir, removeTaskBinding, releaseSessions }
      : {}),
  } as unknown as MergeDecisionDeps

  return {
    deps,
    git,
    memory,
    transcript: { recordEffect, getEffect },
    notify,
    maintenance,
    resetGatesFile,
    removeTaskDir,
    removeTaskBinding,
    releaseSessions,
    patchCharter,
  }
}

describe('MD-01 批准：干净合并 → 删 worktree + 结单', () => {
  it('走完整成功链路', async () => {
    const f = makeFakes()
    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
    })

    expect(result).toEqual({ outcome: 'merged', taskClosed: true })

    expect(f.git.probeMerge).toHaveBeenCalledWith(PROJECT, TASK)
    expect(f.git.commitMerge).toHaveBeenCalledWith(PROJECT, TASK)
    expect(f.git.removeWorktree).toHaveBeenCalledWith(PROJECT, TASK)

    // 顺序：先读 transcript 归纳，再关任务
    expect(f.maintenance.onClose).toHaveBeenCalledWith(PROJECT, TASK)
    expect(f.memory.closeTask).toHaveBeenCalledWith({
      projectId: PROJECT,
      taskId: TASK,
      reason: '用户批准合并',
    })

    expect(f.notify.sendText).toHaveBeenCalledWith(
      expect.objectContaining({ sourceId: `merge-approve:${TASK}` }),
    )
    // 成功路径不碰冲突出口
    expect(f.git.abortMerge).not.toHaveBeenCalled()
    expect(f.resetGatesFile).not.toHaveBeenCalled()
  })
})

describe('MD-01b 结单前先释放会话：worktree / 任务目录不被占用', () => {
  it('批准：先释放会话，再删 worktree', async () => {
    const f = makeFakes()
    await handleMergeDecision(f.deps, { projectId: PROJECT, taskId: TASK, action: 'approve' })

    expect(f.releaseSessions).toHaveBeenCalledWith(PROJECT, TASK)
    expect(f.releaseSessions.mock.invocationCallOrder[0]).toBeLessThan(
      f.git.removeWorktree.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    )
  })

  it('驳回：同样先释放会话，再删 worktree 与任务目录', async () => {
    const f = makeFakes()
    await handleMergeDecision(f.deps, { projectId: PROJECT, taskId: TASK, action: 'reject' })

    expect(f.releaseSessions.mock.invocationCallOrder[0]).toBeLessThan(
      f.git.removeWorktree.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    )
    expect(f.removeTaskDir).toHaveBeenCalledWith(PROJECT, TASK)
  })

  it('释放失败不阻断结单：退化成旧行为，由 removeWorktree 报错', async () => {
    const f = makeFakes()
    f.releaseSessions.mockRejectedValueOnce(new Error('disconnect failed'))

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
    })

    expect(result).toEqual({ outcome: 'merged', taskClosed: true })
    expect(f.git.removeWorktree).toHaveBeenCalledWith(PROJECT, TASK)
    expect(f.memory.closeTask).toHaveBeenCalled()
  })
})

describe('MD-01c 结单收尾：先摘活跃任务绑定，最后才删任务目录', () => {
  it('批准：摘绑定排在播报之前', async () => {
    const f = makeFakes()
    await handleMergeDecision(f.deps, { projectId: PROJECT, taskId: TASK, action: 'approve' })

    expect(f.removeTaskBinding).toHaveBeenCalledWith(PROJECT, TASK)
    expect(f.removeTaskBinding.mock.invocationCallOrder[0]).toBeLessThan(
      f.notify.sendText.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    )
  })

  it('驳回：同样摘绑定，且删目录排在播报之后（记账会重建目录）', async () => {
    const f = makeFakes()
    await handleMergeDecision(f.deps, { projectId: PROJECT, taskId: TASK, action: 'reject' })

    expect(f.removeTaskBinding).toHaveBeenCalledWith(PROJECT, TASK)
    expect(f.notify.sendText.mock.invocationCallOrder[0]).toBeLessThan(
      f.removeTaskDir.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    )
  })

  it('驳回：记账之后才删目录（否则 recordEffect 的 openDb 会把目录重建回来）', async () => {
    const f = makeFakes()
    await handleMergeDecision(f.deps, { projectId: PROJECT, taskId: TASK, action: 'reject' })

    expect(f.transcript.recordEffect.mock.invocationCallOrder[0]).toBeLessThan(
      f.removeTaskDir.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    )
  })

  it('重放：上次记账成功但删目录失败 → 重放时补删，不重复播报', async () => {
    const f = makeFakes()
    const input = { projectId: PROJECT, taskId: TASK, action: 'reject' as const }

    await handleMergeDecision(f.deps, input)
    f.removeTaskDir.mockClear()
    f.notify.sendText.mockClear()

    const second = await handleMergeDecision(f.deps, input)

    expect(second).toEqual({ outcome: 'rejected', taskClosed: true })
    expect(f.notify.sendText).not.toHaveBeenCalled()
    expect(f.removeTaskDir).toHaveBeenCalledWith(PROJECT, TASK)
  })
})

describe('MD-02 批准：探时冲突 → 自动修复后重新发卡，不结单', () => {
  it('共享修复可用：不回退工人成果，不调 commitMerge，不删 worktree', async () => {
    const f = makeFakes()
    const settleConflict = vi.fn(async () => ({
      status: 'card' as const,
      message: '已重新发送合并卡片，请再次决定。',
    }))
    f.deps.settleConflict = settleConflict
    f.git.probeMerge.mockResolvedValueOnce({
      status: 'conflict',
      files: ['src/a.ts', 'src/b.ts'],
    })

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
      sourceId: 'om_card_conflict',
      operatorId: 'u_initiator',
    })

    expect(result).toEqual({
      outcome: 'conflict',
      taskClosed: false,
      conflictFiles: ['src/a.ts', 'src/b.ts'],
    })
    expect(settleConflict).toHaveBeenCalledWith({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'card',
      sourceId: 'merge-conflict:om_card_conflict',
      operatorId: 'u_initiator',
      conflictFiles: ['src/a.ts', 'src/b.ts'],
    })
    expect(settleConflict.mock.calls[0]?.[0]).not.toHaveProperty('abortWorker')
    expect(settleConflict.mock.calls[0]?.[0]).not.toHaveProperty('rewindLatestWorker')
    expect(f.git.abortMerge).not.toHaveBeenCalled()
    expect(f.resetGatesFile).not.toHaveBeenCalled()
    expect(f.patchCharter).not.toHaveBeenCalled()
    expect(f.git.commitMerge).not.toHaveBeenCalled()
    expect(f.git.removeWorktree).not.toHaveBeenCalled()
    expect(f.maintenance.onClose).not.toHaveBeenCalled()
    expect(f.memory.closeTask).not.toHaveBeenCalled()
  })

  it('direct 决策不接自动修复：如实返回 conflict，不擅自打回', async () => {
    const f = makeFakes()
    f.git.probeMerge.mockResolvedValueOnce({
      status: 'conflict',
      files: ['src/a.ts', 'src/b.ts'],
    })

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
    })

    expect(result.outcome).toBe('conflict')
    expect(f.git.abortMerge).not.toHaveBeenCalled()
    expect(f.resetGatesFile).not.toHaveBeenCalled()
    expect(f.patchCharter).not.toHaveBeenCalled()
    expect(f.notify.sendText).not.toHaveBeenCalled()
  })

  it('自动修复前先通知冲突清单，并明确还要再次批准', async () => {
    const f = makeFakes()
    f.deps.settleConflict = vi.fn(async () => ({ status: 'card' as const, message: 'ok' }))
    f.git.probeMerge.mockResolvedValueOnce({
      status: 'conflict',
      files: ['src/a.ts', 'src/b.ts'],
    })

    await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
    })

    const text = f.notify.sendText.mock.calls[0]?.[0] as { text: string; sourceId: string }
    expect(text.sourceId).toBe(`merge-conflict-start:${TASK}`)
    expect(text.text).toContain('src/a.ts')
    expect(text.text).toContain('src/b.ts')
    expect(text.text).toContain('合并冲突')
    expect(text.text).toContain('再次决定')
  })

  it('自动修复失败：明确通知未结单，不伪造重新发卡', async () => {
    const f = makeFakes()
    f.deps.settleConflict = vi.fn(async () => ({
      status: 'failed' as const,
      message: '门禁未通过',
    }))
    f.git.probeMerge.mockResolvedValueOnce({ status: 'conflict', files: ['x.ts'] })

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
    })

    expect(result.outcome).toBe('conflict')
    expect(f.memory.closeTask).not.toHaveBeenCalled()
    expect(f.notify.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceId: `merge-conflict-failed:${TASK}`,
        text: expect.stringContaining('门禁未通过'),
      }),
    )
  })
})

describe('MD-03 批准：探时干净但真合撞冲突（竞态）→ 同一自动修复出口', () => {
  it('probe 与 commit 之间的竞态也重新发卡，不自动结单', async () => {
    const f = makeFakes()
    const settleConflict = vi.fn(async () => ({ status: 'card' as const, message: 'ok' }))
    f.deps.settleConflict = settleConflict
    f.git.commitMerge.mockResolvedValueOnce({
      status: 'conflict',
      files: ['src/race.ts'],
    })

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
    })

    expect(result).toEqual({
      outcome: 'conflict',
      taskClosed: false,
      conflictFiles: ['src/race.ts'],
    })
    expect(settleConflict).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'card', conflictFiles: ['src/race.ts'] }),
    )
    expect(f.git.abortMerge).not.toHaveBeenCalled()
    expect(f.resetGatesFile).not.toHaveBeenCalled()
    expect(f.patchCharter).not.toHaveBeenCalled()
    expect(f.git.removeWorktree).not.toHaveBeenCalled()
    expect(f.maintenance.onClose).not.toHaveBeenCalled()
    expect(f.memory.closeTask).not.toHaveBeenCalled()

    const text = f.notify.sendText.mock.calls[0]?.[0] as { text: string }
    expect(text.text).toContain('src/race.ts')
  })
})

describe('MD-04 驳回：不合并，删 worktree + 结单', () => {
  it('走完整驳回链路', async () => {
    const f = makeFakes()
    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'reject',
    })

    expect(result).toEqual({ outcome: 'rejected', taskClosed: true })

    expect(f.git.abortMerge).toHaveBeenCalledWith(PROJECT)
    expect(f.git.removeWorktree).toHaveBeenCalledWith(PROJECT, TASK)
    expect(f.maintenance.onClose).toHaveBeenCalledWith(PROJECT, TASK)
    expect(f.memory.closeTask).toHaveBeenCalledWith({
      projectId: PROJECT,
      taskId: TASK,
      reason: '用户驳回合并',
    })
    expect(f.removeTaskDir).toHaveBeenCalledWith(PROJECT, TASK)

    // 驳回不合并、不重置门禁、不改章程
    expect(f.git.probeMerge).not.toHaveBeenCalled()
    expect(f.git.commitMerge).not.toHaveBeenCalled()
    expect(f.resetGatesFile).not.toHaveBeenCalled()
    expect(f.patchCharter).not.toHaveBeenCalled()

    expect(f.notify.sendText).toHaveBeenCalledWith(
      expect.objectContaining({ sourceId: `merge-reject:${TASK}` }),
    )
  })
})

describe('MD-05 打回：不合并，重置门禁 + 拉回 active', () => {
  it('不结单，等工人重跑', async () => {
    const f = makeFakes()
    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'rework',
    })

    expect(result).toEqual({ outcome: 'rework', taskClosed: false })

    expect(f.git.abortMerge).toHaveBeenCalledWith(PROJECT)
    expect(f.resetGatesFile).toHaveBeenCalledWith(PROJECT, TASK)
    expect(f.patchCharter).toHaveBeenCalledWith(PROJECT, TASK, { phase: 'active' })

    // 打回不结单
    expect(f.git.probeMerge).not.toHaveBeenCalled()
    expect(f.git.commitMerge).not.toHaveBeenCalled()
    expect(f.git.removeWorktree).not.toHaveBeenCalled()
    expect(f.maintenance.onClose).not.toHaveBeenCalled()
    expect(f.memory.closeTask).not.toHaveBeenCalled()

    expect(f.notify.sendText).toHaveBeenCalledWith(
      expect.objectContaining({ sourceId: `merge-rework:${TASK}` }),
    )
  })
})

describe('MD-06 可选依赖缺失时不抛错', () => {
  it('无 maintenance / resetGatesFile / removeTaskDir 也能跑通三个出口', async () => {
    const f = makeFakes({ withOptional: false })

    await expect(
      handleMergeDecision(f.deps, { projectId: PROJECT, taskId: TASK, action: 'approve' }),
    ).resolves.toEqual({ outcome: 'merged', taskClosed: true })

    await expect(
      handleMergeDecision(f.deps, { projectId: PROJECT, taskId: TASK, action: 'reject' }),
    ).resolves.toEqual({ outcome: 'rejected', taskClosed: true })

    await expect(
      handleMergeDecision(f.deps, { projectId: PROJECT, taskId: TASK, action: 'rework' }),
    ).resolves.toEqual({ outcome: 'rework', taskClosed: false })
  })

  it('direct 冲突路径不依赖 resetGatesFile，也不擅自 abort / 改章程', async () => {
    const f = makeFakes({ withOptional: false })
    f.git.probeMerge.mockResolvedValueOnce({ status: 'conflict', files: ['x.ts'] })

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
    })

    expect(result.outcome).toBe('conflict')
    expect(f.git.abortMerge).not.toHaveBeenCalled()
    expect(f.patchCharter).not.toHaveBeenCalled()
    expect(f.resetGatesFile).not.toHaveBeenCalled()
  })
})

describe('MD-07 批准：分支已在基线里（up-to-date）→ 照样结单，不报错', () => {
  it('预演就报 up-to-date：不真合，直接清 worktree + 结单', async () => {
    const f = makeFakes()
    f.git.probeMerge.mockResolvedValueOnce({ status: 'up-to-date' })

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
    })

    expect(result).toEqual({ outcome: 'merged', taskClosed: true })
    // 没东西可合，就不该再发一条 merge 命令
    expect(f.git.commitMerge).not.toHaveBeenCalled()
    expect(f.git.removeWorktree).toHaveBeenCalledWith(PROJECT, TASK)
    expect(f.memory.closeTask).toHaveBeenCalled()
    // 播报要说明「无需再合并」，不能谎称刚合完
    const text = f.notify.sendText.mock.calls[0]?.[0]?.text as string
    expect(text).toContain('已在基线里')
  })

  it('预演干净但提交时 HEAD 没动（并发被抢先合）→ 同样结单', async () => {
    const f = makeFakes()
    f.git.commitMerge.mockResolvedValueOnce({ status: 'up-to-date' })

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
    })

    expect(result).toEqual({ outcome: 'merged', taskClosed: true })
    expect(f.git.removeWorktree).toHaveBeenCalledWith(PROJECT, TASK)
    const text = f.notify.sendText.mock.calls[0]?.[0]?.text as string
    expect(text).toContain('已在基线里')
  })
})

describe('MD-08 同一张卡片重复点击 → 幂等重放，不碰 git', () => {
  it('相同 sourceId + 相同动作第二次只回放结果', async () => {
    const f = makeFakes()
    const input = {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve' as const,
      sourceId: 'om_card_1',
    }

    const first = await handleMergeDecision(f.deps, input)
    const second = await handleMergeDecision(f.deps, input)

    expect(second).toEqual(first)
    // 关键：第二次一次 git 都不许调（worktree 已被删，再调必炸）
    expect(f.git.probeMerge).toHaveBeenCalledTimes(1)
    expect(f.git.commitMerge).toHaveBeenCalledTimes(1)
    expect(f.git.removeWorktree).toHaveBeenCalledTimes(1)
    expect(f.memory.closeTask).toHaveBeenCalledTimes(1)
    expect(f.notify.sendText).toHaveBeenCalledTimes(1)
  })

  it('冲突不是终态：打回后再点批准必须真的再试一次', async () => {
    const f = makeFakes()
    f.git.probeMerge
      .mockResolvedValueOnce({ status: 'conflict', files: ['a.ts'] })
      .mockResolvedValueOnce({ status: 'clean' })
    const input = {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve' as const,
      sourceId: 'om_card_2',
    }

    const first = await handleMergeDecision(f.deps, input)
    expect(first.outcome).toBe('conflict')

    const second = await handleMergeDecision(f.deps, input)
    expect(second).toEqual({ outcome: 'merged', taskClosed: true })
    expect(f.git.commitMerge).toHaveBeenCalledTimes(1)
  })
})

describe('MD-09 只有任务发起人能点合并卡片', () => {
  /** 把 charter 里的发起人塞进 `loadCharter`（fakes 默认返回 undefined = 旧任务） */
  function withInitiator(f: Fakes, userId: string): void {
    ;(f.deps.loadCharter as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      initiator_user_id: userId,
    })
  }

  it('路人点击 → 拒绝、只回一条话、一次 git 都不碰', async () => {
    const f = makeFakes()
    withInitiator(f, 'ou_owner')

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
      sourceId: 'om_card_9',
      operatorId: 'ou_stranger',
    })

    expect(result).toEqual({ outcome: 'denied', taskClosed: false })
    expect(f.git.probeMerge).not.toHaveBeenCalled()
    expect(f.git.commitMerge).not.toHaveBeenCalled()
    expect(f.git.removeWorktree).not.toHaveBeenCalled()
    expect(f.memory.closeTask).not.toHaveBeenCalled()
    const text = f.notify.sendText.mock.calls[0]?.[0]?.text as string
    expect(text).toContain('发起人')
  })

  it('拒绝不是终态：随后发起人本人点同一张卡片仍能真的合并', async () => {
    const f = makeFakes()
    withInitiator(f, 'ou_owner')
    const base = {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve' as const,
      sourceId: 'om_card_10',
    }

    await handleMergeDecision(f.deps, { ...base, operatorId: 'ou_stranger' })

    const result = await handleMergeDecision(f.deps, { ...base, operatorId: 'ou_owner' })
    expect(result).toEqual({ outcome: 'merged', taskClosed: true })
    expect(f.git.commitMerge).toHaveBeenCalledTimes(1)
  })

  it('旧任务没记发起人 → 放行（不误拦）', async () => {
    const f = makeFakes()

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
      operatorId: 'ou_anyone',
    })

    expect(result).toEqual({ outcome: 'merged', taskClosed: true })
  })
})

