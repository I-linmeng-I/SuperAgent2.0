/**
 * 合并卡片的三个出口（docs/orchestration.md §9.3 R5、§7.1）。
 *
 * 批准 / 驳回 / 打回。所有 git 动作经 `GitPort`，不在这里拼命令。
 */

import type { MergeAction } from '../domain/ports.js'
import type { ActiveTaskExtra } from '../memory/index.js'
import type { GitPort, MemoryPort, TranscriptPort } from './ports.js'
import type { Notifier } from './notify.js'

export interface MergeDecisionDeps {
  git: GitPort
  memory: MemoryPort
  transcript: TranscriptPort
  notify: Notifier
  /**
   * 结单前的记忆兼底（memory.md §7.1 #2/#3）：先补最后几轮归纳 + reconcile，再关任务。
   *
   * 可选：缺省时只关任务，记忆靠下次启动的 #6 收敛。
   */
  maintenance?: { onClose(projectId: string, taskId: string): Promise<boolean> }
  /** 打回（rework）时重建空 `gates.json`，让工人重写门禁 */
  resetGatesFile?: (projectId: string, taskId: string) => Promise<void>
  /**
   * 驳回（reject）时删整个任务目录 `data/projects/<pid>/<tid>/`。
   *
   * 含 `raw_turn.db` / `checklist.md` / `attachfile/` / `flow_effects` —— 任务已作废，
   * 不留残骸。可选：缺省时只删 worktree（与旧行为一致）。
   */
  removeTaskDir?: (projectId: string, taskId: string) => Promise<void>
  loadCharter: (projectId: string, taskId: string) => Promise<ActiveTaskExtra | undefined>
  /** 打回后把任务推回 active 的补丁提交（`flows/` 独占字段） */
  patchCharter: (
    projectId: string,
    taskId: string,
    patch: Partial<ActiveTaskExtra>,
  ) => Promise<void>
}

export interface MergeDecisionInput {
  projectId: string
  taskId: string
  action: MergeAction
}

export interface MergeDecisionResult {
  outcome: 'merged' | 'rejected' | 'rework' | 'conflict'
  taskClosed: boolean
  /** 冲突时带回的冲突文件清单，供上层补进卡片/通知 */
  conflictFiles?: string[]
}

/**
 * 合并冲突的统一出口：不结单、不删 worktree，把任务推回 active 让工人自己解决。
 *
 * 两处会走到这里 —— 预演时就冲突、以及预演干净但原子合并因并发而冲突。
 * 只写一次，避免两份逻辑漂移。
 */
async function reworkForConflict(
  deps: MergeDecisionDeps,
  input: MergeDecisionInput,
  files: string[],
): Promise<MergeDecisionResult> {
  await deps.git.abortMerge(input.projectId)
  await deps.resetGatesFile?.(input.projectId, input.taskId)
  await deps.patchCharter(input.projectId, input.taskId, { phase: 'active' })
  await deps.notify.sendText({
    projectId: input.projectId,
    taskId: input.taskId,
    sourceId: `merge-conflict:${input.taskId}`,
    text: `[planner] 合并冲突（${files.join('、') || '未列出文件'}），已打回任务：请在 worktree 解决冲突后重跑门禁再提交。`,
  })
  return { outcome: 'conflict', taskClosed: false, conflictFiles: files }
}

export async function handleMergeDecision(
  deps: MergeDecisionDeps,
  input: MergeDecisionInput,
): Promise<MergeDecisionResult> {
  switch (input.action) {
    case 'approve': {
      // 先探一次：干净才真正提交。冲突直接打回，不赌运气。
      const probe = await deps.git.probeMerge(input.projectId, input.taskId)
      if (probe.status === 'conflict') {
        return reworkForConflict(deps, input, probe.files)
      }
      // 探时干净 → 原子合并。并发下仍可能冲突（别人先合了），兜底同样打回。
      const merged = await deps.git.commitMerge(input.projectId, input.taskId)
      if (merged.status === 'conflict') {
        return reworkForConflict(deps, input, merged.files)
      }
      await deps.git.removeWorktree(input.projectId, input.taskId)
      // 顺序不可颠倒：先补归纳（读 transcript），再关任务
      await deps.maintenance?.onClose(input.projectId, input.taskId)
      await deps.memory.closeTask({
        projectId: input.projectId,
        taskId: input.taskId,
        reason: '用户批准合并',
      })
      await deps.notify.sendText({
        projectId: input.projectId,
        taskId: input.taskId,
        sourceId: `merge-approve:${input.taskId}`,
        text: '[planner] 已合并并清理 worktree，任务结单。',
      })
      return { outcome: 'merged', taskClosed: true }
    }

    case 'reject': {
      await deps.git.abortMerge(input.projectId)
      await deps.git.removeWorktree(input.projectId, input.taskId)
      await deps.maintenance?.onClose(input.projectId, input.taskId)
      await deps.memory.closeTask({
        projectId: input.projectId,
        taskId: input.taskId,
        reason: '用户驳回合并',
      })
      // 顺序不可颠倒：先关任务（记忆层还读得到目录），再删整个任务目录
      await deps.removeTaskDir?.(input.projectId, input.taskId)
      await deps.notify.sendText({
        projectId: input.projectId,
        taskId: input.taskId,
        sourceId: `merge-reject:${input.taskId}`,
        text: '[planner] 已驳回，worktree 与任务目录已清理，任务结单。',
      })
      return { outcome: 'rejected', taskClosed: true }
    }

    case 'rework': {
      await deps.git.abortMerge(input.projectId)
      // 打回后门禁重新交还给工人：空文件让他重新提（不写也无所谓，就是无门禁）
      await deps.resetGatesFile?.(input.projectId, input.taskId)
      await deps.patchCharter(input.projectId, input.taskId, { phase: 'active' })
      await deps.notify.sendText({
        projectId: input.projectId,
        taskId: input.taskId,
        sourceId: `merge-rework:${input.taskId}`,
        text: '[planner] 已打回，任务回到 active，请等待后续任务。',
      })
      return { outcome: 'rework', taskClosed: false }
    }
  }
}
