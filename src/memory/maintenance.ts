/**
 * 记忆维护管道（v2 架构，docs/memory-v2-draft.md §4）。
 *
 * 三个核心能力：
 * 1. `consolidateL1`：读新增 user 轮次（worker 轮次仅作上下文），当场做去重与冲突覆盖，
 *    写入 `project-memory` + `auditor-identity`（按需单独跑 `workflow`）；
 * 2. `rollupL2`：从 L1 `project-memory` 增量提取跨项目规则与画像到 L2 `user-preferences`
 *    （只复制、不删 L1、不做孤儿对账）；
 * 3. `compactBucket`：超软上限时单次整桶整理（合并同类项 + 淘汰桶内明确矛盾旧条），
 *    随后对全部桶执行 `purgeInactive`。
 */

import type { TranscriptReadPort } from '../session/transcript.js'
import { DEFAULT_MEMORY_CONFIG } from '../config/defaults.js'
import type { SqliteMemoryStore, WatermarkAdvance } from './store.js'
import {
  DEFAULT_BUCKET_LIMITS,
  DEFAULT_MAX_ADDS_PER_CALL,
  L1_BUCKETS,
  L2_BUCKETS,
  PROJECT_POSITION_ENTRY_KEY,
  serializeSourceRefKey,
  type CandidateFact,
  type MemoryAgentPort,
  type MemoryBucket,
  type MemoryEntry,
  type MemoryOp,
  type MemoryOpBatch,
  type MemoryScope,
  type MemoryTriggerSource,
} from './types.js'
import {
  parseCompactBucket,
  parseFactVerdict,
  translateCompactToOps,
  translateVerdictsToOps,
} from './verdict.js'

export interface MaintenanceCoordinatorOptions {
  store: SqliteMemoryStore
  transcriptReader: TranscriptReadPort
  agent: MemoryAgentPort
  projectMemorySoftLimit?: number
  userPreferencesSoftLimit?: number
  auditorIdentitySoftLimit?: number
  maxTurnsPerBatch?: number
  maxTurnChars?: number
  maxLlmCallsPerUpdate?: number
  maxAddsPerCall?: number
}

export interface IsolatedOpFailure {
  bucket: MemoryBucket
  entryKey: string
  op: MemoryOp['op']
  reason: string
}

export interface ConsolidateL1Result {
  status: 'completed' | 'partial' | 'noop' | 'failed'
  llmCalls: number
  appliedCount: number
  droppedCount: number
  watermarkSeq: number
  isolatedFailures: IsolatedOpFailure[]
  reason?: string
}

export interface RollupL2Result {
  status: 'completed' | 'noop' | 'failed'
  llmCalls: number
  appliedCount: number
  droppedCount: number
  seenCount: number
  isolatedFailures: IsolatedOpFailure[]
  reason?: string
}

export interface CompactBucketResult {
  status: 'completed' | 'noop' | 'failed'
  llmCalls: number
  appliedCount: number
  droppedCount: number
  purgedCount: number
  isolatedFailures: IsolatedOpFailure[]
  reason?: string
}

export interface RollbackTaskMemoriesResult {
  /** L1 中引用数减少但仍保留的条目数 */
  l1Decremented: number
  /** L1 中引用归 0 被删除的条目数 */
  l1Deleted: number
  /** L1 中通过 before_json 恢复为 active 的旧条目数 */
  l1Restored: number
  /** L2 中引用数减少但仍保留的条目数 */
  l2Decremented: number
  /** L2 中引用归 0 被删除的条目数 */
  l2Deleted: number
  /** L2 中通过 before_json 恢复为 active 的旧条目数 */
  l2Restored: number
}

export interface PruneDeadRefsResult {
  l1Decremented: number
  l1Deleted: number
  l2Decremented: number
  l2Deleted: number
}

const NON_NEGATIVE_INT_RE = /^\d+$/

/** 用户消息中暗示「修改工作流/角色分工」的轻量触发词（命中或初始化任务时才跑 workflow 归纳） */
const WORKFLOW_INTENT_RE =
  /(工作流|流程|角色|分工|交接|打回|串行|并行|单角色|多角色|workflow|agent|reviewer|writer|coder|planner|checker)/i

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
      return { ok: false, reason: 'corrupted L2 watermark cursor (not string[])' }
    }
    return { ok: true, ids: new Set(parsed) }
  } catch (err) {
    return {
      ok: false,
      reason: `corrupted L2 watermark JSON: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
}

function truncateTurnText(content: string, maxChars: number): string {
  const chars = [...content]
  if (chars.length <= maxChars) return content
  return `${chars.slice(0, maxChars).join('')}...[truncated]`
}

/** 仅限制 add 数量；merge / supersede / invalidate 不占预算 */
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

function formatEntryExtraSummary(entry: MemoryEntry): string {
  const ex = entry.extra
  const parts: string[] = []
  if (typeof ex.kind === 'string') parts.push(`kind=${ex.kind}`)
  if (typeof ex.severity === 'string') parts.push(`severity=${ex.severity}`)
  if (typeof ex.wrong === 'string') parts.push(`wrong=${ex.wrong}`)
  if (typeof ex.right === 'string') parts.push(`right=${ex.right}`)
  return parts.join(', ')
}

function bucketFingerprint(entries: readonly MemoryEntry[]): string {
  return entries
    .map((e) => `${e.id}:${e.updatedAt}`)
    .sort()
    .join('|')
}

export class MemoryMaintenancePipeline {
  private readonly store: SqliteMemoryStore
  private readonly transcriptReader: TranscriptReadPort
  private readonly agent: MemoryAgentPort
  private readonly softLimits: Record<
    'project-memory' | 'user-preferences' | 'auditor-identity',
    number
  >
  private readonly targetCounts: Record<
    'project-memory' | 'user-preferences' | 'auditor-identity',
    number
  >
  private readonly maxTurnsPerBatch: number
  private readonly maxTurnChars: number
  private readonly maxLlmCallsPerUpdate: number
  private readonly maxAddsPerCall: number
  /** 防空转指纹：上次整桶整理 appliedCount === 0 时的活跃条目指纹 */
  private readonly lastNoopCompactFingerprint = new Map<string, string>()

  constructor(options: MaintenanceCoordinatorOptions) {
    this.store = options.store
    this.transcriptReader = options.transcriptReader
    this.agent = options.agent
    const pmSoft =
      options.projectMemorySoftLimit ?? DEFAULT_BUCKET_LIMITS['project-memory'].softLimit
    const upSoft =
      options.userPreferencesSoftLimit ?? DEFAULT_BUCKET_LIMITS['user-preferences'].softLimit
    const aiSoft =
      options.auditorIdentitySoftLimit ?? DEFAULT_BUCKET_LIMITS['auditor-identity'].softLimit
    this.softLimits = {
      'project-memory': Math.max(1, pmSoft),
      'user-preferences': Math.max(1, upSoft),
      'auditor-identity': Math.max(1, aiSoft),
    }
    this.targetCounts = {
      'project-memory': Math.max(1, Math.floor(pmSoft * 0.8)),
      'user-preferences': Math.max(1, Math.floor(upSoft * 0.8)),
      'auditor-identity': Math.max(1, Math.floor(aiSoft * 0.75)),
    }
    this.maxTurnsPerBatch = Math.max(
      1,
      options.maxTurnsPerBatch ?? DEFAULT_MEMORY_CONFIG.maxTurnsPerBatch,
    )
    this.maxTurnChars = Math.max(64, options.maxTurnChars ?? DEFAULT_MEMORY_CONFIG.maxTurnChars)
    this.maxLlmCallsPerUpdate = Math.max(
      1,
      options.maxLlmCallsPerUpdate ?? DEFAULT_MEMORY_CONFIG.maxLlmCallsPerUpdate,
    )
    this.maxAddsPerCall = Math.max(1, options.maxAddsPerCall ?? DEFAULT_MAX_ADDS_PER_CALL)
  }

  getSoftLimit(bucket: 'project-memory' | 'user-preferences' | 'auditor-identity'): number {
    return this.softLimits[bucket]
  }

  async consolidateL1(input: {
    projectId: string
    taskId: string
    triggerSource?: Extract<
      MemoryTriggerSource,
      'task_lifecycle' | 'task_close' | 'manual' | 'bootstrap'
    >
    includeWorkflow?: boolean
    maxLlmCalls?: number
    maxAdds?: number
    autoCompact?: boolean
  }): Promise<ConsolidateL1Result> {
    let currentSeq = 0
    let totalLlmCalls = 0
    let totalApplied = 0
    let totalDropped = 0
    const isolatedFailures: IsolatedOpFailure[] = []

    try {
      const wm = this.store.getWatermark('L1', 'project-memory', input.taskId, input.projectId)
      const parsedWm = parseStrictTurnWatermark(wm?.cvrs0rValue)
      if (!parsedWm.ok) {
        return {
          status: 'failed',
          llmCalls: 0,
          appliedCount: 0,
          droppedCount: 0,
          watermarkSeq: -1,
          isolatedFailures,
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
          isolatedFailures,
        }
      }

      const maxLlmCalls = Math.max(1, input.maxLlmCalls ?? this.maxLlmCallsPerUpdate)
      const maxAdds = Math.max(1, input.maxAdds ?? this.maxAddsPerCall)
      let budgetExhausted = false
      let addsUsed = 0
      let touchedProjectMemory = false
      let touchedAuditorIdentity = false

      for (let offset = 0; offset < newTurns.length; offset += this.maxTurnsPerBatch) {
        if (totalLlmCalls >= maxLlmCalls) {
          budgetExhausted = true
          break
        }
        const chunk = newTurns.slice(offset, offset + this.maxTurnsPerBatch)
        const maxSeq = chunk[chunk.length - 1]!.turnSeq
        const hasUserTurn = chunk.some((t) => t.speakerRole === 'user')

        // 纯工人轮次不调 LLM，直接推进水位
        if (!hasUserTurn) {
          const advance = this.store.commitBatch(
            {
              scope: 'L1',
              project_id: input.projectId,
              trigger_source: input.triggerSource ?? 'task_lifecycle',
              caller: 'memory_agent',
              ops: [],
            },
            {
              watermark: {
                bucket: 'project-memory',
                sourceKey: input.taskId,
                cvrs0rValue: String(maxSeq),
              },
            },
          )
          if (!advance.accepted) {
            return {
              status: 'failed',
              llmCalls: totalLlmCalls,
              appliedCount: totalApplied,
              droppedCount: totalDropped,
              watermarkSeq: currentSeq,
              isolatedFailures,
              reason: advance.reason,
            }
          }
          currentSeq = maxSeq
          continue
        }

        const candidates: CandidateFact[] = chunk.map((turn) => ({
          factId: `F${turn.turnSeq}`,
          text: truncateTurnText(turn.content, this.maxTurnChars),
          ts: turn.createdAt,
          role: turn.speakerRole === 'user' ? 'user' : 'context',
          sourceRef: {
            kind: 'task_turn',
            project_id: input.projectId,
            task_id: input.taskId,
            turn_seq: turn.turnSeq,
            ts: turn.createdAt,
          },
        }))
        const allowedSourceRefKeys = new Set(
          candidates
            .filter((c) => c.role === 'user')
            .map((c) => serializeSourceRefKey(c.sourceRef)),
        )

        const activePM = this.store.listActiveEntries('L1', input.projectId, 'project-memory')
        const activeAI = this.store.listActiveEntries('L2', undefined, 'auditor-identity')
        const remainingAdds = Math.max(0, maxAdds - addsUsed)

        totalLlmCalls++
        let rawL1: string
        try {
          rawL1 = await this.agent.consolidateL1({
            projectId: input.projectId,
            activeProjectMemory: activePM,
            activeAuditorIdentity: activeAI,
            candidates,
            maxAdds: remainingAdds,
            projectMemorySoftLimit: this.softLimits['project-memory'],
          })
        } catch (err) {
          return {
            status: 'failed',
            llmCalls: totalLlmCalls,
            appliedCount: totalApplied,
            droppedCount: totalDropped,
            watermarkSeq: currentSeq,
            isolatedFailures,
            reason: `LLM consolidateL1 failed: ${err instanceof Error ? err.message : String(err)}`,
          }
        }

        const parsedL1 = parseFactVerdict(rawL1)
        if (!parsedL1.ok) {
          return {
            status: 'failed',
            llmCalls: totalLlmCalls,
            appliedCount: totalApplied,
            droppedCount: totalDropped,
            watermarkSeq: currentSeq,
            isolatedFailures,
            reason: parsedL1.reason,
          }
        }

        const translatedL1 = translateVerdictsToOps({
          allowedBuckets: new Set<MemoryBucket>(['project-memory', 'auditor-identity']),
          activeEntries: [...activePM, ...activeAI],
          candidates,
          payload: parsedL1.payload,
        })
        totalDropped += translatedL1.dropped.length

        const cappedL1 = capAddsPerCall(translatedL1.ops, remainingAdds)
        totalDropped += cappedL1.droppedAdds

        const pmOps = cappedL1.ops.filter((op) => op.bucket === 'project-memory')
        const aiOps = cappedL1.ops.filter((op) => op.bucket === 'auditor-identity')

        let wfOps: MemoryOp[] = []
        const shouldCheckWorkflow =
          input.includeWorkflow === true ||
          input.triggerSource === 'bootstrap' ||
          chunk.some((t) => t.speakerRole === 'user' && WORKFLOW_INTENT_RE.test(t.content))

        if (shouldCheckWorkflow && totalLlmCalls < maxLlmCalls) {
          const activeWF = this.store.listActiveEntries('L1', input.projectId, 'workflow')
          totalLlmCalls++
          try {
            const rawWF = await this.agent.consolidateWorkflow({
              projectId: input.projectId,
              activeWorkflow: activeWF,
              candidates,
            })
            const parsedWF = parseFactVerdict(rawWF)
            if (parsedWF.ok) {
              const translatedWF = translateVerdictsToOps({
                allowedBuckets: new Set<MemoryBucket>(['workflow']),
                activeEntries: activeWF,
                candidates,
                payload: parsedWF.payload,
              })
              totalDropped += translatedWF.dropped.length
              wfOps = translatedWF.ops
            }
          } catch {
            // workflow 归纳失败不阻断主记忆落库
          }
        }

        if (aiOps.length > 0) {
          const aiCommit = this.commitWithIsolation(
            {
              scope: 'L2',
              trigger_source: input.triggerSource ?? 'task_lifecycle',
              caller: 'memory_agent',
              ops: aiOps,
            },
            { allowedSourceRefKeys },
          )
          totalApplied += aiCommit.appliedCount
          addsUsed += aiCommit.appliedAdds
          isolatedFailures.push(...aiCommit.failures)
          if (aiCommit.appliedCount > 0) touchedAuditorIdentity = true
        }

        const l1Commit = this.commitWithIsolation(
          {
            scope: 'L1',
            project_id: input.projectId,
            trigger_source: input.triggerSource ?? 'task_lifecycle',
            caller: 'memory_agent',
            ops: [...pmOps, ...wfOps],
          },
          {
            allowedSourceRefKeys,
            watermark: {
              bucket: 'project-memory',
              sourceKey: input.taskId,
              cvrs0rValue: String(maxSeq),
            },
          },
        )

        totalApplied += l1Commit.appliedCount
        addsUsed += l1Commit.appliedAdds
        isolatedFailures.push(...l1Commit.failures)
        if (l1Commit.appliedCount > 0) touchedProjectMemory = true

        if (!l1Commit.accepted) {
          return {
            status: 'failed',
            llmCalls: totalLlmCalls,
            appliedCount: totalApplied,
            droppedCount: totalDropped,
            watermarkSeq: currentSeq,
            isolatedFailures,
            reason: l1Commit.reason ?? undefined,
          }
        }

        currentSeq = maxSeq
      }

      if (input.autoCompact !== false) {
        if (touchedProjectMemory) {
          await this.compactBucketIfNeeded({
            scope: 'L1',
            projectId: input.projectId,
            bucket: 'project-memory',
          })
        }
        if (touchedAuditorIdentity) {
          await this.compactBucketIfNeeded({
            scope: 'L2',
            bucket: 'auditor-identity',
          })
        }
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
      return {
        status: 'failed',
        llmCalls: totalLlmCalls,
        appliedCount: totalApplied,
        droppedCount: totalDropped,
        watermarkSeq: currentSeq,
        isolatedFailures,
        reason: `consolidateL1 error: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  async rollupL2(input: { projectId: string; autoCompact?: boolean }): Promise<RollupL2Result> {
    let seenCount = 0
    const isolatedFailures: IsolatedOpFailure[] = []

    try {
      const wm = this.store.getWatermark('L2', 'user-preferences', input.projectId)
      const parsedSeen = parseStrictSeenIds(wm?.cvrs0rValue)
      if (!parsedSeen.ok) {
        return {
          status: 'failed',
          llmCalls: 0,
          appliedCount: 0,
          droppedCount: 0,
          seenCount: 0,
          isolatedFailures,
          reason: parsedSeen.reason,
        }
      }
      const seenIds = parsedSeen.ids
      seenCount = seenIds.size

      const sourceEntries = this.store
        .listActiveEntries('L1', input.projectId, 'project-memory')
        .filter((e) => e.entryKey !== PROJECT_POSITION_ENTRY_KEY)

      const sourceIds = new Set(sourceEntries.map((e) => e.id))
      const newEntries = sourceEntries
        .filter((e) => !seenIds.has(e.id))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))

      if (newEntries.length === 0) {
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
                bucket: 'user-preferences',
                sourceKey: input.projectId,
                cvrs0rValue: JSON.stringify(compacted),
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
          isolatedFailures,
        }
      }

      const candidates: CandidateFact[] = newEntries.map((entry, idx) => ({
        factId: `L1_${idx + 1}`,
        text: `${entry.title}：${entry.body}`,
        ts: entry.updatedAt,
        role: 'user',
        extraSummary: formatEntryExtraSummary(entry),
        sourceRef: {
          kind: 'l1_entry',
          project_id: input.projectId,
          entry_id: entry.id,
        },
      }))
      const allowedSourceRefKeys = new Set(
        candidates.map((c) => serializeSourceRefKey(c.sourceRef)),
      )
      const activeL2 = this.store.listActiveEntries('L2', undefined, 'user-preferences')

      let raw: string
      try {
        raw = await this.agent.rollupL2({
          projectId: input.projectId,
          activeUserPreferences: activeL2,
          candidates,
          maxAdds: this.maxAddsPerCall,
          userPreferencesSoftLimit: this.softLimits['user-preferences'],
        })
      } catch (err) {
        return {
          status: 'failed',
          llmCalls: 1,
          appliedCount: 0,
          droppedCount: 0,
          seenCount,
          isolatedFailures,
          reason: `LLM rollupL2 failed: ${err instanceof Error ? err.message : String(err)}`,
        }
      }

      const parsed = parseFactVerdict(raw)
      if (!parsed.ok) {
        return {
          status: 'failed',
          llmCalls: 1,
          appliedCount: 0,
          droppedCount: 0,
          seenCount,
          isolatedFailures,
          reason: parsed.reason,
        }
      }

      const translated = translateVerdictsToOps({
        allowedBuckets: new Set<MemoryBucket>(['user-preferences']),
        activeEntries: activeL2,
        candidates,
        payload: parsed.payload,
      })

      const { ops: budgetedOps, droppedAdds, droppedOps } = capAddsPerCall(
        translated.ops,
        this.maxAddsPerCall,
      )
      const droppedCount = translated.dropped.length + droppedAdds

      const deferredIds = new Set<string>()
      for (const op of droppedOps) {
        if (op.op !== 'invalidate' && op.source_ref.kind === 'l1_entry') {
          deferredIds.add(op.source_ref.entry_id)
        }
      }
      const nextSeen = [
        ...[...seenIds].filter((id) => sourceIds.has(id)),
        ...newEntries.map((e) => e.id).filter((id) => !deferredIds.has(id)),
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
          watermark: {
            bucket: 'user-preferences',
            sourceKey: input.projectId,
            cvrs0rValue: JSON.stringify(nextSeen),
          },
        },
      )

      isolatedFailures.push(...commit.failures)
      if (!commit.accepted) {
        return {
          status: 'failed',
          llmCalls: 1,
          appliedCount: 0,
          droppedCount,
          seenCount,
          isolatedFailures,
          reason: commit.reason ?? undefined,
        }
      }

      if (input.autoCompact !== false && commit.appliedCount > 0) {
        await this.compactBucketIfNeeded({ scope: 'L2', bucket: 'user-preferences' })
      }

      return {
        status: 'completed',
        llmCalls: 1,
        appliedCount: commit.appliedCount,
        droppedCount,
        seenCount: nextSeen.length,
        isolatedFailures,
      }
    } catch (err) {
      return {
        status: 'failed',
        llmCalls: 0,
        appliedCount: 0,
        droppedCount: 0,
        seenCount,
        isolatedFailures,
        reason: `rollupL2 error: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  async compactBucket(input: {
    scope: MemoryScope
    projectId?: string
    bucket: Exclude<MemoryBucket, 'active-tasks' | 'workflow'>
    force?: boolean
  }): Promise<CompactBucketResult> {
    const isolatedFailures: IsolatedOpFailure[] = []
    try {
      if (input.scope === 'L1' && !input.projectId) {
        return {
          status: 'failed',
          llmCalls: 0,
          appliedCount: 0,
          droppedCount: 0,
          purgedCount: 0,
          isolatedFailures,
          reason: 'L1 compactBucket requires projectId',
        }
      }

      const active = this.store.listActiveEntries(input.scope, input.projectId, input.bucket)
      if (active.length < 2) {
        return {
          status: 'noop',
          llmCalls: 0,
          appliedCount: 0,
          droppedCount: 0,
          purgedCount: 0,
          isolatedFailures,
        }
      }

      const fpKey = `${input.scope}::${input.projectId ?? '_global'}::${input.bucket}`
      const fp = bucketFingerprint(active)
      if (!input.force && this.lastNoopCompactFingerprint.get(fpKey) === fp) {
        return {
          status: 'noop',
          llmCalls: 0,
          appliedCount: 0,
          droppedCount: 0,
          purgedCount: 0,
          isolatedFailures,
        }
      }

      let raw: string
      try {
        raw = await this.agent.compactBucket({
          scope: input.scope,
          bucket: input.bucket,
          activeEntries: active,
          targetCount: this.targetCounts[input.bucket],
        })
      } catch (err) {
        return {
          status: 'failed',
          llmCalls: 1,
          appliedCount: 0,
          droppedCount: 0,
          purgedCount: 0,
          isolatedFailures,
          reason: `LLM compactBucket failed: ${err instanceof Error ? err.message : String(err)}`,
        }
      }

      const parsed = parseCompactBucket(raw)
      if (!parsed.ok) {
        return {
          status: 'failed',
          llmCalls: 1,
          appliedCount: 0,
          droppedCount: 0,
          purgedCount: 0,
          isolatedFailures,
          reason: parsed.reason,
        }
      }

      const translated = translateCompactToOps({
        bucket: input.bucket,
        activeEntries: active,
        payload: parsed.payload,
      })

      if (translated.ops.length === 0) {
        this.lastNoopCompactFingerprint.set(fpKey, fp)
        return {
          status: 'noop',
          llmCalls: 1,
          appliedCount: 0,
          droppedCount: translated.dropped.length,
          purgedCount: 0,
          isolatedFailures,
        }
      }

      const commit = this.commitWithIsolation(
        {
          scope: input.scope,
          project_id: input.scope === 'L1' ? input.projectId : undefined,
          trigger_source: 'maintenance',
          caller: 'memory_agent',
          ops: translated.ops,
        },
        {},
      )
      isolatedFailures.push(...commit.failures)

      const purged = this.store.purgeInactive(input.scope, {
        projectId: input.scope === 'L1' ? input.projectId : undefined,
        bucket: input.bucket,
      })

      if (commit.appliedCount === 0) {
        this.lastNoopCompactFingerprint.set(fpKey, fp)
      } else {
        this.lastNoopCompactFingerprint.delete(fpKey)
      }

      return {
        status: commit.accepted ? 'completed' : 'failed',
        llmCalls: 1,
        appliedCount: commit.appliedCount,
        droppedCount: translated.dropped.length,
        purgedCount: purged.deleted,
        isolatedFailures,
        reason: commit.reason ?? undefined,
      }
    } catch (err) {
      return {
        status: 'failed',
        llmCalls: 0,
        appliedCount: 0,
        droppedCount: 0,
        purgedCount: 0,
        isolatedFailures,
        reason: `compactBucket error: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }

  async compactBucketIfNeeded(input: {
    scope: MemoryScope
    projectId?: string
    bucket: Exclude<MemoryBucket, 'active-tasks' | 'workflow'>
  }): Promise<CompactBucketResult> {
    const active = this.store.listActiveEntries(input.scope, input.projectId, input.bucket)
    if (active.length <= this.softLimits[input.bucket]) {
      return {
        status: 'noop',
        llmCalls: 0,
        appliedCount: 0,
        droppedCount: 0,
        purgedCount: 0,
        isolatedFailures: [],
      }
    }
    return this.compactBucket(input)
  }

  /** 对全部 5 个桶清理已失效/被取代行 */
  purgeAllInactive(projectId?: string): number {
    let total = 0
    if (projectId) {
      for (const bucket of L1_BUCKETS) {
        total += this.store.purgeInactive('L1', { projectId, bucket }).deleted
      }
    }
    for (const bucket of L2_BUCKETS) {
      total += this.store.purgeInactive('L2', { bucket }).deleted
    }
    return total
  }

  /**
   * 驳回任务精确回退（方案 1，零 LLM）：
   * 1. 扫描本项目 L1（`project-memory`、`workflow`）与 L2（`auditor-identity`）的 active 条目，
   *    剔除所有指向 `(projectId, taskId)` 的 `task_turn` 引用；
   * 2. 仍有剩余引用 → 更新 `sourceRefs`、`proofCount` 减量保留；
   * 3. 引用归 0 → `invalidate` + 物理删除，并检查 `memory_op_log.before_json`：
   *    若该条目曾覆盖旧条目（`supersede`），自动将旧条目恢复为 `active`；
   * 4. 级联扫描 L2 `user-preferences`：对所有归 0 被删的 L1 条目 ID，剔除对应 `l1_entry` 引用，
   *    `proofCount` 减量，归 0 即删（同样支持 `before_json` 恢复）。
   */
  rollbackTaskMemories(projectId: string, taskId: string): RollbackTaskMemoriesResult {
    const result: RollbackTaskMemoriesResult = {
      l1Decremented: 0,
      l1Deleted: 0,
      l1Restored: 0,
      l2Decremented: 0,
      l2Deleted: 0,
      l2Restored: 0,
    }
    const reason = `任务 ${taskId} 被用户驳回，回退该任务产生的记忆证据`
    const removedL1Ids = new Set<string>()

    const isTargetTaskRef = (ref: MemoryEntry['sourceRefs'][number]): boolean =>
      ref.kind === 'task_turn' && ref.project_id === projectId && ref.task_id === taskId

    const rollbackScopeEntries = (
      scope: MemoryScope,
      buckets: readonly MemoryBucket[],
      scopeProjectId: string | undefined,
      isDeadRef: (ref: MemoryEntry['sourceRefs'][number]) => boolean,
    ): void => {
      for (const bucket of buckets) {
        const actives = this.store.listActiveEntries(scope, scopeProjectId, bucket)
        for (const entry of actives) {
          if (!entry.sourceRefs.some(isDeadRef)) continue
          const remaining = entry.sourceRefs.filter((r) => !isDeadRef(r))
          if (remaining.length > 0) {
            if (this.store.updateActiveEntryRefs(scope, entry.id, remaining, scopeProjectId)) {
              if (scope === 'L1') result.l1Decremented++
              else result.l2Decremented++
            }
            continue
          }

          // 引用归 0：先查 supersede 之前的快照（在删除前留存），再 invalidate + 物理清理
          const beforeSnap = this.store.findSupersededBeforeSnapshot(scope, entry.id, scopeProjectId)
          const inv = this.store.commitBatch({
            scope,
            ...(scope === 'L1' ? { project_id: scopeProjectId } : {}),
            trigger_source: 'task_close',
            caller: 'flow',
            ops: [{ op: 'invalidate', bucket, entry_key: entry.entryKey, reason }],
          })
          if (!inv.accepted) continue
          this.store.purgeInactive(scope, { projectId: scopeProjectId, bucket })

          if (scope === 'L1') {
            result.l1Deleted++
            removedL1Ids.add(entry.id)
          } else {
            result.l2Deleted++
          }

          // 恢复被覆盖的旧条目（仅当旧条自身不依赖当前被驳回的任务时才恢复）
          if (beforeSnap) {
            const safeRefs = beforeSnap.sourceRefs.filter((r) => !isDeadRef(r))
            if (safeRefs.length > 0) {
              const restored = this.store.restoreSnapshotAsActive(
                scope,
                { ...beforeSnap, sourceRefs: safeRefs, proofCount: safeRefs.length },
                reason,
                scopeProjectId,
              )
              if (restored) {
                if (scope === 'L1') result.l1Restored++
                else result.l2Restored++
              }
            }
          }
        }
      }
    }

    // 1. 回退 L1（project-memory + workflow）与 L2（auditor-identity）
    rollbackScopeEntries('L1', ['project-memory', 'workflow'], projectId, isTargetTaskRef)
    rollbackScopeEntries('L2', ['auditor-identity'], undefined, isTargetTaskRef)

    // 1b. 恢复被该任务直接 `invalidate`（`ends`）掉的旧条目（例如 workflow 跨 key 替换角色：ends worker + add custom）
    const restoreInvalidatedByTask = (
      scope: MemoryScope,
      buckets: readonly MemoryBucket[],
      scopeProjectId: string | undefined,
    ): void => {
      const snaps = this.store.findInvalidatedSnapshotsByTask(
        scope,
        buckets,
        projectId,
        taskId,
        scopeProjectId,
      )
      for (const snap of snaps) {
        const safeRefs = snap.sourceRefs.filter((r) => !isTargetTaskRef(r))
        if (safeRefs.length === 0) continue
        const restored = this.store.restoreSnapshotAsActive(
          scope,
          { ...snap, sourceRefs: safeRefs, proofCount: safeRefs.length },
          reason,
          scopeProjectId,
        )
        if (restored) {
          if (scope === 'L1') result.l1Restored++
          else result.l2Restored++
        }
      }
    }
    restoreInvalidatedByTask('L1', ['project-memory', 'workflow'], projectId)
    restoreInvalidatedByTask('L2', ['auditor-identity'], undefined)

    // 2. 级联回退 L2 user-preferences 中引用了已删 L1 条目的记录
    if (removedL1Ids.size > 0) {
      rollbackScopeEntries(
        'L2',
        ['user-preferences'],
        undefined,
        (ref) =>
          ref.kind === 'l1_entry' &&
          ref.project_id === projectId &&
          removedL1Ids.has(ref.entry_id),
      )
    }

    return result
  }

  /**
   * 幽灵引用清理（方案 2，零 LLM）：
   * 1. 检查本项目 L1（`project-memory`、`workflow`）与 L2（`auditor-identity`）中的 `task_turn` 引用：
   *    若对应 `raw_turn.db` 中该轮已不存在（例如任务被驳回删目录或手工清理），剔除该引用；
   *    `proofCount` 减量，归 0 即删除。
   * 2. 检查 L2 `user-preferences` 中指向本项目（`projectId`）的 `l1_entry` 引用：
   *    若本项目库仍在（`hasProjectDb`）但对应 L1 条目已不存在或不再 `active`
   *    （例如用户手动在 L1 删了条目忘了删 L2），剔除该引用，`proofCount` 减量，归 0 即删除。
   *    （注意：若整个老项目库已被删除则保守跳过，避免删老项目误杀跨项目全局习惯。）
   */
  pruneDeadRefs(projectId: string): PruneDeadRefsResult {
    const result: PruneDeadRefsResult = {
      l1Decremented: 0,
      l1Deleted: 0,
      l2Decremented: 0,
      l2Deleted: 0,
    }
    const reason = '清理已失效的证据引用（原始轮次或源 L1 条目已不存在）'

    const sweep = (
      scope: MemoryScope,
      buckets: readonly MemoryBucket[],
      scopeProjectId: string | undefined,
      isDeadRef: (ref: MemoryEntry['sourceRefs'][number]) => boolean,
    ): void => {
      for (const bucket of buckets) {
        const actives = this.store.listActiveEntries(scope, scopeProjectId, bucket)
        for (const entry of actives) {
          if (entry.sourceRefs.length === 0) continue
          if (!entry.sourceRefs.some(isDeadRef)) continue
          const remaining = entry.sourceRefs.filter((r) => !isDeadRef(r))
          if (remaining.length > 0) {
            if (this.store.updateActiveEntryRefs(scope, entry.id, remaining, scopeProjectId)) {
              if (scope === 'L1') result.l1Decremented++
              else result.l2Decremented++
            }
          } else {
            const inv = this.store.commitBatch({
              scope,
              ...(scope === 'L1' ? { project_id: scopeProjectId } : {}),
              trigger_source: 'maintenance',
              caller: 'flow',
              ops: [{ op: 'invalidate', bucket, entry_key: entry.entryKey, reason }],
            })
            if (inv.accepted) {
              this.store.purgeInactive(scope, { projectId: scopeProjectId, bucket })
              if (scope === 'L1') result.l1Deleted++
              else result.l2Deleted++
            }
          }
        }
      }
    }

    const isDeadTaskTurn = (ref: MemoryEntry['sourceRefs'][number]): boolean => {
      if (ref.kind !== 'task_turn' || ref.project_id !== projectId) return false
      return !this.transcriptReader.hasTurn(ref.project_id, ref.task_id, ref.turn_seq)
    }

    sweep('L1', ['project-memory', 'workflow'], projectId, isDeadTaskTurn)
    sweep('L2', ['auditor-identity'], undefined, isDeadTaskTurn)

    if (this.store.hasProjectDb(projectId)) {
      const activeL1Ids = new Set(
        this.store.listActiveEntries('L1', projectId, 'project-memory').map((e) => e.id),
      )
      sweep(
        'L2',
        ['user-preferences'],
        undefined,
        (ref) =>
          ref.kind === 'l1_entry' &&
          ref.project_id === projectId &&
          !activeL1Ids.has(ref.entry_id),
      )
    }

    return result
  }

  /**
   * 永不卡死的隔离提交：
   * 1. 先尝试整批原子落库；
   * 2. 若整批因业务校验失败被拒（无论 1 条还是多条 op），逐条尝试落库并记录 `failures`，
   *    最后**单独推进水位** —— 杜绝单条坏 op 永久卡死水位、反复重烧 LLM。
   */
  private commitWithIsolation(
    batch: MemoryOpBatch,
    options: {
      allowedSourceRefKeys?: ReadonlySet<string>
      watermark?: WatermarkAdvance
    },
  ): {
    accepted: boolean
    appliedCount: number
    appliedAdds: number
    failures: IsolatedOpFailure[]
    reason: string | null
  } {
    const atomic = this.store.commitBatch(batch, options)
    if (atomic.accepted) {
      return {
        accepted: true,
        appliedCount: atomic.appliedCount,
        appliedAdds: batch.ops.filter((op) => op.op === 'add').length,
        failures: [],
        reason: null,
      }
    }

    // 系统级 SQLite 写入错误不推进水位，留待下次重试
    if (atomic.reason.startsWith('commit failed:')) {
      return {
        accepted: false,
        appliedCount: 0,
        appliedAdds: 0,
        failures: [],
        reason: atomic.reason,
      }
    }

    const { watermark, ...perOpOptions } = options
    const failures: IsolatedOpFailure[] = []
    let appliedCount = 0
    let appliedAdds = 0

    if (batch.ops.length === 1) {
      const only = batch.ops[0]!
      failures.push({
        bucket: only.bucket,
        entryKey: only.entry_key,
        op: only.op,
        reason: atomic.reason,
      })
    } else {
      for (const op of batch.ops) {
        const single = this.store.commitBatch({ ...batch, ops: [op] }, perOpOptions)
        if (single.accepted) {
          appliedCount += single.appliedCount
          if (op.op === 'add') appliedAdds++
        } else {
          failures.push({
            bucket: op.bucket,
            entryKey: op.entry_key,
            op: op.op,
            reason: single.reason,
          })
        }
      }
    }

    if (watermark) {
      const advanced = this.store.commitBatch({ ...batch, ops: [] }, { watermark })
      if (!advanced.accepted) {
        return {
          accepted: false,
          appliedCount,
          appliedAdds,
          failures,
          reason: advanced.reason,
        }
      }
    }

    return { accepted: true, appliedCount, appliedAdds, failures, reason: null }
  }
}
