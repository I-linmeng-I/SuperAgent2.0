/**
 * `MemoryPort` 的生产实现（v2 架构）：接通 `src/memory/`、单写者异步队列 `MemoryWorkerQueue` 与 `src/session/`。
 *
 * 关键保障：
 * - `maintainAfterHandoff` 只往后台队列 `enqueue` 并立刻返回，零阻塞主线程；
 * - `maintainOnClose` 入队 `close` 作业并 `drain` 等待该任务记忆消化完毕、完成 L1→L2 提取与物理清理；
 * - `maintainOnStartup` 异步入队扫尾；
 * - 全部 5 个桶在结单/启动时统一 `purgeAllInactive`。
 */

import {
  MemoryWorkerQueue,
  renderMemoryForRole,
  type ActiveTaskExtra,
  type CandidateFact,
  type CommitBatchResult,
  type CompactBucketResult,
  type ConsolidateL1Result,
  type ConsumerRole,
  type MemoryBucket,
  type MemoryEntry,
  type MemoryMaintenancePipeline,
  type MemoryOpBatch,
  type MemoryQueueJob,
  type SqliteMemoryStore,
} from '../memory/index.js'
import type { TaskTranscriptStore } from '../session/transcript.js'
import type { MemoryPort } from './ports.js'

export interface FileMemoryPortOptions {
  store: SqliteMemoryStore
  pipeline: MemoryMaintenancePipeline
  transcript: TaskTranscriptStore
  /** 可选注入共享的进程级单写者队列；缺省时在实例内新建一条 */
  queue?: MemoryWorkerQueue
  /** 结单 drain 最长等待毫秒数（默认 60s，超时不阻塞结单） */
  closeDrainTimeoutMs?: number
  onQueueError?: (job: MemoryQueueJob, err: unknown) => void
}

export class FileMemoryPort implements MemoryPort {
  private readonly queue: MemoryWorkerQueue
  private readonly closeDrainTimeoutMs: number

  constructor(private readonly options: FileMemoryPortOptions) {
    this.closeDrainTimeoutMs = options.closeDrainTimeoutMs ?? 60_000
    this.queue =
      options.queue ??
      new MemoryWorkerQueue(
        (job) => this.executeJob(job),
        (job, err) => {
          options.onQueueError?.(job, err)
        },
      )
  }

  /** 供测试或进程优雅退出时等待后台队列清空 */
  drainQueue(timeoutMs?: number): Promise<boolean> {
    return this.queue.drain(timeoutMs)
  }

  /**
   * 单条 op 被隔离丢弃时既不抛错、也不回退水位 —— 不打日志就永远查不到。
   */
  private warnConsolidate(
    projectId: string,
    taskId: string,
    result: ConsolidateL1Result,
  ): void {
    if (result.status === 'failed') {
      console.warn(
        `[memory] consolidate failed project=${projectId} task=${taskId}: ${result.reason ?? 'unknown'}`,
      )
    }
    if (result.isolatedFailures.length > 0) {
      console.warn(
        `[memory] ${result.isolatedFailures.length} op(s) rejected project=${projectId} task=${taskId}`,
        result.isolatedFailures,
      )
    }
  }

  /**
   * 结单/驳回时对三个可整理桶做一次强制整桶清理（跳过软上限与指纹闸）。
   * 单桶失败只告警，绝不让清理问题改写结单/驳回结论。
   */
  private async compactAllForClose(projectId: string, phase: 'close' | 'reject'): Promise<void> {
    const targets = [
      { scope: 'L1' as const, projectId, bucket: 'project-memory' as const },
      { scope: 'L2' as const, bucket: 'user-preferences' as const },
      { scope: 'L2' as const, bucket: 'auditor-identity' as const },
    ]
    for (const target of targets) {
      try {
        const result = await this.options.pipeline.compactBucket({ ...target, force: true })
        if (result.status === 'completed') {
          console.log(
            `[memory] ${phase} compact ok bucket=${target.bucket} applied=${result.appliedCount} dropped=${result.droppedCount} purged=${result.purgedCount}`,
          )
        }
      } catch (err) {
        console.warn(
          `[memory] ${phase} compact failed bucket=${target.bucket}: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  }

  private async executeJob(job: MemoryQueueJob): Promise<void> {
    if (job.kind === 'reject') {
      this.options.pipeline.rollbackTaskMemories(job.projectId, job.taskId, job.watermark)
      await this.compactAllForClose(job.projectId, 'reject')
      this.options.pipeline.pruneDeadRefs(job.projectId)
      this.options.pipeline.purgeAllInactive(job.projectId)
      return
    }
    if (job.kind === 'consolidate') {
      const result = await this.options.pipeline.consolidateL1({
        projectId: job.projectId,
        taskId: job.taskId,
        ...(job.triggerSource ? { triggerSource: job.triggerSource } : {}),
        ...(job.includeWorkflow ? { includeWorkflow: true } : {}),
      })
      this.warnConsolidate(job.projectId, job.taskId, result)
      return
    }

    if (job.kind === 'close') {
      // 方案 2：结单归纳前先扫一次已失效的幽灵引用（如手动清了 L1 忘了清 L2）
      this.options.pipeline.pruneDeadRefs(job.projectId)
      const result = await this.options.pipeline.consolidateL1({
        projectId: job.projectId,
        taskId: job.taskId,
        triggerSource: 'task_close',
      })
      this.warnConsolidate(job.projectId, job.taskId, result)
      // 结单是天然复核点：强制整桶清理，避免污染条目因未触软上限而永不瘦身
      await this.compactAllForClose(job.projectId, 'close')
      await this.options.pipeline.rollupL2({ projectId: job.projectId })
      this.options.pipeline.purgeAllInactive(job.projectId)
      return
    }

    if (job.kind === 'startup') {
      this.options.pipeline.pruneDeadRefs(job.projectId)
      for (const taskId of job.taskIds) {
        if (!job.taskIds.includes(taskId)) continue
        const result = await this.options.pipeline.consolidateL1({
          projectId: job.projectId,
          taskId,
          triggerSource: 'task_lifecycle',
        })
        this.warnConsolidate(job.projectId, taskId, result)
      }
      await this.options.pipeline.rollupL2({ projectId: job.projectId })
      this.options.pipeline.purgeAllInactive(job.projectId)
      return
    }

    if (job.kind === 'compact') {
      await this.options.pipeline.compactBucket({
        scope: job.scope,
        ...(job.projectId ? { projectId: job.projectId } : {}),
        bucket: job.bucket,
        ...(job.force ? { force: true } : {}),
      })
    }
  }

  async renderFor(
    role: ConsumerRole,
    q: {
      projectId: string
      taskId?: string
      omitBuckets?: readonly MemoryBucket[]
    },
  ): Promise<string> {
    const omit = q.omitBuckets ? new Set<string>(q.omitBuckets) : undefined
    const l1 = this.options.store
      .listActiveEntries('L1', q.projectId)
      .filter((entry) => !omit || !omit.has(entry.bucket))
    const l2 = this.options.store
      .listActiveEntries('L2', undefined)
      .filter((entry) => !omit || !omit.has(entry.bucket))
    return renderMemoryForRole({
      role,
      l1Entries: l1,
      l2Entries: l2,
      ...(q.taskId ? { currentTaskId: q.taskId } : {}),
    })
  }

  async readCharter(projectId: string, taskId: string): Promise<ActiveTaskExtra | undefined> {
    const entries = this.options.store.listActiveEntries('L1', projectId, 'active-tasks')
    const entry = entries.find((item) => item.entryKey === taskId)
    return entry ? (entry.extra as unknown as ActiveTaskExtra) : undefined
  }

  async listActive(
    scope: 'L1' | 'L2',
    projectId: string | undefined,
    bucket?: string,
  ): Promise<MemoryEntry[]> {
    return this.options.store.listActiveEntries(
      scope,
      projectId,
      bucket as MemoryBucket | undefined,
    )
  }

  async commitBatch(batch: MemoryOpBatch): Promise<CommitBatchResult> {
    return this.options.store.commitBatch(batch)
  }

  async candidatesFor(
    projectId: string,
    taskId: string,
    afterSeq: number,
  ): Promise<CandidateFact[]> {
    const turns = this.options.transcript.listTurns(projectId, taskId, { afterSeq })
    return turns.map((turn) => ({
      factId: `F${turn.turnSeq}`,
      text: turn.content,
      sourceRef: {
        kind: 'task_turn',
        project_id: projectId,
        task_id: taskId,
        turn_seq: turn.turnSeq,
        ts: turn.createdAt,
      },
      ts: turn.createdAt,
      role: turn.speakerRole === 'user' ? 'user' : 'context',
    }))
  }

  async openTask(p: {
    projectId: string
    taskId: string
    triggerSource?: 'task_lifecycle' | 'bootstrap'
  }): Promise<void> {
    void p
  }

  async closeTask(p: { projectId: string; taskId: string; reason: string }): Promise<void> {
    this.options.store.commitBatch({
      scope: 'L1',
      project_id: p.projectId,
      trigger_source: 'task_close',
      caller: 'flow',
      ops: [
        {
          op: 'invalidate',
          bucket: 'active-tasks',
          entry_key: p.taskId,
          reason: p.reason,
        },
      ],
    })
    this.options.store.purgeInactive('L1', { projectId: p.projectId, bucket: 'active-tasks' })
  }

  /**
   * 非阻塞入队：主线程投递完立刻返回，由后台单写者队列异步串行消化。
   */
  async maintainAfterHandoff(
    projectId: string,
    taskId: string,
    opts?: { triggerSource?: 'task_lifecycle' | 'bootstrap' },
  ): Promise<void> {
    void this.queue.enqueue({
      kind: 'consolidate',
      projectId,
      taskId,
      ...(opts?.triggerSource ? { triggerSource: opts.triggerSource } : {}),
      ...(opts?.triggerSource === 'bootstrap' ? { includeWorkflow: true } : {}),
    })
  }

  /** 结单：入队 close 作业（幽灵引用清理 + 归纳尾轮 + L2 提取 + 硬删）并 drain 等待完成 */
  async maintainOnClose(projectId: string, taskId: string): Promise<void> {
    void this.queue.enqueue({ kind: 'close', projectId, taskId })
    await this.queue.drain(this.closeDrainTimeoutMs)
  }

  /**
   * 驳回任务：绝不跑 `onClose` 归纳，先取消排队中的该任务作业并等待在飞作业结束，
   * 随后同步精确回退该任务的所有记忆证据（并从 `before_json` 恢复被覆盖的旧条目、级联减量/删除 L2）。
   */
  async maintainOnReject(projectId: string, taskId: string, watermark?: number): Promise<void> {
    this.queue.cancelTask(projectId, taskId)
    await this.queue.enqueue({ kind: 'reject', projectId, taskId, watermark })
  }

  /** 启动扫尾：异步入队，不阻塞启动 */
  async maintainOnStartup(projectId: string): Promise<void> {
    const unfinished = this.options.transcript.listUnfinishedTasks(projectId).map((t) => t.taskId)
    void this.queue.enqueue({ kind: 'startup', projectId, taskIds: unfinished })
  }

  /** 面板/运维手动触发整桶整理（走同一单写者队列） */
  async compactBucket(p: {
    scope: 'L1' | 'L2'
    projectId?: string
    bucket: Exclude<MemoryBucket, 'active-tasks' | 'workflow'>
    force?: boolean
  }): Promise<CompactBucketResult> {
    let result: CompactBucketResult = {
      status: 'noop',
      llmCalls: 0,
      appliedCount: 0,
      droppedCount: 0,
      purgedCount: 0,
      isolatedFailures: [],
    }
    // 排队等待前面的写入完成，保证单写者顺序
    await this.queue.drain(this.closeDrainTimeoutMs)
    result = await this.options.pipeline.compactBucket(p)
    return result
  }
}
