/**
 * 清扫过期死 worktree（`docs/framework.md` §4.6）。
 *
 * `flows/merge-decision.ts` 的 `cleanupWorktree` 删不掉时只告警、留待人工处理：
 * 残留进程占着目录（工人起在别的端口的 dev server、`Start-Process -WorkingDirectory`
 * 这类命令行里不含路径的进程）。等它自己退干净，目录就永远躺在那儿。
 *
 * 这里在「结单 / 进程启动 / 面板手动刷新」时顺手扫一遍 `.worktrees/`，把已经
 * 结单（或驳回）却还留着的目录再删一次。**尽力而为**：删不掉就下次再试，
 * 不影响任何业务结论。
 *
 * 判据三条同时成立才动手：
 * 1. 项目在已知清单里 —— 未知项目目录一律跳过（宁漏不误删）；
 * 2. `taskId` 不在该项目 `active-tasks` 的 active 条目里（结单/驳回后条目已
 *    invalidate + purge，所以「查不到」就是死亡信号）；
 * 3. 目录 mtime 距今超过 `minAgeMs`（默认 12h）—— 建单是**先建 worktree、
 *    后写 `active-tasks`**（`inbound.ts`），没有年龄门槛会误删刚创建的任务。
 *
 * 单飞：同一时刻只允许一个扫描在跑，后来的调用直接丢弃 —— 连点两下、或 a
 * 结单后 0.1 秒 b 也结单，都只跑一轮。漏掉的死目录下次结单/启动/刷新再收。
 */

import { readdir, rmdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

/** 目录 mtime 距今多久才允许判死（默认 12h，躲开「先建 worktree 后写记录」的竞态） */
export const DEAD_WORKTREE_MIN_AGE_MS = 12 * 60 * 60 * 1000

export interface SweepResult {
  /** 成功删除的 `projectId/taskId` */
  removed: string[]
  /** 判死但太新、留待下次的条数 */
  skipped: number
  /** 尝试删除但失败的条数 */
  failed: number
}

export interface DeadWorktreeSweeperDeps {
  /** `.worktrees/` 绝对路径 */
  worktreeRoot: string
  /** 当前已知项目 id（每次扫描现取，避免装配期还没填满） */
  projectIds: () => readonly string[]
  /** 该项目 `active-tasks` 里仍然活跃的 taskId */
  listActiveTaskIds: (projectId: string) => Promise<readonly string[]>
  /** 与结单清理同一个实现（含杀占用进程 + 退避重试 + prune） */
  removeWorktree: (projectId: string, taskId: string) => Promise<void>
  minAgeMs?: number
  /** 注入时钟便于测试 */
  now?: () => number
  /** 单条清理失败时的记录点；缺省 `console.warn` */
  onError?: (info: { projectId: string; taskId: string; error: unknown }) => void
}

export interface DeadWorktreeSweeper {
  /** 跑一轮（可 await，便于测试）；已在跑时返回空结果 */
  sweep(): Promise<SweepResult>
  /** 点火即忘；已有扫描在跑时直接丢弃本次请求 */
  schedule(): void
}

export function createDeadWorktreeSweeper(
  deps: DeadWorktreeSweeperDeps,
): DeadWorktreeSweeper {
  const minAgeMs = deps.minAgeMs ?? DEAD_WORKTREE_MIN_AGE_MS
  const now = deps.now ?? Date.now
  const warn =
    deps.onError ??
    ((info: { projectId: string; taskId: string; error: unknown }) => {
      console.warn(
        `[worktree-sweep] 删除失败（下次再试）${info.projectId}/${info.taskId}: ${
          info.error instanceof Error ? info.error.message : String(info.error)
        }`,
      )
    })
  let running = false

  const sweep = async (): Promise<SweepResult> => {
    if (running) return { removed: [], skipped: 0, failed: 0 }
    running = true
    const result: SweepResult = { removed: [], skipped: 0, failed: 0 }
    try {
      for (const projectId of deps.projectIds()) {
        const projectRoot = join(deps.worktreeRoot, projectId)
        const dirents = await readdir(projectRoot, { withFileTypes: true }).catch(() => [])
        if (dirents.length === 0) continue
        const active = new Set(
          await deps.listActiveTaskIds(projectId).catch(() => [] as readonly string[]),
        )
        for (const dirent of dirents) {
          if (!dirent.isDirectory()) continue
          const taskId = dirent.name
          if (active.has(taskId)) continue
          const dir = join(projectRoot, taskId)
          const mtimeMs = await stat(dir).then((s) => s.mtimeMs).catch(() => undefined)
          // 目录在两次 readdir 之间被别的路径删掉 -> 没东西可清
          if (mtimeMs === undefined) continue
          if (now() - mtimeMs < minAgeMs) {
            result.skipped++
            continue
          }
          try {
            await deps.removeWorktree(projectId, taskId)
            result.removed.push(`${projectId}/${taskId}`)
          } catch (error) {
            result.failed++
            warn({ projectId, taskId, error })
          }
        }
        // 清空后的项目目录本身没有意义；删不掉也无所谓（下次还有目录项要扫）
        const remaining = await readdir(projectRoot).catch(() => ['x'])
        if (remaining.length === 0) await rmdir(projectRoot).catch(() => undefined)
      }
      return result
    } finally {
      running = false
    }
  }

  return {
    sweep,
    schedule() {
      if (running) return
      void sweep().catch(() => undefined)
    },
  }
}
