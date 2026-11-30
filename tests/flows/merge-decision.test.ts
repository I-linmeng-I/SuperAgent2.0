/**
 * 合并卡片的三个出口（docs/orchestration.md §9.3 R5、§7.1）。
 *
 * 核心不变量：
 * - **批准**：先探合并，干净才真合；任一步冲突 → 打回工人（不结单、不删 worktree）；
 * - **驳回**：不合并，直接删 worktree + 结单；
 * - **打回**：不合并，重置门禁 + 把任务拉回 active，等工人重跑。
 *
 * 冲突分支必须走统一出口（`reworkForConflict`），两处触发点（探时冲突 / 真合时冲突）
 * 行为必须完全一致 —— 否则竞态下会漏掉 `abortMerge` 或漏掉通知。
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
  notify: { sendText: ReturnType<typeof vi.fn> }
  maintenance: { onClose: ReturnType<typeof vi.fn> }
  resetGatesFile: ReturnType<typeof vi.fn>
  removeTaskDir: ReturnType<typeof vi.fn>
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
  const notify = { sendText: vi.fn(async () => 'sent' as const) }
  const maintenance = { onClose: vi.fn(async () => true) }
  const resetGatesFile = vi.fn(async () => undefined)
  const removeTaskDir = vi.fn(async () => undefined)
  const patchCharter = vi.fn(async () => undefined)

  const deps = {
    git,
    memory,
    transcript: {},
    notify,
    loadCharter: vi.fn(async () => undefined),
    patchCharter,
    ...(withOptional
      ? { maintenance, resetGatesFile, removeTaskDir }
      : {}),
  } as unknown as MergeDecisionDeps

  return {
    deps,
    git,
    memory,
    notify,
    maintenance,
    resetGatesFile,
    removeTaskDir,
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

describe('MD-02 批准：探时冲突 → 打回，不结单', () => {
  it('不调 commitMerge，不删 worktree', async () => {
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

    expect(result).toEqual({
      outcome: 'conflict',
      taskClosed: false,
      conflictFiles: ['src/a.ts', 'src/b.ts'],
    })

    expect(f.git.abortMerge).toHaveBeenCalledWith(PROJECT)
    expect(f.resetGatesFile).toHaveBeenCalledWith(PROJECT, TASK)
    expect(f.patchCharter).toHaveBeenCalledWith(PROJECT, TASK, { phase: 'active' })

    // 打回不结单：不碰这几项
    expect(f.git.commitMerge).not.toHaveBeenCalled()
    expect(f.git.removeWorktree).not.toHaveBeenCalled()
    expect(f.maintenance.onClose).not.toHaveBeenCalled()
    expect(f.memory.closeTask).not.toHaveBeenCalled()
  })

  it('通知里带上冲突文件清单', async () => {
    const f = makeFakes()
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
    expect(text.sourceId).toBe(`merge-conflict:${TASK}`)
    expect(text.text).toContain('src/a.ts')
    expect(text.text).toContain('src/b.ts')
    expect(text.text).toContain('合并冲突')
  })
})

describe('MD-03 批准：探时干净但真合撞冲突（竞态）→ 同样打回', () => {
  it('与探时冲突的行为完全一致', async () => {
    const f = makeFakes()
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

    expect(f.git.abortMerge).toHaveBeenCalledWith(PROJECT)
    expect(f.resetGatesFile).toHaveBeenCalledWith(PROJECT, TASK)
    expect(f.patchCharter).toHaveBeenCalledWith(PROJECT, TASK, { phase: 'active' })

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

  it('冲突路径在无 resetGatesFile 时仍然打回', async () => {
    const f = makeFakes({ withOptional: false })
    f.git.probeMerge.mockResolvedValueOnce({ status: 'conflict', files: ['x.ts'] })

    const result = await handleMergeDecision(f.deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
    })

    expect(result.outcome).toBe('conflict')
    expect(f.git.abortMerge).toHaveBeenCalledWith(PROJECT)
    expect(f.patchCharter).toHaveBeenCalledWith(PROJECT, TASK, { phase: 'active' })
  })
})
