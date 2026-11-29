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
  outcome: 'merged' | 'rejected' | 'rework'
  taskClosed: boolean
}

export async function handleMergeDecision(
  deps: MergeDecisionDeps,
  input: MergeDecisionInput,
): Promise<MergeDecisionResult> {
  switch (input.action) {
    case 'approve': {
      await deps.git.commitMerge(input.projectId, input.taskId)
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
      await deps.notify.sendText({
        projectId: input.projectId,
        taskId: input.taskId,
        sourceId: `merge-reject:${input.taskId}`,
        text: '[planner] 已驳回，worktree 已清理，任务结单。',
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
        text: '[planner] 已打回，任务回到 active，worktree 保留。',
      })
      return { outcome: 'rework', taskClosed: false }
    }
  }
}
