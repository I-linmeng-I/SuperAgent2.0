/**
 * 进程级单写者异步队列（仿 Hindsight，docs/memory-v2-draft.md §4.0）。
 *
 * - 主线程只调用 `enqueue` 立刻返回，不等待 LLM；
 * - 后台串行消费队列，同一时刻全进程只有一个写者动长期记忆库，零并发写冲突；
 * - 同 `(projectId, taskId)` 的排队 `consolidate` 任务自动合并去重（水位驱动不漏轮次）；
 * - 结单/退出时可调用 `drain(timeoutMs)` 等待队列清空。
 */

import type { MemoryBucket, MemoryScope, MemoryTriggerSource } from './types.js'

export type MemoryQueueJob =
  | {
      kind: 'consolidate'
      projectId: string
      taskId: string
      triggerSource?: Extract<
        MemoryTriggerSource,
        'task_lifecycle' | 'task_close' | 'manual' | 'bootstrap'
      >
      includeWorkflow?: boolean
    }
  | {
      kind: 'close'
      projectId: string
      taskId: string
    }
  | {
      kind: 'startup'
      projectId: string
      taskIds: readonly string[]
    }
  | {
      kind: 'compact'
      scope: MemoryScope
      projectId?: string
      bucket: Exclude<MemoryBucket, 'active-tasks' | 'workflow'>
      force?: boolean
    }

export class MemoryWorkerQueue {
  private readonly queue: Array<{
    key: string
    job: MemoryQueueJob
    resolve: () => void
  }> = []
  private running = false
  private idleWaiters: Array<() => void> = []

  constructor(
    private readonly executor: (job: MemoryQueueJob) => Promise<void>,
    private readonly onError?: (job: MemoryQueueJob, err: unknown) => void,
  ) {}

  private jobKey(job: MemoryQueueJob): string {
    switch (job.kind) {
      case 'consolidate':
        return `consolidate:${job.projectId}:${job.taskId}`
      case 'close':
        return `close:${job.projectId}:${job.taskId}`
      case 'startup':
        return `startup:${job.projectId}`
      case 'compact':
        return `compact:${job.scope}:${job.projectId ?? '_global'}:${job.bucket}`
    }
  }

  enqueue(job: MemoryQueueJob): Promise<void> {
    const key = this.jobKey(job)
    if (job.kind === 'consolidate' || job.kind === 'compact') {
      const existing = this.queue.find((item) => item.key === key)
      if (existing) {
        if (job.kind === 'consolidate' && existing.job.kind === 'consolidate') {
          if (job.includeWorkflow) existing.job.includeWorkflow = true
        }
        return new Promise<void>((resolve) => {
          const prev = existing.resolve
          existing.resolve = () => {
            prev()
            resolve()
          }
        })
      }
    }

    return new Promise<void>((resolve) => {
      this.queue.push({ key, job, resolve })
      if (!this.running) {
        void this.pump()
      }
    })
  }

  /** 取消尚未开始执行的同任务排队作业（用于驳回任务前防补跑） */
  cancelTask(projectId: string, taskId: string): number {
    let removed = 0
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const item = this.queue[i]!
      if (
        (item.job.kind === 'consolidate' || item.job.kind === 'close') &&
        item.job.projectId === projectId &&
        item.job.taskId === taskId
      ) {
        this.queue.splice(i, 1)
        item.resolve()
        removed++
      }
    }
    return removed
  }

  get pendingCount(): number {
    return this.queue.length
  }

  get isRunning(): boolean {
    return this.running
  }

  /** 等待当前已入队的所有任务跑完（可选超时，超时返回 false 不抛错） */
  drain(timeoutMs?: number): Promise<boolean> {
    if (!this.running && this.queue.length === 0) {
      return Promise.resolve(true)
    }
    return new Promise<boolean>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = (drained: boolean): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        resolve(drained)
      }
      this.idleWaiters.push(() => done(true))
      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => done(false), timeoutMs)
      }
    })
  }

  private async pump(): Promise<void> {
    this.running = true
    try {
      while (this.queue.length > 0) {
        const next = this.queue.shift()!
        try {
          await this.executor(next.job)
        } catch (err) {
          this.onError?.(next.job, err)
        } finally {
          next.resolve()
        }
      }
    } finally {
      this.running = false
      if (this.queue.length === 0) {
        const waiters = this.idleWaiters.splice(0, this.idleWaiters.length)
        for (const w of waiters) w()
      }
    }
  }
}
