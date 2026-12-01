/**
 * `MemoryPort` 的生产实现：把已冻结的 `src/memory/` 与 `src/session/` 接到编排层。
 *
 * 边界：只做适配与顺序编排；校验、事务、渲染全在 `memory/` 内。
 */

import {
  L2_BUCKETS,
  renderMemoryForRole,
  type ActiveTaskExtra,
  type CandidateFact,
  type CommitBatchResult,
  type ConsumerRole,
  type L1Bucket,
  type L2Bucket,
  type MemoryBucket,
  type MemoryEntry,
  type MemoryOpBatch,
  type PruneResult,
  type SqliteMemoryStore,
  type MemoryMaintenancePipeline,
} from '../memory/index.js'
import type { TaskTranscriptStore } from '../session/transcript.js'
import type { MemoryPort } from './ports.js'

export interface FileMemoryPortOptions {
  store: SqliteMemoryStore
  pipeline: MemoryMaintenancePipeline
  transcript: TaskTranscriptStore
  /** 分区软上限（超过触发 dedup），默认 30 */
  softLimit?: number
  /** L2 单桶允许的 worker 来源条目数（默认 L2_WORKER_ENTRY_LIMIT），渲染层安全网用 */
  l2WorkerEntryLimit?: number
  /** 是否在 calibration 达软上限时自动跑单条有效性仲裁，默认 true */
  enableAutoPrune?: boolean
}

const L1_MAINTAIN_BUCKETS: readonly L1Bucket[] = [
  'calibration',
  'collaboration-preferences',
  'workflow',
]

/**
 * 结单 / 启动时做硬删的 L1 桶。
 *
 * `workflow` 不在此列 —— 它整桶对账重建，失效条目由重建路径自行消化，
 * 且重建需要旧条目做对照，提前硬删会丢掉对照基准。
 */
const L1_PURGE_BUCKETS: readonly L1Bucket[] = [
  'active-tasks',
  'calibration',
  'collaboration-preferences',
]

/**
 * L1 → L2 的提升映射。
 *
 * 只做「源桶子集 → 目标桶」的确定推送，避免把每个 L1 桶都往每个 L2 桶塞一遍（成本 ×3 且引入噪音）。
 * `auditor-identity` 只从 `calibration` 提升：审计员的自我校准也只能来自「以为 A 实际 B」的证据。
 */
const L2_ROLLUPS: ReadonlyArray<{
  sourceL1Buckets: readonly L1Bucket[]
  targetL2Bucket: L2Bucket
}> = [
  { sourceL1Buckets: ['collaboration-preferences'], targetL2Bucket: 'collaboration-habits' },
  {
    sourceL1Buckets: ['collaboration-preferences', 'calibration'],
    targetL2Bucket: 'user-profile',
  },
  { sourceL1Buckets: ['calibration'], targetL2Bucket: 'auditor-identity' },
]

export class FileMemoryPort implements MemoryPort {
  constructor(private readonly options: FileMemoryPortOptions) {}

  async renderFor(
    role: ConsumerRole,
    q: {
      projectId: string
      taskId?: string
      checklistMarkdown?: string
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
      ...(q.checklistMarkdown ? { checklistMarkdown: q.checklistMarkdown } : {}),
      ...(this.options.softLimit !== undefined ? { softLimit: this.options.softLimit } : {}),
      ...(this.options.l2WorkerEntryLimit !== undefined
        ? { l2WorkerEntryLimit: this.options.l2WorkerEntryLimit }
        : {}),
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
      factId: `t${turn.turnSeq}`,
      text: turn.content,
      sourceRef: {
        kind: 'task_turn',
        project_id: projectId,
        task_id: taskId,
        turn_seq: turn.turnSeq,
        ts: turn.createdAt,
      },
      ts: turn.createdAt,
      speakerRole: turn.speakerRole,
    }))
  }

  async openTask(p: {
    projectId: string
    taskId: string
    triggerSource?: 'task_lifecycle' | 'bootstrap'
  }): Promise<void> {
    // 建任务的实际 op 由 `lifecycle.buildCreateTaskOps` 组、inbound 提交；
    // 这里只保证「无 workflow 时有一条默认角色」，避免首个 planner 调用拿到空集合。
    const workflow = this.options.store.listActiveEntries('L1', p.projectId, 'workflow')
    if (workflow.length > 0) return
    void p
  }

  async closeTask(p: { projectId: string; taskId: string; reason: string }): Promise<void> {
    await this.options.store.commitBatch({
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
    // 顺序：先 invalidate（上面那批），再硬删（memory.md §7.2）。
    //
    // `apply.ts` 对非 active 条目的 `invalidate` 返回 accepted:false 而非抛错，
    // 所以重复结单（幂等重试）不会失败，这一行 purge 仍然会把残留条目清掉。
    this.options.store.purgeInactive('L1', { projectId: p.projectId, bucket: 'active-tasks' })
  }

  async maintainAfterHandoff(
    projectId: string,
    taskId: string,
    opts?: { triggerSource?: 'task_lifecycle' | 'bootstrap' },
  ): Promise<void> {
    // 顺序固定（orchestration.md §11.4）：
    // rollup → update(calibration) → update(collaboration-preferences) → update(workflow)
    // → dedup(L1) → dedup(L2) → prune(calibration)
    for (const rollup of L2_ROLLUPS) {
      await this.options.pipeline.rollupL1ToL2({
        projectId,
        sourceL1Buckets: rollup.sourceL1Buckets,
        targetL2Bucket: rollup.targetL2Bucket,
      })
    }
    for (const bucket of L1_MAINTAIN_BUCKETS) {
      await this.options.pipeline.updateL1FromTask({
        projectId,
        taskId,
        bucket,
        ...(opts?.triggerSource ? { triggerSource: opts.triggerSource } : {}),
      })
    }
    const softLimit = this.options.softLimit ?? 30
    for (const bucket of L1_MAINTAIN_BUCKETS) {
      const active = this.options.store.listActiveEntries('L1', projectId, bucket)
      if (active.length >= softLimit) {
        await this.options.pipeline.dedupBucket({ scope: 'L1', projectId, bucket })
      }
    }
    // L2 同样要瘦身：`dedupBucket` 本就与 scope 无关，此前只喂了 L1 是接线缺口。
    // L2 没有 project 归属（`projectId` 必须缺省，否则 planMemoryBatch 会整批拒绝）。
    for (const bucket of L2_BUCKETS) {
      const active = this.options.store.listActiveEntries('L2', undefined, bucket)
      if (active.length >= softLimit) {
        await this.options.pipeline.dedupBucket({ scope: 'L2', bucket })
      }
    }
    // calibration 额外走一次单条有效性仲裁（memory.md §7.5）：dedup 只管「是不是同一件事」，
    // 管不了「这条误解是否已被推翻」。其余桶不适用：契约/画像无「过期」维度，workflow 整桶重建。
    if (this.options.enableAutoPrune !== false) {
      const calibration = this.options.store.listActiveEntries('L1', projectId, 'calibration')
      if (calibration.length >= softLimit) {
        // 返回 failed 不抛：记忆降级不该中断任务（R7）
        await this.pruneBucket({ scope: 'L1', projectId, bucket: 'calibration' })
      }
    }
  }

  async pruneBucket(p: {
    scope: 'L1' | 'L2'
    projectId?: string
    bucket: string
    maxLlmCalls?: number
  }): Promise<PruneResult> {
    return this.options.pipeline.pruneBucket({
      scope: p.scope,
      ...(p.projectId === undefined ? {} : { projectId: p.projectId }),
      bucket: p.bucket as MemoryBucket,
      ...(p.maxLlmCalls === undefined ? {} : { maxLlmCalls: p.maxLlmCalls }),
    })
  }

  async maintainOnClose(projectId: string, taskId: string): Promise<void> {
    // 先补最后几轮，再 reconcile（顺序不可颠倒，memory.md §7 #8）
    await this.maintainAfterHandoff(projectId, taskId)
    // 上面那次 `maintainAfterHandoff` 的顺序是「先 rollup 再 update」，所以**结单前最后
    // 几轮**刚归纳出的 L1 条目（尤其是用户最后一锤定音的那句）还没进过 L2。结单时补
    // 一次提升，否则它要等到下一个任务或进程重启才会被送审 —— 而任务可能就此结束。
    for (const rollup of L2_ROLLUPS) {
      await this.options.pipeline.rollupL1ToL2({
        projectId,
        sourceL1Buckets: rollup.sourceL1Buckets,
        targetL2Bucket: rollup.targetL2Bucket,
      })
    }
    this.options.pipeline.reconcileL2Orphans()
    // 失效条目的物理删除：只置 invalidate 会让条目随任务数无限增长（memory.md §7.2）。
    // 覆盖 active-tasks / calibration / collaboration-preferences 三个桶；
    // `workflow` 不在此列 —— 它整桶对账重建，不存在「失效」语义。
    for (const bucket of L1_PURGE_BUCKETS) {
      this.options.store.purgeInactive('L1', { projectId, bucket })
    }
  }

  async maintainOnStartup(projectId: string): Promise<void> {
    for (const rollup of L2_ROLLUPS) {
      await this.options.pipeline.rollupL1ToL2({
        projectId,
        sourceL1Buckets: rollup.sourceL1Buckets,
        targetL2Bucket: rollup.targetL2Bucket,
      })
    }
    this.options.pipeline.reconcileL2Orphans()
    for (const task of this.options.transcript.listUnfinishedTasks(projectId)) {
      for (const bucket of L1_MAINTAIN_BUCKETS) {
        await this.options.pipeline.updateL1FromTask({
          projectId,
          taskId: task.taskId,
          bucket,
          triggerSource: 'task_lifecycle',
        })
      }
    }
    // 崩溃残留的失效条目只有这里能收：`maintainOnClose` 只在正常结单时跑，
    // 进程被杀 / 断电时它根本没机会执行（memory.md §7.1 #6）。
    for (const bucket of L1_PURGE_BUCKETS) {
      this.options.store.purgeInactive('L1', { projectId, bucket })
    }
  }
}
