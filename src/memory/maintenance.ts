/**
 * 记忆维护管道（v2 架构，docs/memory.md §8）。
 *
 * 三个核心能力：
 * 1. `consolidateL1`：读新增 user 轮次（worker 轮次仅作上下文），当场做去重与冲突覆盖，
 *    写入 `project-memory` + `auditor-identity`（按需单独跑 `workflow`）；
 * 2. `rollupL2`：从 L1 `project-memory` 增量提取跨项目规则与画像到 L2 `user-preferences`
 *    （只复制、不删 L1、不做孤儿对账）；
 * 3. `compactBucket`：超软上限时单次整桶整理（合并同类项 + 淘汰桶内明确矛盾旧条），
 *    随后对全部桶执行 `purgeInactive`。
 */

import type { RawTurnRecord, TranscriptReadPort } from '../session/transcript.js'
import { DEFAULT_MEMORY_CONFIG } from '../config/defaults.js'
import { MemoryReadChannel } from './read.js'
import type { SqliteMemoryStore, WatermarkAdvance } from './store.js'
import {
  DEFAULT_BUCKET_LIMITS,
  DEFAULT_MAX_ADDS_PER_CALL,
  L1_BUCKETS,
  L2_BUCKETS,
  PROJECT_POSITION_ENTRY_KEY,
  serializeSourceRefKey,
  type CandidateFact,
  type CompactBucketPayload,
  type MemoryAgentPort,
  type MemoryBucket,
  type MemoryEntry,
  type MemoryOp,
  type MemoryOpBatch,
  type MemoryScope,
  type MemoryTriggerSource,
  type SourceRef,
  type TaskTurnSourceRef,
} from './types.js'
import {
  parseCompactBucket,
  parseDrillVerifyDecision,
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

function candidateFromTurn(
  turn: RawTurnRecord,
  projectId: string,
  taskId: string,
  maxChars: number,
): CandidateFact {
  return {
    factId: `F${turn.turnSeq}`,
    text: truncateTurnText(turn.content, maxChars),
    ts: turn.createdAt,
    role: turn.speakerRole === 'user' ? 'user' : 'context',
    sourceRef: {
      kind: 'task_turn',
      project_id: projectId,
      task_id: taskId,
      turn_seq: turn.turnSeq,
      ts: turn.createdAt,
    },
  }
}

/**
 * 用户发言单独成一个维护批次时，补入紧邻的工人轮作为判定上下文。
 *
 * 批次由 `afterHandoff` 逐轮触发：工人方案轮那一批（不含 user 轮）会直接跳过不调 LLM，
 * 于是用户回复确认时这一批只剩用户自己这一句 —— memory-agent 看不到被确认的定位/
 * 分工正文，按保守原则只能判 `momentary`。直接补入紧邻上一轮工人发言，不依赖正则猜短确认。
 */
function confirmedPriorContext(
  turns: readonly RawTurnRecord[],
  transcriptReader: TranscriptReadPort,
  projectId: string,
  taskId: string,
  maxChars: number,
): CandidateFact[] {
  const context: CandidateFact[] = []
  for (const turn of turns) {
    if (turn.speakerRole !== 'user') continue
    const previous = transcriptReader
      .getTurnWindow(projectId, taskId, turn.turnSeq, 1)
      .find((candidate) => candidate.turnSeq === turn.turnSeq - 1)
    if (previous?.speakerRole === 'worker') {
      context.push(candidateFromTurn(previous, projectId, taskId, maxChars))
    }
  }
  return context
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
  private readonly readChannel: MemoryReadChannel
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
    this.readChannel = new MemoryReadChannel(options.transcriptReader, options.store)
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
      const shouldSweepWorkflowOnClose =
        input.triggerSource === 'task_close' || input.includeWorkflow === true
      if (newTurns.length === 0 && !shouldSweepWorkflowOnClose) {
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
      let ranWorkflowInLoop = false

      for (let offset = 0; offset < newTurns.length; offset += this.maxTurnsPerBatch) {
        if (totalLlmCalls >= maxLlmCalls) {
          budgetExhausted = true
          break
        }
        const chunk = newTurns.slice(offset, offset + this.maxTurnsPerBatch)
        const maxSeq = chunk[chunk.length - 1]!.turnSeq

        if (
          !chunk.some((turn) => turn.speakerRole === 'user') &&
          // 初始化期间项目定位只出现在工人轮里：整批跳过的话，那一轮永远不会被任何
          // 批次看到（水位已越过它），重新开初始化任务也补不回来。
          input.triggerSource !== 'bootstrap'
        ) {
          const advanced = this.commitWithIsolation(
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
          if (!advanced.accepted) {
            return {
              status: 'failed',
              llmCalls: totalLlmCalls,
              appliedCount: totalApplied,
              droppedCount: totalDropped,
              watermarkSeq: currentSeq,
              isolatedFailures,
              reason: advanced.reason ?? 'worker-only watermark advance failed',
            }
          }
          currentSeq = maxSeq
          continue
        }

        const candidatesWithContext = confirmedPriorContext(
          chunk,
          this.transcriptReader,
          input.projectId,
          input.taskId,
          this.maxTurnChars,
        ).reduce<CandidateFact[]>(
          (acc, extra) => {
            if (!acc.some((c) => c.factId === extra.factId)) acc.push(extra)
            return acc
          },
          chunk.map((turn) =>
            candidateFromTurn(turn, input.projectId, input.taskId, this.maxTurnChars),
          ),
        )
        const allowedSourceRefKeys = new Set(
          candidatesWithContext.map((c) => serializeSourceRefKey(c.sourceRef)),
        )

        const activePM = this.store.listActiveEntries('L1', input.projectId, 'project-memory')
        const activeAI = this.store.listActiveEntries('L2', undefined, 'auditor-identity')
        const remainingAdds = Math.max(0, maxAdds - addsUsed)

        // 仅在初始化阶段（尚未确立 project-position 或显式 bootstrap）附带工人轮作上下文；
        // 日常任务只传用户原话，彻底切断工人方案参数借壳入库。
        const hasProjectPosition = activePM.some(
          (entry) => entry.entryKey === PROJECT_POSITION_ENTRY_KEY,
        )
        const isBootstrapPhase = input.triggerSource === 'bootstrap' || !hasProjectPosition
        const l1Candidates = isBootstrapPhase
          ? candidatesWithContext
          : chunk
              .filter((turn) => turn.speakerRole === 'user')
              .map((turn) =>
                candidateFromTurn(turn, input.projectId, input.taskId, this.maxTurnChars),
              )

        totalLlmCalls++
        let rawL1: string
        try {
          rawL1 = await this.agent.consolidateL1({
            projectId: input.projectId,
            activeProjectMemory: activePM,
            activeAuditorIdentity: activeAI,
            candidates: l1Candidates,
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

        // 按需钻探：非初始化阶段若第 1 步模型对某些用户原话请求 need_context（明确长期/纠偏意图
        // 但缺主语，如「记住这个」「以后都按这套来」），拉取对应轮次的上一轮工人发言补提一次。
        let draftFacts = parsedL1.payload.facts.filter(
          (fact) => fact.kind === 'lasting' && fact.ops.length > 0,
        )
        const needDrillIds =
          !isBootstrapPhase && (parsedL1.payload.need_context?.length ?? 0) > 0
            ? parsedL1.payload.need_context!
            : []

        if (needDrillIds.length > 0 && totalLlmCalls < maxLlmCalls) {
          const needIdSet = new Set(needDrillIds)
          const targetUserCandidates = l1Candidates.filter(
            (c) => c.role === 'user' && needIdSet.has(c.factId),
          )
          const drillCandidates: CandidateFact[] = []
          let foundPriorWorker = false
          for (const userCand of targetUserCandidates) {
            if (userCand.sourceRef.kind === 'task_turn') {
              const turnSeq = userCand.sourceRef.turn_seq
              const prev = this.transcriptReader
                .getTurnWindow(input.projectId, input.taskId, turnSeq, 1)
                .find((t) => t.turnSeq === turnSeq - 1)
              if (prev?.speakerRole === 'worker') {
                const ctxCand = candidateFromTurn(
                  prev,
                  input.projectId,
                  input.taskId,
                  this.maxTurnChars,
                )
                if (!drillCandidates.some((c) => c.factId === ctxCand.factId)) {
                  drillCandidates.push(ctxCand)
                }
                foundPriorWorker = true
              }
            }
            if (!drillCandidates.some((c) => c.factId === userCand.factId)) {
              drillCandidates.push(userCand)
            }
          }

          if (foundPriorWorker) {
            totalLlmCalls++
            try {
              const rawDrill = await this.agent.consolidateL1({
                projectId: input.projectId,
                activeProjectMemory: activePM,
                activeAuditorIdentity: activeAI,
                candidates: drillCandidates,
                maxAdds: remainingAdds,
                projectMemorySoftLimit: this.softLimits['project-memory'],
              })
              const parsedDrill = parseFactVerdict(rawDrill)
              if (parsedDrill.ok) {
                const drilledLasting = parsedDrill.payload.facts.filter(
                  (fact) =>
                    needIdSet.has(fact.fact_id) &&
                    fact.kind === 'lasting' &&
                    fact.ops.length > 0,
                )
                if (drilledLasting.length > 0) {
                  const byId = new Map(draftFacts.map((f) => [f.fact_id, f]))
                  for (const item of drilledLasting) {
                    byId.set(item.fact_id, item)
                  }
                  draftFacts = [...byId.values()]
                }
              } else {
                console.warn(
                  `[memory] consolidateL1 drill parse failed project=${input.projectId} task=${input.taskId}: ${parsedDrill.reason}`,
                )
              }
            } catch (err) {
              console.warn(
                `[memory] consolidateL1 drill failed project=${input.projectId} task=${input.taskId}`,
                err,
              )
            }
          }
        }

        // 两阶段对账：第 1 步隔离旧库仅提取草案；草案非空且旧库存在条目（或含非 add 意图）时，
        // 再进入第 2 步 reconcileL1 与活跃条目对账为 add / repeats / changes / ends。
        let effectivePayload = { facts: draftFacts }

        if (draftFacts.length === 0) {
          effectivePayload = { facts: [] }
        } else if (
          typeof this.agent.reconcileL1 === 'function' &&
          (activePM.length > 0 ||
            activeAI.length > 0 ||
            draftFacts.some((fact) => fact.ops.some((op) => op.action !== 'add'))) &&
          totalLlmCalls < maxLlmCalls
        ) {
          totalLlmCalls++
          let rawReconcile: string
          try {
            rawReconcile = await this.agent.reconcileL1({
              projectId: input.projectId,
              activeProjectMemory: activePM,
              activeAuditorIdentity: activeAI,
              candidates: l1Candidates,
              draftFacts,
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
              reason: `LLM reconcileL1 failed: ${err instanceof Error ? err.message : String(err)}`,
            }
          }

          const parsedReconcile = parseFactVerdict(rawReconcile)
          if (!parsedReconcile.ok) {
            return {
              status: 'failed',
              llmCalls: totalLlmCalls,
              appliedCount: totalApplied,
              droppedCount: totalDropped,
              watermarkSeq: currentSeq,
              isolatedFailures,
              reason: parsedReconcile.reason,
            }
          }

          // 代码层护栏：第 2 步只能裁决第 1 步已提取的 fact_id，禁止凭空加戏
          const draftFactIds = new Set(draftFacts.map((fact) => fact.fact_id))
          effectivePayload = {
            facts: parsedReconcile.payload.facts.filter((fact) =>
              draftFactIds.has(fact.fact_id),
            ),
          }
        }

        const translatedL1 = translateVerdictsToOps({
          allowedBuckets: new Set<MemoryBucket>(['project-memory', 'auditor-identity']),
          activeEntries: [...activePM, ...activeAI],
          candidates: l1Candidates,
          payload: effectivePayload,
        })
        totalDropped += translatedL1.dropped.length
        if (translatedL1.dropped.length > 0) {
          console.warn(
            `[memory] L1 verdicts dropped project=${input.projectId} task=${input.taskId}`,
            translatedL1.dropped,
          )
        }

        const cappedL1 = capAddsPerCall(translatedL1.ops, remainingAdds)
        totalDropped += cappedL1.droppedAdds

        const pmOps = cappedL1.ops.filter((op) => op.bucket === 'project-memory')
        const aiOps = cappedL1.ops.filter((op) => op.bucket === 'auditor-identity')

        // 初始化硬兜底：project-position 缺失且常规 consolidateL1 未产出 project-position 时，
        // 单独做一次极简聚焦补提（只抽 project-position），防止多件事混在一轮里把初始化闸门漏掉。
        const producedPosition = pmOps.some(
          (op) => op.entry_key === PROJECT_POSITION_ENTRY_KEY,
        )
        if (
          !hasProjectPosition &&
          !producedPosition &&
          typeof this.agent.extractProjectPosition === 'function' &&
          totalLlmCalls < maxLlmCalls
        ) {
          totalLlmCalls++
          try {
            const rawPos = await this.agent.extractProjectPosition({
              projectId: input.projectId,
              candidates: candidatesWithContext,
            })
            const parsedPos = parseFactVerdict(rawPos)
            if (parsedPos.ok) {
              const translatedPos = translateVerdictsToOps({
                allowedBuckets: new Set<MemoryBucket>(['project-memory']),
                activeEntries: activePM,
                candidates: candidatesWithContext,
                payload: parsedPos.payload,
              })
              totalDropped += translatedPos.dropped.length
              if (translatedPos.dropped.length > 0) {
                console.warn(
                  `[memory] project-position fallback dropped project=${input.projectId} task=${input.taskId}`,
                  translatedPos.dropped,
                )
              }
              const posOp = translatedPos.ops.find(
                (op) =>
                  op.bucket === 'project-memory' &&
                  op.entry_key === PROJECT_POSITION_ENTRY_KEY,
              )
              if (posOp) {
                pmOps.push(posOp)
              }
            } else {
              console.warn(
                `[memory] project-position fallback parse failed project=${input.projectId} task=${input.taskId}: ${parsedPos.reason}`,
              )
            }
          } catch (err) {
            console.warn(
              `[memory] project-position fallback failed project=${input.projectId} task=${input.taskId}`,
              err,
            )
          }
        }

        const activeWF = this.store.listActiveEntries('L1', input.projectId, 'workflow')
        const hasFormalWorkflow = activeWF.some((entry) => entry.extra['bootstrap'] !== true)
        let wfOps: MemoryOp[] = []
        // 没有正式工作流时每轮都跑工作流归纳；已有正式工作流时中途不跑，只在结单时兜底扫一次。
        const shouldCheckWorkflow = !hasFormalWorkflow

        if (shouldCheckWorkflow && totalLlmCalls < maxLlmCalls) {
          ranWorkflowInLoop = true
          const workflowCandidates = [...candidatesWithContext].sort((a, b) => {
            if (a.sourceRef.kind !== 'task_turn' || b.sourceRef.kind !== 'task_turn') return 0
            return a.sourceRef.turn_seq - b.sourceRef.turn_seq
          })
          totalLlmCalls++
          try {
            const rawWF = await this.agent.consolidateWorkflow({
              projectId: input.projectId,
              activeWorkflow: activeWF,
              candidates: workflowCandidates,
            })
            const parsedWF = parseFactVerdict(rawWF)
            if (parsedWF.ok) {
              const translatedWF = translateVerdictsToOps({
                allowedBuckets: new Set<MemoryBucket>(['workflow']),
                activeEntries: activeWF,
                candidates: workflowCandidates,
                payload: parsedWF.payload,
              })
              totalDropped += translatedWF.dropped.length
              if (translatedWF.dropped.length > 0) {
                console.warn(
                  `[memory] workflow verdicts dropped project=${input.projectId} task=${input.taskId}`,
                  translatedWF.dropped,
                )
              }
              wfOps = translatedWF.ops
            } else {
              console.warn(
                `[memory] workflow verdict parse failed project=${input.projectId} task=${input.taskId}: ${parsedWF.reason}`,
              )
            }
          } catch (err) {
            // 工作流归纳失败不阻断其他 L1 记忆写入，但必须留下可见记录。
            console.warn(
              `[memory] workflow consolidation failed project=${input.projectId} task=${input.taskId}`,
              err,
            )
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
            shouldAdvanceWatermark: (failures) =>
              hasProjectPosition ||
              (pmOps.some((op) => op.entry_key === PROJECT_POSITION_ENTRY_KEY) &&
                !failures.some(
                  (f) =>
                    f.bucket === 'project-memory' && f.entryKey === PROJECT_POSITION_ENTRY_KEY,
                )),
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

        if (l1Commit.watermarkAdvanced) {
          currentSeq = maxSeq
        }
      }

      // 已有正式工作流时中途不跑工作流归纳；结单时（含水位已追平的场景）兜底扫一次全任务轮次。
      if (shouldSweepWorkflowOnClose && !ranWorkflowInLoop) {
        if (totalLlmCalls >= maxLlmCalls) {
          budgetExhausted = true
        } else {
          const allTurns = this.transcriptReader.listTurns(input.projectId, input.taskId, {
            afterSeq: 0,
          })
          if (allTurns.length > 0) {
            const activeWF = this.store.listActiveEntries('L1', input.projectId, 'workflow')
            const workflowCandidates = allTurns.map((turn) =>
              candidateFromTurn(turn, input.projectId, input.taskId, this.maxTurnChars),
            )
            const wfAllowedRefs = new Set(
              workflowCandidates.map((c) => serializeSourceRefKey(c.sourceRef)),
            )
            totalLlmCalls++
            try {
              const rawWF = await this.agent.consolidateWorkflow({
                projectId: input.projectId,
                activeWorkflow: activeWF,
                candidates: workflowCandidates,
              })
              const parsedWF = parseFactVerdict(rawWF)
              if (parsedWF.ok) {
                const translatedWF = translateVerdictsToOps({
                  allowedBuckets: new Set<MemoryBucket>(['workflow']),
                  activeEntries: activeWF,
                  candidates: workflowCandidates,
                  payload: parsedWF.payload,
                })
                totalDropped += translatedWF.dropped.length
                if (translatedWF.dropped.length > 0) {
                  console.warn(
                    `[memory] workflow verdicts dropped project=${input.projectId} task=${input.taskId}`,
                    translatedWF.dropped,
                  )
                }
                if (translatedWF.ops.length > 0) {
                  const wfCommit = this.commitWithIsolation(
                    {
                      scope: 'L1',
                      project_id: input.projectId,
                      trigger_source: input.triggerSource ?? 'task_close',
                      caller: 'memory_agent',
                      ops: translatedWF.ops,
                    },
                    { allowedSourceRefKeys: wfAllowedRefs },
                  )
                  totalApplied += wfCommit.appliedCount
                  addsUsed += wfCommit.appliedAdds
                  isolatedFailures.push(...wfCommit.failures)
                }
              } else {
                console.warn(
                  `[memory] workflow verdict parse failed project=${input.projectId} task=${input.taskId}: ${parsedWF.reason}`,
                )
              }
            } catch (err) {
              console.warn(
                `[memory] workflow consolidation failed project=${input.projectId} task=${input.taskId}`,
                err,
              )
            }
          }
        }
      }

      if (totalLlmCalls === 0) {
        return {
          status: 'noop',
          llmCalls: 0,
          appliedCount: 0,
          droppedCount: 0,
          watermarkSeq: currentSeq,
          isolatedFailures,
        }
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

      const MAX_COMPACT_DRILL_ROUNDS = 2

      const sourceSnippets = new Map<string, string>()
      for (const entry of active) {
        sourceSnippets.set(entry.entryKey, this.buildCompactSourceSnippet(entry))
      }

      const activeByKey = new Map(active.map((e) => [e.entryKey, e]))
      let llmCalls = 1
      let raw: string
      try {
        raw = await this.agent.compactBucket({
          scope: input.scope,
          bucket: input.bucket,
          activeEntries: active,
          targetCount: this.targetCounts[input.bucket],
          sourceSnippets,
        })
      } catch (err) {
        return {
          status: 'failed',
          llmCalls,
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
          llmCalls,
          appliedCount: 0,
          droppedCount: 0,
          purgedCount: 0,
          isolatedFailures,
          reason: parsed.reason,
        }
      }

      const combinedPayload: CompactBucketPayload = {
        merges: [...parsed.payload.merges],
        obsolete: [...parsed.payload.obsolete],
        off_scope: [...parsed.payload.off_scope],
      }

      // 按条独立核验：每批最多 10 路并发，按批跑完全部 needKeys（绝不截断丢弃）
      const VERIFY_BATCH_CONCURRENCY = 10
      const verifyFn = this.agent.verifyEntryWithContext
      if (verifyFn && (parsed.payload.need_context?.length ?? 0) > 0) {
        const decidedKeys = new Set<string>([
          ...combinedPayload.merges.flatMap((m) => [m.keep_key, ...m.drop_keys]),
          ...combinedPayload.obsolete.flatMap((o) => [o.drop_key, o.newer_key]),
          ...combinedPayload.off_scope.map((x) => x.drop_key),
        ])

        const needKeys = (parsed.payload.need_context ?? []).filter(
          (key) =>
            activeByKey.has(key) &&
            !(input.bucket === 'project-memory' && key === PROJECT_POSITION_ENTRY_KEY) &&
            !decidedKeys.has(key),
        )

        const verifyOne = async (key: string) => {
          const entry = activeByKey.get(key)!
          let callsUsed = 0
          for (let drillRound = 1; drillRound <= MAX_COMPACT_DRILL_ROUNDS; drillRound++) {
            callsUsed++
            const drilledContext = this.buildDrilledContext(entry, drillRound)
            try {
              const verifyRaw = await verifyFn({
                scope: input.scope,
                bucket: input.bucket,
                entry,
                drilledContext,
                drillRound,
                maxDrillRounds: MAX_COMPACT_DRILL_ROUNDS,
              })
              const decision = parseDrillVerifyDecision(verifyRaw, {
                allowNeedMore: drillRound < MAX_COMPACT_DRILL_ROUNDS,
              })
              if (decision.verdict === 'drop') {
                return { key, drop: true, reason: decision.reason, callsUsed }
              }
              if (decision.verdict === 'keep') {
                return { key, drop: false, reason: decision.reason, callsUsed }
              }
              // need_more → 进入下一轮更大窗口
            } catch {
              // 单条核验异常 fail-closed 保留，不影响其他并发条
              return { key, drop: false, reason: 'verify call failed', callsUsed }
            }
          }
          return { key, drop: false, reason: 'max drill rounds reached', callsUsed }
        }

        const verifyResults: Array<{ key: string; drop: boolean; reason: string; callsUsed: number }> = []
        for (let offset = 0; offset < needKeys.length; offset += VERIFY_BATCH_CONCURRENCY) {
          const batch = needKeys.slice(offset, offset + VERIFY_BATCH_CONCURRENCY)
          verifyResults.push(...(await Promise.all(batch.map(verifyOne))))
        }

        for (const r of verifyResults) {
          llmCalls += r.callsUsed
          if (r.drop) {
            combinedPayload.off_scope.push({ drop_key: r.key, reason: r.reason })
          }
        }
      }

      const translated = translateCompactToOps({
        bucket: input.bucket,
        activeEntries: active,
        payload: combinedPayload,
      })

      if (translated.ops.length === 0) {
        this.lastNoopCompactFingerprint.set(fpKey, fp)
        return {
          status: 'noop',
          llmCalls,
          appliedCount: 0,
          droppedCount: translated.dropped.length,
          purgedCount: 0,
          isolatedFailures,
        }
      }

      const batch: MemoryOpBatch = {
        scope: input.scope,
        project_id: input.scope === 'L1' ? input.projectId : undefined,
        trigger_source: 'maintenance',
        caller: 'memory_agent',
        ops: translated.ops,
      }
      const commit = translated.redirects.length > 0
        ? this.store.commitBatch(batch)
        : this.commitWithIsolation(batch, {})
      if ('failures' in commit) isolatedFailures.push(...commit.failures)
      if (!commit.accepted) {
        return { status: 'failed', llmCalls, appliedCount: 0, droppedCount: translated.dropped.length,
          purgedCount: 0, isolatedFailures, reason: commit.reason ?? undefined }
      }

      if (input.scope === 'L1' && input.projectId && translated.redirects.length > 0) {
        this.redirectL2RefsAfterMerge(input.projectId, translated.redirects)
      }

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
        status: 'completed',
        llmCalls,
        appliedCount: commit.appliedCount,
        droppedCount: translated.dropped.length,
        purgedCount: purged.deleted,
        isolatedFailures,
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

  /**
   * L1 整桶合并后，把 L2 里指向被并条目的 `l1_entry` 指针改指保留条目。
   *
   * 合并只改变位置、不丢失内容；若指针不跟着走，`pruneDeadRefs` 会判「证据消失」
   * 把整条 L2 删掉，而内容其实还在 L1。
   */
  private redirectL2RefsAfterMerge(
    projectId: string,
    redirects: ReadonlyArray<{ fromId: string; toId: string }>,
  ): number {
    const mapping = new Map(redirects.map((r) => [r.fromId, r.toId]))
    let rewritten = 0
    for (const bucket of L2_BUCKETS) {
      for (const entry of this.store.listActiveEntries('L2', undefined, bucket)) {
        let moved = false
        const seen = new Set<string>()
        const next: SourceRef[] = []
        for (const ref of entry.sourceRefs) {
          const toId =
            ref.kind === 'l1_entry' && ref.project_id === projectId ? mapping.get(ref.entry_id) : undefined
          const out = toId ? { ...ref, entry_id: toId } : ref
          if (toId) moved = true
          const key = serializeSourceRefKey(out)
          if (seen.has(key)) continue
          seen.add(key)
          next.push(out)
        }
        if (moved && this.store.updateActiveEntryRefs('L2', entry.id, next)) rewritten++
      }
    }
    return rewritten
  }

  /**
   * 将条目引用解析为从新到旧排列的 `task_turn` 列表（L2 通过 `l1_entry` 自动两跳下钻）。
   */
  private resolveTurnRefsForEntry(entry: MemoryEntry): TaskTurnSourceRef[] {
    const out: TaskTurnSourceRef[] = []
    const seen = new Set<string>()
    const pushTurn = (ref: TaskTurnSourceRef): void => {
      const k = serializeSourceRefKey(ref)
      if (seen.has(k)) return
      seen.add(k)
      out.push(ref)
    }

    for (const ref of entry.sourceRefs) {
      if (ref.kind === 'task_turn') {
        pushTurn(ref)
      } else {
        try {
          const res = this.readChannel.drillDown(ref)
          if (res.kind === 'l1_entry') {
            for (const sub of res.entry.sourceRefs) {
              if (sub.kind === 'task_turn') pushTurn(sub)
            }
          }
        } catch {
          // L1 条目已删除或不可用时静默跳过
        }
      }
    }

    return out.sort((a, b) => {
      const ms = Date.parse(b.ts) - Date.parse(a.ts)
      if (!Number.isNaN(ms) && ms !== 0) return ms
      return b.turn_seq - a.turn_seq
    })
  }

  /** 首轮整桶整理附带的精简原话摘要（短回复自动拼紧邻前 1 轮末尾 200 字） */
  private buildCompactSourceSnippet(entry: MemoryEntry): string {
    const refs = this.resolveTurnRefsForEntry(entry)
    const latest = refs[0]
    if (!latest) return '(不可用)'
    try {
      const drilled = this.readChannel.drillDown(latest, { windowRadius: 1 })
      if (drilled.kind !== 'task_turn') return '(不可用)'
      const userLine = drilled.target.content.replace(/\s+/g, ' ').trim()
      const userChars = [...userLine]
      if (userChars.length >= 20) {
        return `"${truncateTurnText(userLine, 150)}"`
      }
      const prevTurn = drilled.contextWindow
        .filter((t) => t.turnSeq < drilled.target.turnSeq)
        .at(-1)
      if (!prevTurn) {
        return `"${userLine}"`
      }
      const prevFlat = prevTurn.content.replace(/\s+/g, ' ').trim()
      const prevChars = [...prevFlat]
      const prevTail =
        prevChars.length <= 200 ? prevFlat : `...${prevChars.slice(prevChars.length - 200).join('')}`
      return `"[前轮${prevTurn.speakerRole}] ${prevTail} | [用户] ${userLine}"`
    } catch {
      return '(不可用)'
    }
  }

  /**
   * 补轮定向下钻：
   * - 第 1 轮补下钻：最新 1 条 ref，前后 2 轮窗口，每轮保留至 2000 字；
   * - 第 2 轮补下钻：扩大至最近 2 条 ref，前后 4 轮窗口，每轮保留至 4000 字。
   */
  private buildDrilledContext(entry: MemoryEntry, drillRound: number): string {
    const refs = this.resolveTurnRefsForEntry(entry)
    if (refs.length === 0) return '(无可用原文上下文)'

    const refLimit = drillRound >= 2 ? 2 : 1
    const radius = drillRound >= 2 ? 4 : 2
    const maxCharsPerTurn = drillRound >= 2 ? 4000 : 2000

    const blocks: string[] = []
    for (const ref of refs.slice(0, refLimit)) {
      try {
        const drilled = this.readChannel.drillDown(ref, { windowRadius: radius })
        if (drilled.kind !== 'task_turn') continue
        const header = `[来源 ${ref.project_id}/${ref.task_id}#t${ref.turn_seq}]`
        const lines = drilled.contextWindow.map((t) => {
          const mark = t.turnSeq === ref.turn_seq ? ' ★目标轮' : ''
          return `  - #t${t.turnSeq} (${t.speakerRole}${mark}): ${truncateTurnText(t.content, maxCharsPerTurn)}`
        })
        blocks.push(`${header}\n${lines.join('\n')}`)
      } catch {
        blocks.push(`[来源 ${ref.project_id}/${ref.task_id}#t${ref.turn_seq}] (原文不可用)`)
      }
    }
    return blocks.length > 0 ? blocks.join('\n') : '(无可用原文上下文)'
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
  rollbackTaskMemories(
    projectId: string,
    taskId: string,
    watermark?: number,
  ): RollbackTaskMemoriesResult {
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

    /*
     * 有水位（任务合并过）：只回退 `turn_seq > watermark` 的证据 —— 水位以下的
     * `raw_turn.db` 原样保留，指向它们的引用仍能解析，不能当死引用摘掉。
     * 没有水位（从没合并过）：全量回退该任务的证据（旧行为）。
     */
    const isTargetTaskRef = (ref: MemoryEntry['sourceRefs'][number]): boolean =>
      ref.kind === 'task_turn' &&
      ref.project_id === projectId &&
      ref.task_id === taskId &&
      (watermark === undefined || ref.turn_seq > watermark)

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
          /*
           * `project-position` 免疫幽灵引用清理。
           *
           * 它的真假只由「用户是否初始化过」决定，不由证据轮次是否存在决定；引用被
           * 剔除等于把项目判回未初始化，接着又是一轮初始化（2026-12-05 事故：
           * 批准结单删了任务目录 → `raw_turn.db` 消失 → 这里把项目定位连根删掉）。
           * 撤销它只有 `/reinit` 与驳回初始化两条显式路径。
           */
          if (bucket === 'project-memory' && entry.entryKey === PROJECT_POSITION_ENTRY_KEY) {
            continue
          }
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
      /** 仅在降级逐条提交时校验是否允许推进水位（整批原子提交仍按原逻辑由调用方决定或先做无水位检查） */
      shouldAdvanceWatermark?: (failures: IsolatedOpFailure[]) => boolean
    },
  ): {
    accepted: boolean
    appliedCount: number
    appliedAdds: number
    failures: IsolatedOpFailure[]
    watermarkAdvanced: boolean
    reason: string | null
  } {
    const { watermark, shouldAdvanceWatermark, ...perOpOptions } = options
    const atomicOptions: typeof perOpOptions & { watermark?: WatermarkAdvance } =
      watermark && (!shouldAdvanceWatermark || shouldAdvanceWatermark([]))
        ? { ...perOpOptions, watermark }
        : perOpOptions

    const atomic = this.store.commitBatch(batch, atomicOptions)
    if (atomic.accepted) {
      return {
        accepted: true,
        appliedCount: atomic.appliedCount,
        appliedAdds: batch.ops.filter((op) => op.op === 'add').length,
        failures: [],
        watermarkAdvanced: Boolean(atomicOptions.watermark),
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
        watermarkAdvanced: false,
        reason: atomic.reason,
      }
    }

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
      console.warn(
        `[memory] 隔离丢弃单条记忆操作 (${batch.scope}/${batch.project_id ?? 'global'}): ${only.bucket}/${only.entry_key} (${only.op}) — ${atomic.reason}`,
      )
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
          console.warn(
            `[memory] 隔离丢弃单条记忆操作 (${batch.scope}/${batch.project_id ?? 'global'}): ${op.bucket}/${op.entry_key} (${op.op}) — ${single.reason}`,
          )
        }
      }
    }

    const advanceWatermark =
      Boolean(watermark) && (!shouldAdvanceWatermark || shouldAdvanceWatermark(failures))

    if (advanceWatermark && watermark) {
      const advanced = this.store.commitBatch({ ...batch, ops: [] }, { watermark })
      if (!advanced.accepted) {
        return {
          accepted: false,
          appliedCount,
          appliedAdds,
          failures,
          watermarkAdvanced: false,
          reason: advanced.reason,
        }
      }
    }

    return {
      accepted: true,
      appliedCount,
      appliedAdds,
      failures,
      watermarkAdvanced: advanceWatermark,
      reason: null,
    }
  }
}
