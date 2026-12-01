/**
 * 记忆维护管道：update / dedup / rollup(L1→L2)（docs/memory.md §6.6）。
 *
 * 借鉴：
 * - Hindsight: 两阶段（事务外 LLM 准备 → 事务内原子落库 + 水位推进）、故障不推进游标不卡死、
 *              同桶提交去重且 processing 期间新增量自动补跑下一轮
 * - DeepTutor: 分模式管道（update / dedup / rollup）、迭代上限 + 0-edits 早停、id-set diff 增量追踪
 *
 * 边界：不碰飞书/git，LLM 仅经注入的 MemoryAgentPort 调用。
 */

import type { TranscriptReadPort } from '../session/transcript.js'
import { DEFAULT_MEMORY_CONFIG } from '../config/defaults.js'
import { DEFAULT_BUCKET_SOFT_LIMIT, formatCapacityHint } from './render.js'
import type { SqliteMemoryStore, WatermarkAdvance } from './store.js'
import {
  BUCKET_MISSIONS,
  COLLAB_APPLIES_TO,
  COLLAB_APPLIES_TO_SET,
  DEFAULT_MAX_ADDS_PER_CALL,
  L2_WORKER_ENTRY_LIMIT,
  PROJECT_POSITION_ENTRY_KEY,
  ROLE_VISIBLE_BUCKETS,
  isContractProfileBucket,
  serializeSourceRefKey,
  type CandidateFact,
  type L1Bucket,
  type L2Bucket,
  type MemoryAgentPort,
  type MemoryBucket,
  type MemoryEntry,
  type MemoryOp,
  type MemoryOpBatch,
  type MemoryScope,
  type MemoryTriggerSource,
} from './types.js'
import { parseDedupDecision, parseFactVerdict, parsePruneDecision, translateVerdictsToOps } from './verdict.js'

export interface MaintenanceCoordinatorOptions {
  store: SqliteMemoryStore
  transcriptReader: TranscriptReadPort
  agent: MemoryAgentPort
  softLimit?: number
  /** B9: 单批最多送审轮次数（默认 20） */
  maxTurnsPerBatch?: number
  /** B9: 送审单轮文本最大字符数（默认 4000，仅截断送 LLM 的副本，不改 raw_turn.db） */
  maxTurnChars?: number
  /** D7: 单次 update 最多 LLM 调用数（默认 50），防积压把一次事件挂死 */
  maxLlmCallsPerUpdate?: number
  /** 单次 update 最多新增条目数（默认 5） */
  maxAddsPerCall?: number
  /** L2 单桶允许的 worker 来源条目数（默认 10），用户来源不计入 */
  l2WorkerEntryLimit?: number
}

export interface IsolatedOpFailure {
  entryKey: string
  op: MemoryOp['op']
  reason: string
}

export interface UpdateL1Result {
  status: 'completed' | 'partial' | 'noop' | 'failed'
  llmCalls: number
  appliedCount: number
  droppedCount: number
  watermarkSeq: number
  /** 整批被拒后逐条隔离时被丢弃的 op（不再死锁；原因可观测） */
  isolatedFailures?: IsolatedOpFailure[]
  reason?: string
}

export interface DedupResult {
  status: 'completed' | 'noop' | 'failed'
  iterationsRun: number
  convergedEarly: boolean
  mergesApplied: number
  llmCalls: number
  reason?: string
}

export interface PruneResult {
  status: 'completed' | 'noop' | 'failed'
  llmCalls: number
  /** 被判定失效（最终会被 purgeInactive 物理删除）的条目数 */
  invalidated: number
  kept: number
  reason?: string
}

export interface RollupL2Result {
  status: 'completed' | 'noop' | 'failed'
  llmCalls: number
  appliedCount: number
  droppedCount: number
  seenCount: number
  /** 本次因 worker 来源上界被淘汰（硬删）的条目数 */
  boundEnforced?: number
  /** 本次因成功提升到 L2 而被失效的 L1 源条目数（消除双份） */
  l1Invalidated?: number
  /** 整批被拒后逐条隔离时被丢弃的 op（其余仍落库、水位照常推进） */
  isolatedFailures?: IsolatedOpFailure[]
  reason?: string
}

interface BucketSlotState {
  running: Promise<unknown>
  pendingTask: (() => Promise<unknown>) | null
  pendingPromise: Promise<unknown> | null
  resolvePending: ((value: unknown) => void) | null
  rejectPending: ((err: unknown) => void) | null
}

const NON_NEGATIVE_INT_RE = /^\d+$/

/**
 * 去重「已问过对」集合的单桶上限。
 *
 * 30 条桶的全量对数是 435；设 5000 留足余量（≈150 条）。超限说明桶在反复增删，
 * 旧结论已大面积失真，整桶重来比继续背一个巨大集合更划算。
 */
const DEDUP_ASKED_PAIRS_LIMIT = 5_000

/**
 * 因「已被提升到 L2」而失效的 L1 条目，其 `invalidated_reason` 以此前缀开头。
 *
 * 用途：消除 L1/L2 双份（`docs/memory.md` §8.7）。提升后 L1 源条目失效，
 * 只有 L2 那份继续渲染；`reconcileL2Orphans` 靠该前缀区分「被提升」与「真的废弃」。
 */
export const PROMOTION_INVALIDATION_PREFIX = 'promoted to L2 '

/**
 * L1→L2 提升的补充指令（放在当轮 User 消息，不进静态前缀）。
 *
 * 旧口径要求「至少在两个无关项目里重复出现」才算全局习惯，但 `rollupL1ToL2` 是**按项目**
 * 调用的：模型在任何一次调用里只看得到当前这一个项目的条目，永远无法核实「两个项目」，
 * 规则只能落成「一律不提升」。现改为逐条判断语义上是否跨项目通用 —— 候选本身就是一跳 L1 条目，
 * 所以这就是 1-by-1 裁决，不需要额外一次 LLM 调用。
 */
const ROLLUP_TASK_NOTE = [
  '本轮是 L1→L2 提升：逐条判断每条候选是否属于「跨项目通用的协作习惯」。',
  '只要这条约束搬到另一个完全不同的项目里仍然成立，就判 lasting 并提升（L2 已有等价条目则并入）。',
  '不要要求它已经在两个以上项目里出现过 —— 本项目里的这一条就是证据。',
  '只属于本项目的约定（依赖本项目技术栈/业务/团队习惯）判 unrelated，不要提升。',
].join('')

/**
 * 提升后能否把 L1 源条目失效 —— 只有「读者集合被 L2 目标桶完全覆盖」才可以。
 *
 * 为什么必须有这条闸门：失效 L1 等于把这条记忆从**所有看得到它的角色**里抽走。
 *
 * - `collaboration-preferences` → `collaboration-habits`：两者都对 `planner` / `worker`
 *   可见，L2 还多一个 `router` ⇒ 覆盖，可以失效（双份消除）。
 * - `calibration` → `user-profile` / `auditor-identity`：`calibration` 是三角色都可见的，
 *   而两个 L2 桶只对 `planner` 可见 ⇒ **不覆盖**。一旦失效，`router` 与 `worker` 会
 *   连带丢失这条校准；命中 `project-position` 时 `isProjectInitialized()` 立刻变假，
 *   已初始化的项目会被重新打回初始化闸门。
 *
 * 因此这里按可见矩阵**现算**，不靠调用方自觉。
 */
function promotionCoversReaders(
  sourceBucket: MemoryBucket,
  targetBucket: MemoryBucket,
): boolean {
  for (const visible of Object.values(ROLE_VISIBLE_BUCKETS)) {
    if (visible.has(sourceBucket) && !visible.has(targetBucket)) return false
  }
  return true
}

function parseStrictTurnWatermark(
  raw: string | undefined,
): { ok: true; seq: number } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, seq: 0 }
  if (!NON_NEGATIVE_INT_RE.test(raw)) {
    return { ok: false, reason: `corrupted L1 watermark cursor "${raw}"` }
  }
  const seq = Number.parseInt(raw, 10)
  if (!Number.isSafeInteger(seq) || seq < 0) {
    return { ok: false, reason: `out-of-range L1 watermark cursor "${raw}"` }
  }
  return { ok: true, seq }
}

function parseStrictSeenIds(
  raw: string | undefined,
): { ok: true; ids: Set<string> } | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, ids: new Set() }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === 'string')) {
      return { ok: false, reason: `corrupted L2 watermark cursor (not string[])` }
    }
    return { ok: true, ids: new Set(parsed) }
  } catch (err) {
    return {
      ok: false,
      reason: `corrupted L2 watermark JSON: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

function mergeDedupExtra(
  bucket: MemoryBucket,
  left: Record<string, unknown>,
  right: Record<string, unknown>,
): Record<string, unknown> {
  if (bucket === 'collaboration-habits' || bucket === 'collaboration-preferences') {
    const severity = left.severity === 'hard' || right.severity === 'hard' ? 'hard' : 'soft'
    const leftApplies = Array.isArray(left.applies_to)
      ? left.applies_to.filter((v): v is string => typeof v === 'string')
      : []
    const rightApplies = Array.isArray(right.applies_to)
      ? right.applies_to.filter((v): v is string => typeof v === 'string')
      : []
    // 并集后仍要过滤掉历史遗留的 router（收窄后它不再是合法值），
    // 全被滤空时回落到全角色，避免产生非法空数组。
    const union = [...new Set([...leftApplies, ...rightApplies])].filter((v) =>
      COLLAB_APPLIES_TO_SET.has(v),
    )
    const appliesTo = union.length > 0 ? union : [...COLLAB_APPLIES_TO]
    return { ...left, severity, applies_to: appliesTo }
  }
  return { ...left }
}

/**
 * 结构化「必然 keep」快路：命中的一对在语义上不可能是同一件事，
 * 直接跳过 LLM 仲裁（与提示词红线一致，只是把判断前移到代码层）。
 *
 * 只使用**结构化字段**，不做任何文本相似度判断：
 * - `user-profile`：不同 domain 或不同 intervention
 * - `collaboration-*`：不同 severity
 */
function isObviousKeep(bucket: MemoryBucket, left: MemoryEntry, right: MemoryEntry): boolean {
  if (bucket === 'user-profile') {
    const ld = left.extra.domain
    const rd = right.extra.domain
    if (typeof ld === 'string' && typeof rd === 'string' && ld !== rd) return true
    const li = left.extra.intervention
    const ri = right.extra.intervention
    if (typeof li === 'string' && typeof ri === 'string' && li !== ri) return true
    return false
  }
  if (bucket === 'collaboration-habits' || bucket === 'collaboration-preferences') {
    const ls = left.extra.severity
    const rs = right.extra.severity
    if (typeof ls === 'string' && typeof rs === 'string' && ls !== rs) return true
  }
  return false
}

function truncateTurnText(content: string, maxChars: number): string {
  const chars = [...content]
  if (chars.length <= maxChars) return content
  return `${chars.slice(0, maxChars).join('')}...[truncated]`
}

/**
 * 每轮 add 预算：只保留前 `allowed` 条 add，其余丢弃（计入 dropped）。
 * 非 add 操作（merge / supersede / invalidate）不受预算限制 —— 它们不增加桶体积。
 *
 * `droppedOps` 与 `droppedAdds` 同源：光有计数不够，调用方得知道**哪几条**候选
 * 被截掉了 —— 它们没进 L2，就不能在 L1 游标里记成「已消化」。
 */
export function capAddsPerCall(
  ops: readonly MemoryOp[],
  allowed: number,
): { ops: MemoryOp[]; droppedAdds: number; droppedOps: MemoryOp[] } {
  const quota = Math.max(0, Math.floor(allowed))
  let used = 0
  let droppedAdds = 0
  const out: MemoryOp[] = []
  const droppedOps: MemoryOp[] = []
  for (const op of ops) {
    if (op.op !== 'add') {
      out.push(op)
      continue
    }
    if (used < quota) {
      used++
      out.push(op)
    } else {
      droppedAdds++
      droppedOps.push(op)
    }
  }
  return { ops: out, droppedAdds, droppedOps }
}

export class MemoryMaintenancePipeline {
  private readonly store: SqliteMemoryStore
  private readonly transcriptReader: TranscriptReadPort
  private readonly agent: MemoryAgentPort
  private readonly softLimit: number
  private readonly maxTurnsPerBatch: number
  private readonly maxTurnChars: number
  private readonly maxLlmCallsPerUpdate: number
  private readonly maxAddsPerCall: number
  private readonly l2WorkerEntryLimit: number
  private readonly bucketLocks = new Map<string, BucketSlotState>()
  /**
   * 去重的**跨调用**记忆：已问过 LLM 的 `(left, right)` 对。
   *
   * 为什么要留到下一次调用：`maxLlmCalls` 默认 50，而 30 条桶有 435 对，
   * 每次调用只覆盖约 11%。`keptPairs` 曾经是单次调用的局部变量，于是每次
   * 都从 `i=0` 重新问同一批前段对 —— 后段永远轮不到，「瘦身」实际上只在前
   * 段反复空转。
   *
   * 语义边界：命中过的对默认不再问（fail-closed = keep）。合并过一侧条目后
   * 其正文变了，旧的 keep 结论可能已不成立，因此合并成功时把涉及这两条的
   * 记录一并清掉（合并本身很罕见，代价可控）。进程重启后清空 = 再问一遍。
   */
  private readonly askedDedupPairs = new Map<string, Set<string>>()

  constructor(options: MaintenanceCoordinatorOptions) {
    this.store = options.store
    this.transcriptReader = options.transcriptReader
    this.agent = options.agent
    this.softLimit = options.softLimit ?? DEFAULT_BUCKET_SOFT_LIMIT
    this.maxTurnsPerBatch = Math.max(1, options.maxTurnsPerBatch ?? DEFAULT_MEMORY_CONFIG.maxTurnsPerBatch)
    this.maxTurnChars = Math.max(64, options.maxTurnChars ?? DEFAULT_MEMORY_CONFIG.maxTurnChars)
    this.maxLlmCallsPerUpdate = Math.max(
      1,
      options.maxLlmCallsPerUpdate ?? DEFAULT_MEMORY_CONFIG.maxLlmCallsPerUpdate,
    )
    this.maxAddsPerCall = Math.max(1, options.maxAddsPerCall ?? DEFAULT_MAX_ADDS_PER_CALL)
    this.l2WorkerEntryLimit = Math.max(0, options.l2WorkerEntryLimit ?? L2_WORKER_ENTRY_LIMIT)
  }

  /**
   * 按桶串行调度 + 提交去重：
   * - 空闲时立即执行；
   * - 正在 processing 时，新提交不与运行中合并（避免吞掉水位之后的新增量），
   *   而是排入唯一的 pending 槽位；多个 pending 提交合并为同一轮补跑。
   */
  private enqueueForBucket<T>(lockKey: string, task: () => Promise<T>): Promise<T> {
    const existing = this.bucketLocks.get(lockKey)
    if (!existing) {
      let state!: BucketSlotState
      const runChain = async (fn: () => Promise<unknown>): Promise<unknown> => {
        try {
          return await fn()
        } finally {
          const nextTask = state.pendingTask
          const nextResolve = state.resolvePending
          const nextReject = state.rejectPending
          state.pendingTask = null
          state.pendingPromise = null
          state.resolvePending = null
          state.rejectPending = null

          if (nextTask && nextResolve && nextReject) {
            state.running = runChain(nextTask).then(
              (val) => {
                nextResolve(val)
                return val
              },
              (err) => {
                nextReject(err)
              },
            )
          } else {
            this.bucketLocks.delete(lockKey)
          }
        }
      }

      state = {
        running: Promise.resolve(),
        pendingTask: null,
        pendingPromise: null,
        resolvePending: null,
        rejectPending: null,
      }
      this.bucketLocks.set(lockKey, state)
      const firstPromise = runChain(task) as Promise<T>
      state.running = firstPromise
      return firstPromise
    }

    // 已有任务在运行：若已有 pending 补跑，复用其 Promise（pending 去重）；否则挂一个补跑任务
    if (existing.pendingPromise) {
      return existing.pendingPromise as Promise<T>
    }

    existing.pendingTask = task
    existing.pendingPromise = new Promise<T>((resolve, reject) => {
      existing.resolvePending = resolve as (value: unknown) => void
      existing.rejectPending = reject
    })
    return existing.pendingPromise as Promise<T>
  }

  /**
   * L1 增量归纳：读取 raw_turn.db 水位之后的新轮次 → 事务外调 LLM → 事务内原子落库并推进水位。
   *
   * `active-tasks` 由 `flows/` 独占维护（见 apply.ts checkActiveTaskOwnership），
   * 此处入口显式拒绝：既避免每次触发白烧一次 LLM 调用，也避免空 ops 分支把未归纳的轮次错误标为已消费。
   */
  updateL1FromTask(input: {
    projectId: string
    taskId: string
    bucket: L1Bucket
    triggerSource?: Extract<
      MemoryTriggerSource,
      'task_lifecycle' | 'task_close' | 'manual' | 'bootstrap'
    >
    maxLlmCalls?: number
    /** 本轮最多新建多少条，缺省 `DEFAULT_MAX_ADDS_PER_CALL` */
    maxAdds?: number
  }): Promise<UpdateL1Result> {
    if (input.bucket === 'active-tasks') {
      return Promise.resolve({
        status: 'failed',
        llmCalls: 0,
        appliedCount: 0,
        droppedCount: 0,
        watermarkSeq: -1,
        reason:
          'bucket "active-tasks" does not support updateL1FromTask (owned by flows/, not memory_agent)',
      })
    }
    // workflow 与其余 L1 桶同一条路径：只由 LLM 归纳产 add / supersede / invalidate。
    // 代码层对账（原 planWorkflowRebuild）已废弃，不再限制为 manual。
    const lockKey = `L1::${input.projectId}::${input.bucket}::${input.taskId}`
    return this.enqueueForBucket(lockKey, () => this.runUpdateL1Once(input))
  }

  private async runUpdateL1Once(input: {
    projectId: string
    taskId: string
    bucket: L1Bucket
    triggerSource?: Extract<
      MemoryTriggerSource,
      'task_lifecycle' | 'task_close' | 'manual' | 'bootstrap'
    >
    maxLlmCalls?: number
    maxAdds?: number
  }): Promise<UpdateL1Result> {
    let currentSeq = 0
    let totalLlmCalls = 0
    let totalApplied = 0
    let totalDropped = 0
    const isolatedFailures: IsolatedOpFailure[] = []

    try {
      const wm = this.store.getWatermark('L1', input.bucket, input.taskId, input.projectId)
      const parsedWm = parseStrictTurnWatermark(wm?.cursorValue)
      if (!parsedWm.ok) {
        // A2: 游标损坏绝不静默归零，显式失败并保留原游标
        return {
          status: 'failed',
          llmCalls: 0,
          appliedCount: 0,
          droppedCount: 0,
          watermarkSeq: -1,
          reason: parsedWm.reason,
        }
      }
      currentSeq = parsedWm.seq

      const newTurns = this.transcriptReader.listTurns(input.projectId, input.taskId, {
        afterSeq: currentSeq,
      })
      if (newTurns.length === 0) {
        return {
          status: 'noop',
          llmCalls: 0,
          appliedCount: 0,
          droppedCount: 0,
          watermarkSeq: currentSeq,
        }
      }

      // B9: 按 maxTurnsPerBatch 分批，并对单轮文本按 maxTurnChars 截断（不改 raw_turn.db）
      // D7: 预算耗尽时保留已落库结果并返回 partial，剩余轮次留待下次触发
      const maxLlmCalls = Math.max(1, input.maxLlmCalls ?? this.maxLlmCallsPerUpdate)
      const maxAdds = Math.max(1, input.maxAdds ?? this.maxAddsPerCall)
      let budgetExhausted = false
      let addsThisUpdate = 0
      for (let offset = 0; offset < newTurns.length; offset += this.maxTurnsPerBatch) {
        if (totalLlmCalls >= maxLlmCalls) {
          budgetExhausted = true
          break
        }
        const chunk = newTurns.slice(offset, offset + this.maxTurnsPerBatch)
        const candidates: CandidateFact[] = chunk.map((turn) => ({
          factId: `F${turn.turnSeq}`,
          text: truncateTurnText(turn.content, this.maxTurnChars),
          ts: turn.createdAt,
          speakerRole: turn.speakerRole,
          sourceRef: {
            kind: 'task_turn',
            project_id: input.projectId,
            task_id: input.taskId,
            turn_seq: turn.turnSeq,
            ts: turn.createdAt,
          },
        }))
        const allowedSourceRefKeys = new Set(
          candidates.map((c) => serializeSourceRefKey(c.sourceRef)),
        )
        const maxSeq = chunk[chunk.length - 1]!.turnSeq
        const activeEntries = this.store.listActiveEntries('L1', input.projectId, input.bucket)
        // 项目级协作习惯归纳时，把全局习惯一并交给模型，避免在本项目重复记一遍
        const globalEntries =
          input.bucket === 'collaboration-preferences'
            ? this.store.listActiveEntries('L2', undefined, 'collaboration-habits')
            : undefined

        totalLlmCalls++
        let rawResponse: string
        try {
          rawResponse = await this.agent.consolidate({
            mode: 'consolidate',
            scope: 'L1',
            bucket: input.bucket,
            mission: BUCKET_MISSIONS[input.bucket],
            activeEntries,
            candidates,
            capacityHint: formatCapacityHint(activeEntries.length, this.softLimit),
            maxAdds,
            globalEntries,
          })
        } catch (err) {
          return {
            status: 'failed',
            llmCalls: totalLlmCalls,
            appliedCount: totalApplied,
            droppedCount: totalDropped,
            watermarkSeq: currentSeq,
            reason: `LLM consolidate failed: ${err instanceof Error ? err.message : String(err)}`,
          }
        }

        const parsed = parseFactVerdict(rawResponse)
        if (!parsed.ok) {
          return {
            status: 'failed',
            llmCalls: totalLlmCalls,
            appliedCount: totalApplied,
            droppedCount: totalDropped,
            watermarkSeq: currentSeq,
            reason: parsed.reason,
          }
        }

        const translated = translateVerdictsToOps({
          bucket: input.bucket,
          activeEntries,
          candidates,
          payload: parsed.payload,
        })
        totalDropped += translated.dropped.length

        // 每轮 add 预算（默认 5）：超出部分丢弃并计入 dropped，不让模型一次刷满整桶。
        const { ops: budgetedOps, droppedAdds } = capAddsPerCall(
          translated.ops,
          maxAdds - addsThisUpdate,
        )
        totalDropped += droppedAdds
        const addedInOps = budgetedOps.filter((op) => op.op === 'add').length

        // Phase 2: 先尝试整批原子落库；被拒则逐条隔离（D1），
        // 避免一条顽固坏 op 让该 (task, bucket) 永久卡在同一批轮次上。
        const commit = this.commitWithIsolation(
          {
            scope: 'L1',
            project_id: input.projectId,
            trigger_source: input.triggerSource ?? 'task_lifecycle',
            caller: 'memory_agent',
            ops: budgetedOps,
          },
          {
            allowedSourceRefKeys,
            watermark: {
              bucket: input.bucket,
              sourceKey: input.taskId,
              cursorValue: String(maxSeq),
            },
          },
        )

        totalApplied += commit.appliedCount
        addsThisUpdate += addedInOps
        isolatedFailures.push(...commit.failures)

        if (!commit.accepted) {
          return {
            status: 'failed',
            llmCalls: totalLlmCalls,
            appliedCount: totalApplied,
            droppedCount: totalDropped,
            watermarkSeq: currentSeq,
            isolatedFailures,
            reason: commit.reason ?? undefined,
          }
        }

        currentSeq = maxSeq
      }

      return {
        status: budgetExhausted ? 'partial' : 'completed',
        llmCalls: totalLlmCalls,
        appliedCount: totalApplied,
        droppedCount: totalDropped,
        watermarkSeq: currentSeq,
        isolatedFailures,
        reason: budgetExhausted
          ? `LLM call budget ${maxLlmCalls} exhausted; remaining turns deferred`
          : undefined,
      }
    } catch (err) {
      // A1: 异常不逃逸
      return {
        status: 'failed',
        llmCalls: totalLlmCalls,
        appliedCount: totalApplied,
        droppedCount: totalDropped,
        watermarkSeq: currentSeq,
        isolatedFailures,
        reason: `updateL1FromTask error: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  /**
   * 提交降级策略（D1）：整批原子优先；被拒且 op 多于 1 条时逐条隔离提交。
   *
   * 「整批原子」与「不被一条坏 op 永久卡住」不可兼得，这里选择后者：
   * 坏 op 单独被拒并记入 failures，其余落库；水位在最后单独推进，
   * 保证同一批轮次不会反复重烧 LLM。
   */
  /**
   * `applies_to` 收窄（本次决策）：`collaboration-*` 桶只允许 `planner` / `worker`。
   *
   * `router` 现在也能读到这两个桶，但它只判定任务归属、不写代码不产出，没有可违反面；
   * 值集合仍保持两个角色。LLM 仍按旧习惯输出 `router` 时在此确定性剔除，避免死数据入库；
   * 剔空时回落到两个角色（该约束对两位读者都成立，保守取全量，绝不丢约束）。
   */
  private normalizeBatch(batch: MemoryOpBatch): MemoryOpBatch {
    let changed = false
    const ops = batch.ops.map((op): MemoryOp => {
      if (op.bucket !== 'collaboration-habits' && op.bucket !== 'collaboration-preferences') {
        return op
      }
      if (op.op === 'invalidate') return op
      const extra = op.extra
      if (!extra || !Array.isArray(extra.applies_to)) return op
      const raw = extra.applies_to as unknown[]
      const kept = raw.filter(
        (v): v is string => typeof v === 'string' && COLLAB_APPLIES_TO_SET.has(v),
      )
      if (kept.length === raw.length) return op
      changed = true
      const appliesTo = kept.length > 0 ? kept : [...COLLAB_APPLIES_TO]
      return { ...op, extra: { ...extra, applies_to: appliesTo } }
    })
    return changed ? { ...batch, ops } : batch
  }

  private commitWithIsolation(
    batchInput: MemoryOpBatch,
    options: {
      allowedSourceRefKeys?: ReadonlySet<string>
      allowedL1Buckets?: ReadonlySet<L1Bucket>
      trustStoredL1Refs?: boolean
      watermark?: WatermarkAdvance
    },
  ): {
    accepted: boolean
    appliedCount: number
    failures: IsolatedOpFailure[]
    reason: string | null
  } {
    const batch = this.normalizeBatch(batchInput)
    const atomic = this.store.commitBatch(batch, options)
    if (atomic.accepted) {
      return { accepted: true, appliedCount: atomic.appliedCount, failures: [], reason: null }
    }
    if (batch.ops.length <= 1) {
      return { accepted: false, appliedCount: 0, failures: [], reason: atomic.reason }
    }

    // 逐条提交时不带水位：水位只在全部 op 处理完之后单独推进一次
    const { watermark, ...perOpOptions } = options
    const failures: IsolatedOpFailure[] = []
    let appliedCount = 0
    for (const op of batch.ops) {
      const single = this.store.commitBatch({ ...batch, ops: [op] }, perOpOptions)
      if (single.accepted) {
        appliedCount += single.appliedCount
      } else {
        failures.push({ entryKey: op.entry_key, op: op.op, reason: single.reason })
      }
    }

    if (watermark) {
      const advanced = this.store.commitBatch({ ...batch, ops: [] }, { watermark })
      if (!advanced.accepted) {
        return { accepted: false, appliedCount, failures, reason: advanced.reason }
      }
    }

    return { accepted: true, appliedCount, failures, reason: null }
  }

  /**
   * L1 → L2 的「减」通道（D3）与双份消除。
   *
   * 两种失效源：
   * 1. L1 条目被 invalidate / 物理删除 → 派生 L2 条目应失效。
   * 2. L1 条目**因被提升到 L2 而失效**（`PROMOTION_INVALIDATION_PREFIX`）→ 这不算孤儿，
   *    L2 条目本身就是要保留的那一份。
   *
   * 保守边界：主表查不到 L1 条目时，用 `memory_op_log` 还原它的失效原因 ——
   * 带提升前缀视为「活着（已提升）」，其它原因视为「真废弃」；流水里也没有记录
   * （手工改库 / 旧数据）才保守跳过，宁可漏杀不可错杀。
   */
  reconcileL2Orphans(input?: { bucket?: L2Bucket }): {
    status: 'completed' | 'noop' | 'failed'
    invalidated: number
    rejected: IsolatedOpFailure[]
    reason?: string
  } {
    try {
      const actives = this.store.listActiveEntries('L2', undefined, input?.bucket)
      const ops: MemoryOp[] = []
      for (const entry of actives) {
        const l1Refs = entry.sourceRefs.filter((r) => r.kind === 'l1_entry')
        if (l1Refs.length === 0) continue

        let resolvable = true
        let allDead = true
        for (const ref of l1Refs) {
          if (ref.kind !== 'l1_entry') continue
          const l1 = this.store.getEntryById('L1', ref.entry_id, ref.project_id)
          if (!l1) {
            // 主表查不到只有两种可能：项目库被整体删了，或条目已被 `purgeInactive` 硬删。
            if (!this.store.hasProjectDb(ref.project_id)) {
              // 库已不存在 = 项目被删除，引用确定是死的，继续看其余引用
              continue
            }
            // 库还在：用 `memory_op_log` 还原它为什么被删 —— 流水只追加、不随硬删消失。
            // 有提升前缀 = 「提升后被清理」，那条 L2 就是要保留的；不是提升原因
            // = 真的被废弃/淘汰，证据已死。两者以前分不开，只能一律保守跳过，
            // 于是 L2 在正常路径下永远清不掉。
            const reason = this.store.findLastInvalidationReason('L1', ref.project_id, ref.entry_id)
            if (reason === undefined) {
              // 流水里也没有它的失效记录（手工改库 / 旧数据）：无从判断，保守跳过
              resolvable = false
              break
            }
            if (reason.startsWith(PROMOTION_INVALIDATION_PREFIX)) allDead = false
            continue
          }
          const alive =
            l1.status === 'active' ||
            (l1.invalidatedReason ?? '').startsWith(PROMOTION_INVALIDATION_PREFIX)
          if (alive) allDead = false
        }
        if (!resolvable || !allDead) continue

        ops.push({
          op: 'invalidate',
          bucket: entry.bucket,
          entry_key: entry.entryKey,
          reason: 'all source L1 entries are no longer active (orphaned by L1 invalidate)',
        })
      }

      if (ops.length === 0) {
        return { status: 'noop', invalidated: 0, rejected: [] }
      }

      const commit = this.commitWithIsolation(
        { scope: 'L2', trigger_source: 'maintenance', caller: 'memory_agent', ops },
        {},
      )
      return {
        status: commit.accepted ? 'completed' : 'failed',
        invalidated: commit.appliedCount,
        rejected: commit.failures,
        reason: commit.reason ?? undefined,
      }
    } catch (err) {
      return {
        status: 'failed',
        invalidated: 0,
        rejected: [],
        reason: `reconcileL2Orphans error: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  /**
   * 1-by-1 保守去重瘦身（maintenance 模式，迭代上限 + 0-edits 早停 + LLM 调用预算上限）。
   */
  dedupBucket(input: {
    scope: MemoryScope
    projectId?: string
    bucket: MemoryBucket
    maxIterations?: number
    maxLlmCalls?: number
  }): Promise<DedupResult> {
    const lockKey = `${input.scope}::${input.projectId ?? '_global'}::${input.bucket}::dedup`
    return this.enqueueForBucket(lockKey, () => this.runDedupOnce(input, lockKey))
  }

  /** 已问过对的集合（按 scope/project/bucket 隔离） */
  private askedPairsFor(cacheKey: string): Set<string> {
    let set = this.askedDedupPairs.get(cacheKey)
    if (!set) {
      set = new Set<string>()
      this.askedDedupPairs.set(cacheKey, set)
    }
    // 兜底上限：条目反复増删时集合会无界增长，超了就整桶重来（只是再问一遗）
    if (set.size > DEDUP_ASKED_PAIRS_LIMIT) {
      set.clear()
    }
    return set
  }

  /** 合并成功后清掉涉及这两条的记忆（正文已变，旧 keep 结论不再可信） */
  private forgetPairsTouching(set: Set<string>, ids: readonly string[]): void {
    const touched = new Set(ids)
    for (const key of [...set]) {
      const [leftId, rightId] = key.split('::')
      if ((leftId && touched.has(leftId)) || (rightId && touched.has(rightId))) {
        set.delete(key)
      }
    }
  }

  private async runDedupOnce(
    input: {
      scope: MemoryScope
      projectId?: string
      bucket: MemoryBucket
      maxIterations?: number
      maxLlmCalls?: number
    },
    cacheKey: string,
  ): Promise<DedupResult> {
    // B7: active-tasks 不允许走 dedup（由 flows/ 独占生命周期），入口显式拒绝而非伪装 noop
    if (input.bucket === 'active-tasks') {
      return {
        status: 'failed',
        iterationsRun: 0,
        convergedEarly: false,
        mergesApplied: 0,
        llmCalls: 0,
        reason: 'bucket "active-tasks" does not support dedup',
      }
    }

    const maxIterations = Math.max(1, input.maxIterations ?? DEFAULT_MEMORY_CONFIG.pruneMaxIterations)
    const maxLlmCalls = Math.max(1, input.maxLlmCalls ?? DEFAULT_MEMORY_CONFIG.maxLlmCallsPerUpdate)
    const askedPairs = this.askedPairsFor(cacheKey)
    const rejectedReasons: string[] = []
    let iterationsRun = 0
    let mergesApplied = 0
    let llmCalls = 0
    let convergedEarly = false

    try {
      for (let iter = 0; iter < maxIterations; iter++) {
        const active = this.store.listActiveEntries(input.scope, input.projectId, input.bucket)
        if (active.length < 2) {
          convergedEarly = true
          break
        }

        iterationsRun++
        let mergedThisIter = 0
        let budgetExhausted = false
        const consumedIds = new Set<string>()

        for (let i = 0; i < active.length; i++) {
          if (budgetExhausted) break
          const left = active[i]
          if (!left || consumedIds.has(left.id)) continue

          for (let j = i + 1; j < active.length; j++) {
            const right = active[j]
            if (!right || consumedIds.has(right.id)) continue

            const pairKey = `${left.id}::${right.id}`
            if (askedPairs.has(pairKey)) continue

            // 结构化必然 keep：省一次 LLM 调用（user-profile 跨 domain 空转的主因）
            if (isObviousKeep(input.bucket, left, right)) {
              askedPairs.add(pairKey)
              continue
            }

            // C13: LLM 调用预算上限，防止 O(n^2) 失控
            if (llmCalls >= maxLlmCalls) {
              budgetExhausted = true
              break
            }

            llmCalls++
            let raw: string
            try {
              raw = await this.agent.adjudicateDedup({
                mode: 'dedup_adjudicate',
                scope: input.scope,
                bucket: input.bucket,
                left,
                right,
              })
            } catch {
              askedPairs.add(pairKey)
              continue
            }

            const decision = parseDedupDecision(raw)
            if (decision.action !== 'merge') {
              askedPairs.add(pairKey)
              continue
            }

            const rightPrimaryRef = right.sourceRefs[0]
            if (!rightPrimaryRef) {
              askedPairs.add(pairKey)
              continue
            }

            // B4: 合并 extra（collaboration-* 取更严格 severity 与 applies_to 并集）
            const mergedExtra = mergeDedupExtra(input.bucket, left.extra, right.extra)

            const ops: MemoryOp[] = [
              {
                op: 'merge',
                bucket: input.bucket,
                entry_key: left.entryKey,
                title: decision.mergedTitle || left.title,
                body: decision.mergedBody,
                extra: mergedExtra,
                source_ref: rightPrimaryRef,
                extra_source_refs: right.sourceRefs.slice(1),
              },
              {
                op: 'invalidate',
                bucket: input.bucket,
                entry_key: right.entryKey,
                reason: decision.reason || `dedup merged into ${left.entryKey}`,
              },
            ]

            const commit = this.store.commitBatch(
              {
                scope: input.scope,
                // D1: L2 库是全局库，批次携带 project_id 会被 planMemoryBatch 整批拒绝
                project_id: input.scope === 'L1' ? input.projectId : undefined,
                trigger_source: 'maintenance',
                caller: 'memory_agent',
                ops,
              },
              {
                // 合并搬运的是**存量**引用，不是模型新声明的证据：`collaboration-habits`
                // 的 L1 源条目在提升后已按设计失效并硬删，不信任存量引用的话该桶永远合并不了。
                trustStoredL1Refs: true,
              },
            )

            if (commit.accepted) {
              mergedThisIter++
              mergesApplied++
              consumedIds.add(left.id)
              consumedIds.add(right.id)
              // 两侧正文/存活状态已变：涉及它们的旧 keep 结论不再可信
              this.forgetPairsTouching(askedPairs, [left.id, right.id])
              break
            } else {
              askedPairs.add(pairKey)
              rejectedReasons.push(commit.reason)
            }
          }
        }

        if (budgetExhausted) {
          break
        }
        if (mergedThisIter === 0) {
          convergedEarly = true
          break
        }
      }

      // 整批被拒不等于「查无重复」：一次都没落库时必须报 failed，否则调用方永远学不到自己没跑
      if (mergesApplied === 0 && rejectedReasons.length > 0) {
        return {
          status: 'failed',
          iterationsRun,
          convergedEarly,
          mergesApplied,
          llmCalls,
          reason: `all merge commits rejected: ${rejectedReasons[0]}`,
        }
      }

      return {
        status: mergesApplied > 0 ? 'completed' : 'noop',
        iterationsRun,
        convergedEarly,
        mergesApplied,
        llmCalls,
      }
    } catch (err) {
      return {
        status: 'failed',
        iterationsRun,
        convergedEarly: false,
        mergesApplied,
        llmCalls,
        reason: `dedupBucket error: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  /**
   * 单条有效性仲裁（仅 `calibration`）。
   *
   * `workflow` 每次 handoff 对账重建，删除随重建发生，不做单条淘汰；
   * 契约/画像类桶（`collaboration-*`、`user-profile`、`auditor-identity`）**调用即拒绝**：
   * 这类条目是约束与描述，不存在「是否还有价值」这个维度，问它只会得到全 keep 或误删。
   * `calibration` 中的 `project-position` 由代码直接豁免（项目定位没有「过期」态）。
   *
   * 问法是桶专属的，由提示词 `prune_adjudicate` 模式承载，端口只传 entry 与同桶上下文。
   */
  async pruneBucket(input: {
    scope: MemoryScope
    projectId?: string
    bucket: MemoryBucket
    maxLlmCalls?: number
  }): Promise<PruneResult> {
    if (input.scope === 'L1' && !input.projectId) {
      return {
        status: 'failed',
        llmCalls: 0,
        invalidated: 0,
        kept: 0,
        reason: 'L1 pruning requires projectId',
      }
    }
    if (isContractProfileBucket(input.bucket)) {
      return {
        status: 'failed',
        llmCalls: 0,
        invalidated: 0,
        kept: 0,
        reason: `bucket "${input.bucket}" is contract/profile; pruning is not applicable`,
      }
    }
    if (input.bucket === 'workflow') {
      return {
        status: 'failed',
        llmCalls: 0,
        invalidated: 0,
        kept: 0,
        reason:
          'bucket "workflow" is rebuilt atomically on each handoff; single-entry pruning is not applicable',
      }
    }
    if (input.bucket !== 'calibration') {
      return {
        status: 'failed',
        llmCalls: 0,
        invalidated: 0,
        kept: 0,
        reason: `bucket "${input.bucket}" does not support pruning`,
      }
    }
    if (typeof this.agent.adjudicatePrune !== 'function') {
      return {
        status: 'failed',
        llmCalls: 0,
        invalidated: 0,
        kept: 0,
        reason: 'MemoryAgentPort does not implement adjudicatePrune',
      }
    }

    const adjudicatePrune = this.agent.adjudicatePrune.bind(this.agent)
    const maxLlmCalls = Math.max(1, input.maxLlmCalls ?? this.maxLlmCallsPerUpdate)
    let llmCalls = 0
    let invalidated = 0
    let kept = 0
    const toInvalidate: MemoryOp[] = []

    try {
      const actives = this.store.listActiveEntries(
        input.scope,
        input.projectId,
        input.bucket,
      )
      for (const entry of actives) {
        if (llmCalls >= maxLlmCalls) break
        // 项目定位不打分：它没有「过期」态，只会在用户改口时被 supersede 覆盖。
        // 交给 LLM 判会因「是否还有价值」的问法被误删，故代码层直接豁免。
        if (
          input.bucket === 'calibration' &&
          entry.entryKey === PROJECT_POSITION_ENTRY_KEY
        ) {
          kept++
          continue
        }
        llmCalls++
        let raw: string
        try {
          raw = await adjudicatePrune({
            mode: 'prune_adjudicate',
            scope: input.scope,
            bucket: input.bucket,
            entry,
            activeEntries: actives,
          })
        } catch {
          kept++
          continue
        }
        const decision = parsePruneDecision(raw)
        if (decision.action !== 'invalidate') {
          kept++
          continue
        }
        toInvalidate.push({
          op: 'invalidate',
          bucket: input.bucket,
          entry_key: entry.entryKey,
          reason: decision.reason,
        })
      }

      if (toInvalidate.length === 0) {
        return { status: 'noop', llmCalls, invalidated: 0, kept }
      }

      const commit = this.commitWithIsolation(
        {
          scope: input.scope,
          project_id: input.projectId,
          trigger_source: 'maintenance',
          caller: 'memory_agent',
          ops: toInvalidate,
        },
        {},
      )
      invalidated = commit.appliedCount
      return {
        status: commit.accepted ? 'completed' : 'failed',
        llmCalls,
        invalidated,
        kept,
        reason: commit.reason ?? undefined,
      }
    } catch (err) {
      return {
        status: 'failed',
        llmCalls,
        invalidated,
        kept,
        reason: `pruneBucket error: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  /**
   * L1 → L2 全局归纳：只读取 L1 memory_entries（绝不碰 raw_turn.db），
   * 按 seen L1 entry IDs 集合差量计算增量，单事务写入 L2 并紧凑化游标（B6）。
   */
  rollupL1ToL2(input: {
    projectId: string
    sourceL1Buckets: readonly L1Bucket[]
    targetL2Bucket: L2Bucket
  }): Promise<RollupL2Result> {
    const lockKey = `L2::_global::${input.targetL2Bucket}::${input.projectId}`
    return this.enqueueForBucket(lockKey, () => this.runRollupL2Once(input))
  }

  private async runRollupL2Once(input: {
    projectId: string
    sourceL1Buckets: readonly L1Bucket[]
    targetL2Bucket: L2Bucket
  }): Promise<RollupL2Result> {
    let seenCount = 0
    try {
      const wm = this.store.getWatermark('L2', input.targetL2Bucket, input.projectId)
      const parsedSeen = parseStrictSeenIds(wm?.cursorValue)
      if (!parsedSeen.ok) {
        return {
          status: 'failed',
          llmCalls: 0,
          appliedCount: 0,
          droppedCount: 0,
          seenCount: 0,
          reason: parsedSeen.reason,
        }
      }
      const seenIds = parsedSeen.ids
      seenCount = seenIds.size

      const sourceEntries: MemoryEntry[] = []
      for (const l1Bucket of input.sourceL1Buckets) {
        sourceEntries.push(...this.store.listActiveEntries('L1', input.projectId, l1Bucket))
      }

      // 游标语义：记的是「**本目标桶**真正消化过的 L1 条目」，而不是项目里所有 active L1 条目。
      //
      // 三个 L2 桶各自只挂一个 L1 源桶子集（见 `flows/memory-port.ts` 的 `L2_ROLLUPS`）。
      // 若拿全项目 id 铺游标，`auditor-identity` 那轮会把 `collaboration-preferences` 的 id
      // 一并记成「已见过」，下一轮 `collaboration-habits` 就再也看不到自己的条目了。
      const sourceIds = new Set<string>(sourceEntries.map((e) => e.id))
      const newL1Entries = sourceEntries
        .filter((e) => !seenIds.has(e.id))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))

      if (newL1Entries.length === 0) {
        // B6: 即使无新增，也检查是否需要清理已失效 / 不属本源桶的旧 seenId 以紧凑游标
        const compacted = [...seenIds].filter((id) => sourceIds.has(id)).sort()
        if (compacted.length < seenIds.size) {
          this.store.commitBatch(
            {
              scope: 'L2',
              trigger_source: 'l2_rollup',
              caller: 'memory_agent',
              ops: [],
            },
            {
              watermark: {
                bucket: input.targetL2Bucket,
                sourceKey: input.projectId,
                cursorValue: JSON.stringify(compacted),
              },
            },
          )
          seenCount = compacted.length
        }
        return {
          status: 'noop',
          llmCalls: 0,
          appliedCount: 0,
          droppedCount: 0,
          seenCount,
        }
      }

      const candidates: CandidateFact[] = newL1Entries.map((entry, idx) => ({
        factId: `L1_${idx + 1}`,
        text: `${entry.title}：${entry.body}`,
        ts: entry.updatedAt,
        // L2 条目的来源继承自其 L1 证据：worker 来源的 L1 条目派生出的 L2 条目也按 worker 计
        speakerRole: entry.origin === 'worker' ? 'worker' : 'user',
        sourceRef: {
          kind: 'l1_entry',
          project_id: input.projectId,
          entry_id: entry.id,
        },
      }))
      const allowedSourceRefKeys = new Set(
        candidates.map((c) => serializeSourceRefKey(c.sourceRef)),
      )
      const activeL2 = this.store.listActiveEntries('L2', undefined, input.targetL2Bucket)

      let rawResponse: string
      try {
        rawResponse = await this.agent.consolidate({
          mode: 'consolidate',
          scope: 'L2',
          bucket: input.targetL2Bucket,
          mission: BUCKET_MISSIONS[input.targetL2Bucket],
          activeEntries: activeL2,
          candidates,
          capacityHint: formatCapacityHint(activeL2.length, this.softLimit),
          maxAdds: this.maxAddsPerCall,
          taskNote: ROLLUP_TASK_NOTE,
        })
      } catch (err) {
        return {
          status: 'failed',
          llmCalls: 1,
          appliedCount: 0,
          droppedCount: 0,
          seenCount,
          reason: `LLM rollup failed: ${err instanceof Error ? err.message : String(err)}`,
        }
      }

      const parsed = parseFactVerdict(rawResponse)
      if (!parsed.ok) {
        return {
          status: 'failed',
          llmCalls: 1,
          appliedCount: 0,
          droppedCount: 0,
          seenCount,
          reason: parsed.reason,
        }
      }

      const translated = translateVerdictsToOps({
        bucket: input.targetL2Bucket,
        activeEntries: activeL2,
        candidates,
        payload: parsed.payload,
      })

      // 每轮 add 预算对 L2 同样生效
      const { ops: budgetedOps, droppedAdds, droppedOps } = capAddsPerCall(
        translated.ops,
        this.maxAddsPerCall,
      )
      const droppedCount = translated.dropped.length + droppedAdds

      /*
       * 游标只记这一轮**真的消化过**的候选。
       *
       * 被 add 预算截掉的候选并没有进 L2（`droppedCount` 里能看到），却仍在
       * `newL1Entries` 里 —— 把它们的 id 也写进游标，等于宣告「这条证据已经提炼完了」，
       * 以后每轮差集都把它们当已读滤掉，记忆静默永久丢失。
       *
       * 注意与「逐条隔离时被拒的 op」的区别：那是**模型给不出合法 op**（例如撞了
       * 正文防重护栏），重试大概率还是同一条坏 op。这类候选计入已消化并出现在
       * `isolatedFailures` 里 —— 宁可丢一条、也不让一个坏候选永久卡住整个项目的提升。
       */
      const deferredL1Ids = new Set<string>()
      for (const op of droppedOps) {
        const ref = op.source_ref
        if (ref?.kind === 'l1_entry' && ref.project_id === input.projectId) {
          deferredL1Ids.add(ref.entry_id)
        }
      }
      const nextSeen = [
        // 已消化的老 id：只留本源桶里仍 active 的（B6 紧凑化 + 清掉跨桶污染）
        ...[...seenIds].filter((id) => sourceIds.has(id)),
        // 本轮候选：把被预算截掉的剔除，留给下一轮重新提炼
        ...newL1Entries.map((e) => e.id).filter((id) => !deferredL1Ids.has(id)),
      ]
        .filter((id, idx, all) => all.indexOf(id) === idx)
        .sort()

      const commit = this.commitWithIsolation(
        {
          scope: 'L2',
          trigger_source: 'l2_rollup',
          caller: 'memory_agent',
          ops: budgetedOps,
        },
        {
          allowedSourceRefKeys,
          allowedL1Buckets: new Set(input.sourceL1Buckets),
          watermark: {
            bucket: input.targetL2Bucket,
            sourceKey: input.projectId,
            cursorValue: JSON.stringify(nextSeen),
          },
        },
      )

      if (!commit.accepted) {
        return {
          status: 'failed',
          llmCalls: 1,
          appliedCount: 0,
          droppedCount,
          seenCount,
          isolatedFailures: commit.failures,
          reason: commit.reason ?? undefined,
        }
      }

      // L2 契约/画像桶：worker 来源条目受上界约束，超出部分先失效再物理删除。
      // 用户亲口确认的条目永不计入、永不淘汰。
      let boundEnforced = 0
      if (isContractProfileBucket(input.targetL2Bucket)) {
        const bound = this.store.enforceWorkerBound({
          scope: 'L2',
          bucket: input.targetL2Bucket,
          limit: this.l2WorkerEntryLimit,
        })
        boundEnforced = bound.purged
      }

      // 消除 L1/L2 双份：被 L2 条目实际引用了的 L1 源条目，在此失效。
      // 只有真的被提升（L2 有条目引用它）才失效；判 unrelated / momentary 的不动。
      const promotedL1 = this.collectPromotedL1Entries(input.projectId, input.targetL2Bucket)
      const promotedInvalidated = this.invalidatePromotedL1(
        input.projectId,
        newL1Entries,
        promotedL1,
        input.targetL2Bucket,
      )

      return {
        status: 'completed',
        llmCalls: 1,
        appliedCount: commit.appliedCount,
        droppedCount,
        seenCount: nextSeen.length,
        boundEnforced,
        l1Invalidated: promotedInvalidated,
        ...(commit.failures.length > 0 ? { isolatedFailures: commit.failures } : {}),
      }
    } catch (err) {
      return {
        status: 'failed',
        llmCalls: 0,
        appliedCount: 0,
        droppedCount: 0,
        seenCount,
        reason: `rollupL1ToL2 error: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  /** 目标 L2 桶当前所有 active 条目引用的 L1 entry id 集合 */
  private collectPromotedL1Entries(projectId: string, targetL2Bucket: L2Bucket): Set<string> {
    const ids = new Set<string>()
    for (const l2 of this.store.listActiveEntries('L2', undefined, targetL2Bucket)) {
      for (const ref of l2.sourceRefs) {
        if (ref.kind === 'l1_entry' && ref.project_id === projectId) ids.add(ref.entry_id)
      }
    }
    return ids
  }

  /**
   * 把「已被 L2 引用」的 L1 源条目失效，消除 L1/L2 双份。
   *
   * 只动本次送审的候选条目（`candidates`），且只动确实被引用的那些。
   * 失效原因带 `PROMOTION_INVALIDATION_PREFIX`，供 `reconcileL2Orphans` 区分。
   */
  private invalidatePromotedL1(
    projectId: string,
    candidates: readonly MemoryEntry[],
    promotedIds: ReadonlySet<string>,
    targetL2Bucket: L2Bucket,
  ): number {
    const targets = candidates.filter(
      (e) =>
        promotedIds.has(e.id) &&
        // 读者集合不被覆盖时**绝不**失效：那会让某些角色永久看不到这条记忆
        promotionCoversReaders(e.bucket, targetL2Bucket),
    )
    if (targets.length === 0) return 0

    let invalidated = 0
    for (const entry of targets) {
      const res = this.store.commitBatch({
        scope: 'L1',
        project_id: projectId,
        trigger_source: 'l2_rollup',
        caller: 'memory_agent',
        ops: [
          {
            op: 'invalidate',
            bucket: entry.bucket,
            entry_key: entry.entryKey,
            reason: `${PROMOTION_INVALIDATION_PREFIX}(survives in L2 as its source entry)`,
          },
        ],
      })
      if (res.accepted) invalidated += res.appliedCount
    }
    return invalidated
  }
}
