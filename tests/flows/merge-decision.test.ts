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
import type { TaskSnapshot } from '../../src/flows/worker-report.js'
import type { MemoryEntry } from '../../src/memory/index.js'

const PROJECT = 'proj-md'
const TASK = 'task-md'

interface Fakes {
  deps: MergeDecisionDeps
  git: {
    probeMerge: ReturnType<typeof vi.fn>
    commitMerge: ReturnType<typeof vi.fn>
    commitBaselineChanges: ReturnType<typeof vi.fn>
    discardBaselineChanges: ReturnType<typeof vi.fn>
    abortMerge: ReturnType<typeof vi.fn>
    removeWorktree: ReturnType<typeof vi.fn>
  }
  memory: {
    closeTask: ReturnType<typeof vi.fn>
    listActive: ReturnType<typeof vi.fn>
    commitBatch: ReturnType<typeof vi.fn>
  }
  transcript: {
    recordEffect: ReturnType<typeof vi.fn>
    getEffect: ReturnType<typeof vi.fn>
  }
  notify: {
    sendText: ReturnType<typeof vi.fn>
    sendFailure: ReturnType<typeof vi.fn>
    sendBaselineCard: ReturnType<typeof vi.fn>
  }
  maintenance: { onClose: ReturnType<typeof vi.fn> }
  resetGatesFile: ReturnType<typeof vi.fn>
  removeTaskDir: ReturnType<typeof vi.fn>
  removeTaskAttachments: ReturnType<typeof vi.fn>
  removeTaskBinding: ReturnType<typeof vi.fn>
  releaseSessions: ReturnType<typeof vi.fn>
  patchCharter: ReturnType<typeof vi.fn>
  watermark: {
    read: ReturnType<typeof vi.fn>
    write: ReturnType<typeof vi.fn>
    remove: ReturnType<typeof vi.fn>
  }
  clearTaskChanges: ReturnType<typeof vi.fn>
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
    commitBaselineChanges: vi.fn(async () => true),
    discardBaselineChanges: vi.fn(async () => true),
    abortMerge: vi.fn(async () => undefined),
    removeWorktree: vi.fn(async () => undefined),
  }
  // 默认没有任何 active 记忆条目：驳回普通任务时 `resetBootstrapPosition` 因此不会提交任何 op
  const memory = {
    closeTask: vi.fn(async () => undefined),
    listActive: vi.fn(async () => [] as unknown as MemoryEntry[]),
    commitBatch: vi.fn(async () => ({
      accepted: true as const,
      batchId: 'batch-md',
      appliedCount: 1,
      entries: [] as unknown as MemoryEntry[],
    })),
  }
  /*
   * ⑥ 播报依赖话题绑定：真实 `sendToTask` 靠 binding 定位话题，摘了就发不出去。
   * 让 fake 也这样，任何「先摘绑定再播报」的顺序回归都会当场炸。
   */
  const topicBinding = { present: true }
  const notify = {
    sendText: vi.fn(async () => {
      if (!topicBinding.present) throw new Error('topic binding not found')
      return 'sent' as const
    }),
    // ⑨ 失败可见性：`handleMergeDecision` 统一兜住异常并通知
    sendFailure: vi.fn(async () => undefined),
    // 基线工作区脏时的自助卡片
    sendBaselineCard: vi.fn(async () => undefined),
    // 门禁 `git_diff` 越界时的自助卡片
  }
  const maintenance = {
    onClose: vi.fn(async () => true),
    onReject: vi.fn(async () => true),
  }
  const resetGatesFile = vi.fn(async () => undefined)
  const removeTaskDir = vi.fn(async () => undefined)
  const removeTaskAttachments = vi.fn(async () => undefined)
  const removeTaskBinding = vi.fn(async () => {
    topicBinding.present = false
  })
  const releaseSessions = vi.fn(async () => undefined)
  const patchCharter = vi.fn(async () => undefined)
  const watermark = {
    read: vi.fn(async (): Promise<{ mergedTurnSeq: number } | undefined> => undefined),
    write: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
  }
  const clearTaskChanges = vi.fn(async () => undefined)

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
  const transcript = {
    recordEffect,
    getEffect,
    mergedTurnSeq: vi.fn(() => undefined as number | undefined),
    pruneTurnsAfter: vi.fn(() => ({ turnsDeleted: 0, handoffDeleted: 0 })),
    hasMergedEffect: vi.fn(() => false),
  }

  const deps = {
    git,
    memory,
    transcript,
    notify,
    loadCharter: vi.fn(async () => undefined),
    patchCharter,
    releaseSessions,
    ...(withOptional
      ? {
          maintenance,
          resetGatesFile,
          removeTaskDir,
          removeTaskAttachments,
          removeTaskBinding,
          watermark,
          clearTaskChanges,
        }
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
    removeTaskAttachments,
    removeTaskBinding,
    releaseSessions,
    patchCharter,
    watermark,
    clearTaskChanges,
  }
}

describe('MD-01 批准：干净合并 → 结单但保留 worktree 与临时工作区', () => {
  it('走完整成功链路，不删工作区、不关任务、不摘话题绑定', async () => {
    const f = makeFakes()
    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
    })

    expect(result).toEqual({ outcome: 'merged', taskClosed: true })

    expect(f.git.probeMerge).toHaveBeenCalledWith(PROJECT, TASK)
    expect(f.git.commitMerge).toHaveBeenCalledWith(PROJECT, TASK, expect.any(String))

    // 结单后任务仍可继续对话：worktree、任务目录、话题绑定、章程全部保留
    expect(f.git.removeWorktree).not.toHaveBeenCalled()
    expect(f.releaseSessions).not.toHaveBeenCalled()
    expect(f.memory.closeTask).not.toHaveBeenCalled()
    expect(f.removeTaskBinding).not.toHaveBeenCalled()
    expect(f.removeTaskDir).not.toHaveBeenCalled()
    expect(f.removeTaskAttachments).not.toHaveBeenCalled()

    expect(f.maintenance.onClose).toHaveBeenCalledWith(PROJECT, TASK)
    expect(f.notify.sendText).toHaveBeenCalledWith(
      expect.objectContaining({ sourceId: `merge-approve:${TASK}` }),
    )
    const text = f.notify.sendText.mock.calls[0]?.[0]?.text as string
    expect(text).toBe(
      '[planner] 已合并修改，改动已合并进原始仓库，可以到原始文件夹确认效果了。临时工作区保留，任务仍可继续对话；后续继续在本话题发消息即可。需要彻底清理并结束任务请在面板点「删除」或发 /delete。',
    )
    // 成功路径不碰冲突出口
    expect(f.git.abortMerge).not.toHaveBeenCalled()
    expect(f.resetGatesFile).not.toHaveBeenCalled()
  })

  it('结单后继续改再合并：按卡片来源区分播报键，不会被上一次结单播报去重', async () => {
    const f = makeFakes()
    await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
      sourceId: 'om_card_first',
    })
    await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
      sourceId: 'om_card_second',
    })

    const sourceIds = f.notify.sendText.mock.calls.map(
      (call) => (call[0] as { sourceId?: string }).sourceId,
    )
    expect(sourceIds).toContain('merge-approve:om_card_first')
    expect(sourceIds).toContain('merge-approve:om_card_second')
  })
})

describe('MD-01b 删除前先释放会话：worktree / 任务目录不被占用', () => {
  it('批准：不释放会话、不删 worktree（继续对话要用）', async () => {
    const f = makeFakes()
    await handleMergeDecision(f.deps, { projectId: PROJECT, taskId: TASK, action: 'approve' })

    expect(f.releaseSessions).not.toHaveBeenCalled()
    expect(f.git.removeWorktree).not.toHaveBeenCalled()
  })

  it('删除：先释放会话，再删 worktree 与任务目录', async () => {
    const f = makeFakes()
    await handleMergeDecision(f.deps, { projectId: PROJECT, taskId: TASK, action: 'delete' })

    expect(f.releaseSessions.mock.invocationCallOrder[0]).toBeLessThan(
      f.git.removeWorktree.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    )
    expect(f.removeTaskDir).toHaveBeenCalledWith(PROJECT, TASK)
  })

  it('释放失败不阻断删除：退化成旧行为，由 removeWorktree 报错', async () => {
    const f = makeFakes()
    f.releaseSessions.mockRejectedValueOnce(new Error('disconnect failed'))

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'delete',
    })

    expect(result).toEqual({ outcome: 'deleted', taskClosed: true })
    expect(f.git.removeWorktree).toHaveBeenCalledWith(PROJECT, TASK)
    expect(f.memory.closeTask).toHaveBeenCalled()
  })
})

describe('MD-01c 删除收尾：先播报、再摘活跃任务绑定，最后删任务目录', () => {
  it('批准：不摘话题绑定（任务仍可继续对话）', async () => {
    const f = makeFakes()
    await handleMergeDecision(f.deps, { projectId: PROJECT, taskId: TASK, action: 'approve' })

    expect(f.removeTaskBinding).not.toHaveBeenCalled()
  })

  it('删除：先播报再摘绑定，删目录在播报之后', async () => {
    const f = makeFakes()
    await handleMergeDecision(f.deps, { projectId: PROJECT, taskId: TASK, action: 'delete' })

    expect(f.removeTaskBinding).toHaveBeenCalledWith(PROJECT, TASK)
    expect(f.notify.sendText.mock.invocationCallOrder[0]).toBeLessThan(
      f.removeTaskBinding.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    )
    // 删目录仍在播报之后：本轮记账的 openDb 会把目录重建回来
    expect(f.notify.sendText.mock.invocationCallOrder[0]).toBeLessThan(
      f.removeTaskDir.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    )
  })

  it('播报投递失败不阻断删除：改用 sendFailure 报到人', async () => {
    const f = makeFakes()
    // 绑定已经在别处摘掉（卡片重投 / 连点）：`sendToTask` 必然抛
    f.notify.sendText.mockRejectedValueOnce(new Error('topic binding not found'))

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'delete',
    })

    expect(result).toEqual({ outcome: 'deleted', taskClosed: true })
    expect(f.notify.sendFailure).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: PROJECT, taskId: TASK }),
    )
    expect(f.removeTaskBinding).toHaveBeenCalledWith(PROJECT, TASK)
    expect(f.removeTaskDir).toHaveBeenCalledWith(PROJECT, TASK)
  })

  it('删除：记账之后才删目录（否则 recordEffect 的 openDb 会把目录重建回来）', async () => {
    const f = makeFakes()
    await handleMergeDecision(f.deps, { projectId: PROJECT, taskId: TASK, action: 'delete' })

    expect(f.transcript.recordEffect.mock.invocationCallOrder[0]).toBeLessThan(
      f.removeTaskDir.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    )
  })

  it('重放：上次记账成功但删目录失败 → 重放时补删，不重复播报', async () => {
    const f = makeFakes()
    const input = { projectId: PROJECT, taskId: TASK, action: 'delete' as const }

    await handleMergeDecision(f.deps, input)
    f.removeTaskDir.mockClear()
    f.notify.sendText.mockClear()

    const second = await handleMergeDecision(f.deps, input)

    expect(second).toEqual({ outcome: 'deleted', taskClosed: true })
    expect(f.notify.sendText).not.toHaveBeenCalled()
    expect(f.removeTaskDir).toHaveBeenCalledWith(PROJECT, TASK)
  })

  it('删任务目录失败不把已删除报成失败：结论照旧，留待重放清理', async () => {
    const f = makeFakes()
    f.removeTaskDir.mockRejectedValueOnce(new Error('EBUSY: resource busy or locked'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'delete',
    })

    expect(result).toEqual({ outcome: 'deleted', taskClosed: true })
    expect(f.notify.sendFailure).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

describe('MD-01d 删除清 worktree 失败：只播报目录，不发运行时错误卡', () => {
  const WT = 'D:/repo/.worktrees/PROJECT/TASK'

  it('批准：完全不调用 removeWorktree（即使它会抛错）', async () => {
    const f = makeFakes()
    Object.assign(f.deps, { worktreePathFor: () => WT })
    f.git.removeWorktree.mockRejectedValueOnce(
      new Error('EBUSY: resource busy or locked, rmdir'),
    )

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
    })

    expect(result).toEqual({ outcome: 'merged', taskClosed: true })
    expect(f.git.removeWorktree).not.toHaveBeenCalled()
    expect(f.notify.sendFailure).not.toHaveBeenCalled()
  })

  it('删除：目录被残留进程锁住 → 照样删除、照样删任务目录，播报给出目录', async () => {
    const f = makeFakes()
    Object.assign(f.deps, { worktreePathFor: () => WT })
    f.git.removeWorktree.mockRejectedValueOnce(new Error('permission denied'))

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'delete',
    })

    expect(result).toEqual({ outcome: 'deleted', taskClosed: true })
    expect(f.notify.sendFailure).not.toHaveBeenCalled()
    expect(f.removeTaskDir).toHaveBeenCalledWith(PROJECT, TASK)
    const text = f.notify.sendText.mock.calls[0]?.[0]?.text as string
    expect(text).not.toContain('worktree 已清理')
    expect(text).toContain('临时工作区')
    expect(text).toContain('没能自动删除')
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

  it('自动修复前先通知冲突清单，只发一句话不带目录噪声', async () => {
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
    expect(text.text).toBe(
      '[planner] 合并修改冲突（src/a.ts、src/b.ts）。已启动一轮自动修复；完成后会重新发合并卡片，请等待工人完成。',
    )
  })

  it('自动修复失败：明确通知未结单并给出临时工作区，不伪造重新发卡', async () => {
    const f = makeFakes()
    Object.assign(f.deps, { worktreePathFor: () => 'D:/repo/.worktrees/PROJECT/TASK' })
    f.deps.settleConflict = vi.fn(async () => ({
      status: 'failed' as const,
      message: '修复轮没解决冲突',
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
        text: '[planner] 冲突自动修复未完成：修复轮没解决冲突 修改未合并。请前往临时工作区 `D:/repo/.worktrees/PROJECT/TASK` 手动或让 AI 帮忙修复冲突',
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

describe('MD-04 删除：不合并，删 worktree + 清理工作区 + 结束任务', () => {
  it('走完整删除链路', async () => {
    const f = makeFakes()
    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'delete',
    })

    expect(result).toEqual({ outcome: 'deleted', taskClosed: true })

    expect(f.git.abortMerge).toHaveBeenCalledWith(PROJECT)
    expect(f.git.removeWorktree).toHaveBeenCalledWith(PROJECT, TASK)
    expect(f.maintenance.onReject).toHaveBeenCalledWith(PROJECT, TASK, undefined)
    expect(f.memory.closeTask).toHaveBeenCalledWith({
      projectId: PROJECT,
      taskId: TASK,
      reason: '用户删除任务',
    })
    expect(f.removeTaskDir).toHaveBeenCalledWith(PROJECT, TASK)

    // 删除不合并、不重置门禁、不改章程
    expect(f.git.probeMerge).not.toHaveBeenCalled()
    expect(f.git.commitMerge).not.toHaveBeenCalled()
    expect(f.resetGatesFile).not.toHaveBeenCalled()
    expect(f.patchCharter).not.toHaveBeenCalled()

    expect(f.notify.sendText).toHaveBeenCalledWith(
      expect.objectContaining({ sourceId: `merge-delete:${TASK}` }),
    )
    const text = f.notify.sendText.mock.calls[0]?.[0]?.text as string
    expect(text).toBe(
      '[planner] 已删除任务。临时工作区已清理，任务目录随后清理；任务已彻底结束、无法继续对话。',
    )
  })

  it('旧 /reject 动作仍兼容：走同一套清理，结果仍记 rejected', async () => {
    const f = makeFakes()
    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'reject',
    })

    expect(result).toEqual({ outcome: 'rejected', taskClosed: true })
    expect(f.git.removeWorktree).toHaveBeenCalledWith(PROJECT, TASK)
    expect(f.memory.closeTask).toHaveBeenCalledWith({
      projectId: PROJECT,
      taskId: TASK,
      reason: '用户驳回合并',
    })
    expect(f.removeTaskDir).toHaveBeenCalledWith(PROJECT, TASK)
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
      handleMergeDecision(f.deps, { projectId: PROJECT, taskId: TASK, action: 'delete' }),
    ).resolves.toEqual({ outcome: 'deleted', taskClosed: true })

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

describe('MD-07 批准：分支已在基线里（up-to-date）→ 照样结单，任务保留，不报错', () => {
  it('预演就报 up-to-date：不真合，也不删 worktree，任务保留', async () => {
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
    expect(f.git.removeWorktree).not.toHaveBeenCalled()
    expect(f.memory.closeTask).not.toHaveBeenCalled()
    // 播报要说明「无需再次合并」，且任务可继续对话
    const text = f.notify.sendText.mock.calls[0]?.[0]?.text as string
    expect(text).toBe(
      '[planner] 该任务的改动已并进原始仓库了，无需再次合并。临时工作区已保留，任务仍可继续对话；后续继续在本话题发消息即可。需要彻底清理并结束任务请在面板点「删除」或发 /delete。',
    )
  })

  it('预演干净但提交时 HEAD 没动（并发被抢先合）→ 同样结单并保留任务', async () => {
    const f = makeFakes()
    f.git.commitMerge.mockResolvedValueOnce({ status: 'up-to-date' })

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
    })

    expect(result).toEqual({ outcome: 'merged', taskClosed: true })
    expect(f.git.removeWorktree).not.toHaveBeenCalled()
    const text = f.notify.sendText.mock.calls[0]?.[0]?.text as string
    expect(text).toContain('无需再次合并')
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
    // 关键：第二次一次 git 都不许调，也不重复播报
    expect(f.git.probeMerge).toHaveBeenCalledTimes(1)
    expect(f.git.commitMerge).toHaveBeenCalledTimes(1)
    expect(f.git.removeWorktree).not.toHaveBeenCalled()
    expect(f.memory.closeTask).not.toHaveBeenCalled()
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

/**
 * 「初始化完成」的唯一判据是 L2 `calibration.project-position` 是否 active，与任务状态无关。
 * 这条在初始化对话**中途**就落盘、早于结单，所以驳回只关单会把它留在 active ——
 * 项目从此永久判定已初始化，下一条消息被当成普通任务（真实 bug）。
 */
describe('MD-10 删除初始化任务：本次初始化作废', () => {
  function withBootstrapCharter(f: Fakes): void {
    ;(f.deps.loadCharter as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      bootstrap: true,
    })
  }

  /** 让 `project-position` 真的存在（invalidate 对非 active 条目返回 accepted:false）。 */
  function withPosition(f: Fakes): void {
    f.memory.listActive.mockResolvedValue([
      {
        bucket: 'project-memory',
        entryKey: 'project-position',
        status: 'active',
      } as unknown as MemoryEntry,
    ])
  }

  const deleteInput = {
    projectId: PROJECT,
    taskId: TASK,
    action: 'delete' as const,
    sourceId: 'om_card_20',
  }

  it('删除初始化任务 → 撤销 project-position，下一条消息重新进初始化', async () => {
    const f = makeFakes()
    withBootstrapCharter(f)
    withPosition(f)

    const result = await handleMergeDecision(f.deps, deleteInput)

    expect(result).toEqual({ outcome: 'deleted', taskClosed: true })
    expect(f.memory.listActive).toHaveBeenCalledWith('L1', PROJECT, 'project-memory')
    expect(f.memory.commitBatch).toHaveBeenCalledTimes(1)
    const batch = f.memory.commitBatch.mock.calls[0]?.[0]
    expect(batch).toMatchObject({
      scope: 'L1',
      project_id: PROJECT,
      trigger_source: 'task_close',
      caller: 'flow',
    })
    // 无 source_ref：这是编排层自己的决定，不是某一轮对话的产物
    expect(batch?.ops).toEqual([
      {
        op: 'invalidate',
        bucket: 'project-memory',
        entry_key: 'project-position',
        reason: '初始化任务被用户删除',
      },
    ])
    const text = f.notify.sendText.mock.calls[0]?.[0]?.text as string
    expect(text).toContain('初始化状态已重置')
  })

  it('重置排在删任务之后、播报之前（删完才谈得上撤销）', async () => {
    const f = makeFakes()
    withBootstrapCharter(f)
    withPosition(f)

    await handleMergeDecision(f.deps, deleteInput)

    const closeOrder = f.memory.closeTask.mock.invocationCallOrder[0]
    const resetOrder = f.memory.commitBatch.mock.invocationCallOrder[0]
    const announceOrder = f.notify.sendText.mock.invocationCallOrder[0]
    expect(closeOrder).toBeLessThan(resetOrder)
    expect(resetOrder).toBeLessThan(announceOrder)
  })

  it('删除普通任务 → 完全不碰记忆（不得动项目定位）', async () => {
    const f = makeFakes()
    ;(f.deps.loadCharter as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      initiator_user_id: 'ou_owner',
    })

    const result = await handleMergeDecision(f.deps, { ...deleteInput, sourceId: 'om_card_21' })

    expect(result).toEqual({ outcome: 'deleted', taskClosed: true })
    expect(f.memory.listActive).not.toHaveBeenCalled()
    expect(f.memory.commitBatch).not.toHaveBeenCalled()
    const text = f.notify.sendText.mock.calls[0]?.[0]?.text as string
    expect(text).not.toContain('初始化状态已重置')
  })

  it('初始化任务但 project-position 已不在 → 不提交空批次、照常删除', async () => {
    const f = makeFakes()
    withBootstrapCharter(f)

    const result = await handleMergeDecision(f.deps, { ...deleteInput, sourceId: 'om_card_22' })

    expect(result).toEqual({ outcome: 'deleted', taskClosed: true })
    expect(f.memory.commitBatch).not.toHaveBeenCalled()
    const text = f.notify.sendText.mock.calls[0]?.[0]?.text as string
    expect(text).not.toContain('初始化状态已重置')
  })

  it('撤销失败 → 报到人，但删除结论不被改写', async () => {
    const f = makeFakes()
    withBootstrapCharter(f)
    withPosition(f)
    f.memory.commitBatch.mockRejectedValueOnce(new Error('db locked'))

    const result = await handleMergeDecision(f.deps, { ...deleteInput, sourceId: 'om_card_23' })

    expect(result).toEqual({ outcome: 'deleted', taskClosed: true })
    expect(f.notify.sendFailure).toHaveBeenCalledTimes(1)
    expect(f.notify.sendFailure.mock.calls[0]?.[0]?.scene).toContain('重置初始化状态')
    const text = f.notify.sendText.mock.calls[0]?.[0]?.text as string
    expect(text).not.toContain('初始化状态已重置')
  })

  it('撤销失败且报到人也失败 → 仍静默删除，不抛错', async () => {
    const f = makeFakes()
    withBootstrapCharter(f)
    withPosition(f)
    f.memory.commitBatch.mockRejectedValueOnce(new Error('db locked'))
    f.notify.sendFailure.mockRejectedValueOnce(new Error('topic binding not found'))

    const result = await handleMergeDecision(f.deps, { ...deleteInput, sourceId: 'om_card_24' })

    expect(result).toEqual({ outcome: 'deleted', taskClosed: true })
  })
})

describe('MD-11 基线工作区脏：发自助卡（提交 / 丢弃后合并）', () => {
  const blockedProbe = {
    status: 'blocked' as const,
    files: ['README.md'],
    detail: 'error: Your local changes to the following files would be overwritten by merge',
  }

  it('批准遇 blocked → 发基线卡，不结单、不记账（处理完还能再点）', async () => {
    const f = makeFakes()
    f.git.probeMerge.mockResolvedValue(blockedProbe)
    const input = {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve' as const,
      sourceId: 'om_card_b1',
    }

    const result = await handleMergeDecision(f.deps, input)

    expect(result).toEqual({ outcome: 'blocked', taskClosed: false })
    expect(f.notify.sendBaselineCard).toHaveBeenCalledWith({
      projectId: PROJECT,
      taskId: TASK,
      files: ['README.md'],
      detail: blockedProbe.detail,
    })
    expect(f.notify.sendFailure).not.toHaveBeenCalled()
    expect(f.git.commitMerge).not.toHaveBeenCalled()
    expect(f.maintenance.onClose).not.toHaveBeenCalled()
    expect(f.transcript.recordEffect).not.toHaveBeenCalled()

    // 同一张卡片的同一次点击不得被当成已完成：用户处理完基线必须能再走一遍
    const again = await handleMergeDecision(f.deps, input)
    expect(again).toEqual({ outcome: 'blocked', taskClosed: false })
  })

  it('「提交基线改动并合并」→ 先提交再合并结单', async () => {
    const f = makeFakes()
    // 基线提交后探针干净 → 直接合并
    f.git.probeMerge.mockResolvedValue({ status: 'clean' as const })

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'commit-baseline',
      sourceId: 'om_card_b2',
    })

    expect(f.git.commitBaselineChanges).toHaveBeenCalledWith(PROJECT, expect.stringContaining(TASK))
    expect(result).toEqual({ outcome: 'merged', taskClosed: true })
    expect(f.git.commitMerge).toHaveBeenCalledWith(PROJECT, TASK, expect.any(String))
    const text = f.notify.sendText.mock.calls[0]?.[0]?.text as string
    expect(text).toContain('已把基线工作区的改动提交到基线')
  })

  it('用户自己处理过（工作区已干净）→ 点同一个按钮直接合并，不报错', async () => {
    const f = makeFakes()
    f.git.commitBaselineChanges.mockResolvedValueOnce(false)

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'commit-baseline',
      sourceId: 'om_card_b3',
    })

    expect(result).toEqual({ outcome: 'merged', taskClosed: true })
    const text = f.notify.sendText.mock.calls[0]?.[0]?.text as string
    expect(text).toContain('已经是干净的')
  })

  it('「丢弃基线改动并合并」→ 丢弃后合并结单', async () => {
    const f = makeFakes()

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'discard-baseline',
      sourceId: 'om_card_b4',
    })

    expect(f.git.discardBaselineChanges).toHaveBeenCalledWith(PROJECT)
    expect(result).toEqual({ outcome: 'merged', taskClosed: true })
    const text = f.notify.sendText.mock.calls[0]?.[0]?.text as string
    expect(text).toContain('已丢弃基线工作区的未提交改动')
  })

  it('处理完基线仍被挡（例如未跟踪文件）→ 再发一次基线卡，不结单', async () => {
    const f = makeFakes()
    f.git.discardBaselineChanges.mockResolvedValueOnce(false)
    f.git.probeMerge.mockResolvedValueOnce(blockedProbe)

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'discard-baseline',
      sourceId: 'om_card_b5',
    })

    expect(result).toEqual({ outcome: 'blocked', taskClosed: false })
    expect(f.notify.sendBaselineCard).toHaveBeenCalledTimes(1)
  })
})

/**
 * 结单 / 打回都是人工介入点：结论不能沉在话题里没人看。
 * 收件人优先级 = 点卡片的人 → 建单时记下的发起人 → 都没有则不 @（不猜）。
 */
describe('MD-12 结单与打回播报 @ 用户', () => {
  it('批准结单：@ 操作人，并提示可以去实际仓库确认', async () => {
    const f = makeFakes()

    await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
      sourceId: 'om_card_m12',
      operatorId: 'ou_owner',
    })

    const sent = f.notify.sendText.mock.calls[0]?.[0] as {
      mention?: { userId: string }
      text: string
    }
    expect(sent.mention).toEqual({ userId: 'ou_owner' })
    expect(sent.text).toContain('可以到原始文件夹确认效果')
  })

  it('调用方没带操作人 → 退到章程里的发起人', async () => {
    const f = makeFakes()
    ;(f.deps.loadCharter as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      initiator_user_id: 'ou_initiator',
    })

    await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
      sourceId: 'om_card_m13',
    })

    const sent = f.notify.sendText.mock.calls[0]?.[0] as { mention?: { userId: string } }
    expect(sent.mention).toEqual({ userId: 'ou_initiator' })
  })

  it('旧任务既没操作人也没发起人 → 不带 mention，保持旧投递', async () => {
    const f = makeFakes()

    await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
      sourceId: 'om_card_m14',
    })

    const sent = f.notify.sendText.mock.calls[0]?.[0] as { mention?: unknown }
    expect(sent.mention).toBeUndefined()
  })

  it('删除任务：同样 @ 操作人', async () => {
    const f = makeFakes()

    await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'delete',
      sourceId: 'om_card_m15',
      operatorId: 'ou_owner',
    })

    const deleteCall = f.notify.sendText.mock.calls.find(
      (call) => (call[0] as { sourceId: string }).sourceId === `merge-delete:${TASK}`,
    )
    expect(deleteCall?.[0]).toMatchObject({ mention: { userId: 'ou_owner' } })
  })

  it('打回：先播报一声并 @ 用户（不结单，随后等工人返工）', async () => {
    const f = makeFakes()

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'rework',
      sourceId: 'om_card_m16',
      operatorId: 'ou_owner',
    })

    expect(result).toEqual({ outcome: 'rework', taskClosed: false })
    const ack = f.notify.sendText.mock.calls.find(
      (call) => (call[0] as { sourceId: string }).sourceId === 'merge-rework:om_card_m16',
    )
    expect(ack?.[0]).toMatchObject({ mention: { userId: 'ou_owner' } })
    expect((ack?.[0] as { text: string }).text).toContain('已打回返工')
  })
})

describe('MD-12 合并提交信息用任务标题与已完成事项（2026-12-07）', () => {
  function snapshot(): TaskSnapshot {
    return {
      charter: {} as TaskSnapshot['charter'],
      taskTitle: '修复登录超时',
      taskBody: '让登录在 30 秒内完成',
      workflow: [],
      memoryText: '',
    }
  }

  it('标题作 subject、done 作正文、任务 ID 收尾', async () => {
    const f = makeFakes()
    f.deps.loadSnapshot = vi.fn(async () => snapshot())
    const remove = vi.fn(async () => undefined)
    f.deps.progress = {
      read: async () => ({ done: ['补了超时重试', '更新了超时配置'], todos: ['还差文档'] }),
      write: async () => undefined,
      remove,
    }

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
    })

    expect(result).toEqual({ outcome: 'merged', taskClosed: true })
    const message = f.git.commitMerge.mock.calls[0]?.[2] as string
    expect(message.split('\n')[0]).toBe('合并：修复登录超时')
    expect(message).toContain('- 补了超时重试')
    expect(message).toContain('- 更新了超时配置')
    expect(message).toContain(`任务：${TASK}`)
    // 未完成事项不属于「这次合并带进去了什么」
    expect(message).not.toContain('还差文档')
    // 结单保留任务，progress.json 不删；写提交信息时照常能读
    expect(remove).not.toHaveBeenCalled()
  })

  it('调用方已拼好 commitMessage 时直接透传，不再读快照', async () => {
    const f = makeFakes()
    const loadSnapshot = vi.fn(async () => snapshot())
    f.deps.loadSnapshot = loadSnapshot

    await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
      sourceId: 'om_card_m17',
      commitMessage: '合并：预先拼好的信息',
    })

    expect(f.git.commitMerge).toHaveBeenCalledWith(PROJECT, TASK, '合并：预先拼好的信息')
    expect(loadSnapshot).not.toHaveBeenCalled()
  })
})

/**
 * 合并水位（`watermark.json`）：解决「一 delete 就全没了」。
 *
 * - 合并成功 → 写水位（当时任务走到第几轮）；
 * - 删除结单 → 有水位只裁掉水位之后的轮次，水位以下与记忆保留；
 * - 没有水位（从没合并过）→ 维持旧行为：删整个任务目录。
 */
describe('MD-13 合并水位：合并打水位，删除按水位裁剪', () => {
  it('批准合并成功 → 写入水位（mergedTurnSeq 取自 transcript）', async () => {
    const f = makeFakes()
    ;(f.deps.transcript as unknown as { mergedTurnSeq: ReturnType<typeof vi.fn> }).mergedTurnSeq =
      vi.fn(() => 7)

    await handleMergeDecision(f.deps, { projectId: PROJECT, taskId: TASK, action: 'approve' })

    expect(f.watermark.write).toHaveBeenCalledWith(PROJECT, TASK, { mergedTurnSeq: 7 })
  })

  it('批准合并但取不到轮次 → 不写水位（下次删除按无水位全删），不报错', async () => {
    const f = makeFakes()

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
    })

    expect(result).toEqual({ outcome: 'merged', taskClosed: true })
    expect(f.watermark.write).not.toHaveBeenCalled()
  })

  it('写水位失败只降级：合并结论不变、照常播报', async () => {
    const f = makeFakes()
    ;(f.deps.transcript as unknown as { mergedTurnSeq: ReturnType<typeof vi.fn> }).mergedTurnSeq =
      vi.fn(() => 7)
    f.watermark.write.mockRejectedValueOnce(new Error('EACCES'))

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
    })

    expect(result).toEqual({ outcome: 'merged', taskClosed: true })
    expect(f.notify.sendText).toHaveBeenCalled()
  })

  it('删除且有水位 → 只裁掉水位之后的轮次，不删任务目录，不删 progress', async () => {
    const f = makeFakes()
    f.watermark.read.mockResolvedValue({ mergedTurnSeq: 7 })
    const remove = vi.fn(async () => undefined)
    f.deps.progress = { read: async () => ({ done: [], todos: [] }), write: async () => undefined, remove }

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'delete',
    })

    expect(result).toEqual({ outcome: 'deleted', taskClosed: true })
    expect(
      (f.deps.transcript as unknown as { pruneTurnsAfter: ReturnType<typeof vi.fn> })
        .pruneTurnsAfter,
    ).toHaveBeenCalledWith(PROJECT, TASK, 7)
    // 水位以下要保留：目录整删就白搭
    expect(f.removeTaskDir).not.toHaveBeenCalled()
    expect(remove).not.toHaveBeenCalled()
    // 累积态 progress 整体清空（无轮次粒度）
    expect(f.clearTaskChanges).toHaveBeenCalledWith(PROJECT, TASK)
    // 回退只退水位之后：watermark 透传给 maintenance.onReject
    expect(
      (f.deps.maintenance as unknown as { onReject?: ReturnType<typeof vi.fn> }).onReject,
    ).toHaveBeenCalledWith(PROJECT, TASK, 7)
  })

  it('删除且无水位（从没合并过）→ 维持旧行为：删整个任务目录', async () => {
    const f = makeFakes()

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'delete',
    })

    expect(result).toEqual({ outcome: 'deleted', taskClosed: true })
    expect(f.removeTaskDir).toHaveBeenCalledWith(PROJECT, TASK)
    expect(f.clearTaskChanges).not.toHaveBeenCalled()
  })

  it('有水位删除的播报说明「水位之前保留」', async () => {
    const f = makeFakes()
    f.watermark.read.mockResolvedValue({ mergedTurnSeq: 7 })

    await handleMergeDecision(f.deps, { projectId: PROJECT, taskId: TASK, action: 'delete' })

    const text = f.notify.sendText.mock.calls[0]?.[0]?.text as string
    expect(text).toContain('第 7 轮')
    expect(text).toContain('保留')
  })

  it('初始化任务已合并（有水位）：删除时不重置 project-position，保留初始化状态', async () => {
    const f = makeFakes()
    f.watermark.read.mockResolvedValue({ mergedTurnSeq: 7 })
    ;(f.deps.loadCharter as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      bootstrap: true,
    })
    f.memory.listActive.mockResolvedValue([
      { id: 'pos', entryKey: 'project-position', sourceRefs: [] },
    ] as unknown as MemoryEntry[])

    await handleMergeDecision(f.deps, { projectId: PROJECT, taskId: TASK, action: 'delete' })

    expect(f.memory.commitBatch).not.toHaveBeenCalled()
    const text = f.notify.sendText.mock.calls[0]?.[0]?.text as string
    expect(text).not.toContain('初始化状态已重置')
    expect(text).toContain('第 7 轮')
  })
})

