/**
 * 记忆维护的触发调度（docs/orchestration.md §11.4）。
 *
 * 顺序写死在这里，不靠调用方自觉；每个入口幂等（水位驱动），失败只降级不中断任务（R7）。
 */

import type { MemoryPort } from './ports.js'

export interface MaintenanceDeps {
  memory: MemoryPort
  /** 记忆降级时的记录点（不发卡片，审计行尾附「（记忆降级）」） */
  onDegraded?: (info: { projectId: string; taskId?: string; error: unknown }) => void
}

export interface MaintenanceScheduler {
  /** 每轮 handoff 之后：rollup → update(三个 L1 桶) → dedup(L1) → dedup(L2) → prune(calibration) */
  afterHandoff(
    projectId: string,
    taskId: string,
    opts?: { triggerSource?: 'task_lifecycle' | 'bootstrap' },
  ): Promise<boolean>
  /** 结单：先补一轮 + reconcile + 硬删失效条目，再由调用方关任务 */
  onClose(projectId: string, taskId: string): Promise<boolean>
  /** 进程启动：扫描补跑 */
  onStartup(projectId: string): Promise<boolean>
}

export function createMaintenanceScheduler(deps: MaintenanceDeps): MaintenanceScheduler {
  const degraded = (projectId: string, taskId: string | undefined, error: unknown): false => {
    deps.onDegraded?.({ projectId, ...(taskId ? { taskId } : {}), error })
    return false
  }

  return {
    async afterHandoff(projectId, taskId, opts) {
      try {
        // 顺序由 MemoryPort 实现（maintenance pipeline）内部固定：
        // rollup → update(calibration) → update(collaboration-preferences) → update(workflow)
        // → dedup(L1) → dedup(L2) → prune(calibration)
        await deps.memory.maintainAfterHandoff(projectId, taskId, opts ?? {})
        return true
      } catch (error) {
        return degraded(projectId, taskId, error)
      }
    },

    async onClose(projectId, taskId) {
      try {
        await deps.memory.maintainOnClose(projectId, taskId)
        return true
      } catch (error) {
        return degraded(projectId, taskId, error)
      }
    },

    async onStartup(projectId) {
      try {
        await deps.memory.maintainOnStartup(projectId)
        return true
      } catch (error) {
        return degraded(projectId, undefined, error)
      }
    },
  }
}
