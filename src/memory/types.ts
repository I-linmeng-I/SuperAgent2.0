/**
 * 记忆层核心类型定义（v2：5 桶 = 2 运行态 + 3 记忆桶，docs/memory.md §2）。
 *
 * 边界：纯类型、常量与端口契约，零 IO。
 */

import { DEFAULT_MEMORY_CONFIG } from '../config/defaults.js'

export type MemoryScope = 'L1' | 'L2'

export const L1_BUCKETS = ['active-tasks', 'workflow', 'project-memory'] as const
export const L2_BUCKETS = ['user-preferences', 'auditor-identity'] as const

export type L1Bucket = (typeof L1_BUCKETS)[number]
export type L2Bucket = (typeof L2_BUCKETS)[number]
export type MemoryBucket = L1Bucket | L2Bucket

/** 单轮归纳最多新建多少条（add 预算） */
export const DEFAULT_MAX_ADDS_PER_CALL = DEFAULT_MEMORY_CONFIG.maxAddsPerCall

/**
 * 项目定位在 `project-memory` 中的固定 `entry_key`（`extra.kind = 'fact'`）。
 *
 * 全项目唯一，口径变化一律走 `supersede` 覆盖；豁免整桶整理与自动删除。
 */
export const PROJECT_POSITION_ENTRY_KEY = 'project-position'

/**
 * `memory_op_log` 每个库（L1 项目库 / L2 全局库）保留的最新流水条数。
 * 流水只用于排错与驳回回退，更旧的对现实没有意义，超过即物理删除。
 */
export const MAX_OP_LOG_ROWS = 150

/** 单条标题/正文硬上限（`active-tasks.body` 由 planner 每轮归纳，与其余桶同为单行短摘要） */
export const TITLE_MAX_CHARS = 40
export const BODY_MAX_CHARS = 240
export const ACTIVE_TASK_BODY_MAX_CHARS = 240

/** 各记忆桶软上限与硬上限（渲染兜底） */
export interface BucketLimits {
  softLimit: number
  targetAfterCompact: number
  hardLimit: number
}

export const DEFAULT_BUCKET_LIMITS: Record<
  'project-memory' | 'user-preferences' | 'auditor-identity',
  BucketLimits
> = {
  'project-memory': {
    softLimit: DEFAULT_MEMORY_CONFIG.projectMemorySoftLimit,
    targetAfterCompact: Math.max(1, Math.floor(DEFAULT_MEMORY_CONFIG.projectMemorySoftLimit * 0.8)),
    hardLimit: 200,
  },
  'user-preferences': {
    softLimit: DEFAULT_MEMORY_CONFIG.userPreferencesSoftLimit,
    targetAfterCompact: Math.max(1, Math.floor(DEFAULT_MEMORY_CONFIG.userPreferencesSoftLimit * 0.8)),
    hardLimit: 130,
  },
  'auditor-identity': {
    softLimit: DEFAULT_MEMORY_CONFIG.auditorIdentitySoftLimit,
    targetAfterCompact: Math.max(1, Math.floor(DEFAULT_MEMORY_CONFIG.auditorIdentitySoftLimit * 0.75)),
    hardLimit: 70,
  },
}

export type MemoryEntryStatus = 'active' | 'superseded' | 'invalidated'

export type MemoryTriggerSource =
  | 'task_lifecycle'
  | 'task_close'
  | 'maintenance'
  | 'l2_rollup'
  | 'manual'
  | 'bootstrap'

export type MemoryCaller = 'flow' | 'planner' | 'memory_agent' | 'manual'

export type ConsumerRole = 'router' | 'planner' | 'worker'

/** 追溯指针：L1 与 `auditor-identity` 指向 task_turn；`user-preferences` 指向 l1_entry */
export type TaskTurnSourceRef = {
  kind: 'task_turn'
  project_id: string
  task_id: string
  turn_seq: number
  ts: string
}

export type L1EntrySourceRef = {
  kind: 'l1_entry'
  project_id: string
  entry_id: string
}

export type SourceRef = TaskTurnSourceRef | L1EntrySourceRef

export interface ConfirmedFact {
  id: string
  text: string
  source_turn: number
  status: 'active' | 'superseded'
}

export interface ActiveTaskCounters {
  auto_restart: number
  reject_streak: number
  gate_fail_streak: number
}

export interface ActiveTaskExtra {
  task_id: string
  topic_id: string
  chat_id: string
  root_message_id: string
  worker_session_id: string
  phase: 'active' | 'reviewing' | 'waiting_user' | 'blocked'
  current_agent: string
  next_step: string
  confirmed_facts: ConfirmedFact[]
  non_goals: string[]
  counters: ActiveTaskCounters
  deviation_patterns: string[]
  /** 任务级工作流覆盖（`/default` 写入） */
  workflow_override?: 'default'
  /** 建单时分配的本地网页端口 */
  web_port?: number
  /** 初始化任务标记（代码写入，零 LLM） */
  bootstrap?: boolean
  /** 建单人的飞书 open_id（合并卡片只允许发起人点） */
  initiator_user_id?: string
}

/** active-tasks 中由 flows/ 代码独占维护的字段（LLM 无权修改） */
export const FLOW_OWNED_ACTIVE_TASK_FIELDS = [
  'task_id',
  'topic_id',
  'chat_id',
  'root_message_id',
  'worker_session_id',
  'phase',
  'current_agent',
  'counters',
  'workflow_override',
  'web_port',
  'bootstrap',
  'initiator_user_id',
] as const

export interface MemoryEntry {
  id: string
  bucket: MemoryBucket
  entryKey: string
  title: string
  body: string
  extra: Record<string, unknown>
  status: MemoryEntryStatus
  supersededByKey: string | null
  invalidatedReason: string | null
  proofCount: number
  sourceRefs: SourceRef[]
  createdAt: string
  updatedAt: string
}

/** op 落库前被影响条目的快照（硬删后仍可经 memory_op_log 还原） */
export interface MemoryEntrySnapshot {
  id: string
  bucket: MemoryBucket
  entryKey: string
  title: string
  body: string
  extra: Record<string, unknown>
  status: MemoryEntryStatus
  proofCount: number
  sourceRefs: SourceRef[]
  createdAt: string
  updatedAt: string
}

export type MemoryOp =
  | {
      op: 'add'
      bucket: MemoryBucket
      entry_key: string
      title: string
      body: string
      extra: Record<string, unknown>
      source_ref: SourceRef
      extra_source_refs?: SourceRef[]
    }
  | {
      op: 'merge'
      bucket: MemoryBucket
      entry_key: string
      title?: string
      body: string
      extra?: Record<string, unknown>
      source_ref: SourceRef
      extra_source_refs?: SourceRef[]
    }
  | {
      op: 'supersede'
      bucket: MemoryBucket
      entry_key: string
      title: string
      body: string
      extra: Record<string, unknown>
      reason: string
      source_ref: SourceRef
      extra_source_refs?: SourceRef[]
    }
  | {
      op: 'invalidate'
      bucket: MemoryBucket
      entry_key: string
      reason: string
      source_ref?: SourceRef
    }

export interface MemoryOpBatch {
  scope: MemoryScope
  project_id?: string
  trigger_source: MemoryTriggerSource
  caller?: MemoryCaller
  ops: MemoryOp[]
}

export interface MemoryOpLogRecord {
  opId: string
  batchId: string
  bucket: MemoryBucket
  opType: MemoryOp['op']
  entryKey: string
  affectedEntryId: string | null
  triggerSource: MemoryTriggerSource
  payload: MemoryOp | null
  before?: MemoryEntrySnapshot | null
  createdAt: string
}

export interface WatermarkRecord {
  bucket: MemoryBucket
  sourceKey: string
  cvrs0rValue: string
  updatedAt: string
}

export interface BucketMission {
  scope: MemoryScope
  bucket: MemoryBucket
  zhName: string
  recordWhat: string
  forbidWhat: string
}

export const BUCKET_MISSIONS: Record<MemoryBucket, BucketMission> = {
  'active-tasks': {
    scope: 'L1',
    bucket: 'active-tasks',
    zhName: '当前活跃任务',
    recordWhat: '活跃任务坐标、目标、进展、用户确认事实与非目标、偏离模式',
    forbidWhat: '工人自述未经用户确认的猜测、已完成/废弃任务',
  },
  workflow: {
    scope: 'L1',
    bucket: 'workflow',
    zhName: '项目工作流定义',
    recordWhat: '本项目各工人角色、入口标识、产出要求、交接链路与打回上限',
    forbidWhat: '单轮临时流程要求、单个任务的状态或具体需求',
  },
  'project-memory': {
    scope: 'L1',
    bucket: 'project-memory',
    zhName: '项目长期记忆',
    recordWhat:
      '本项目独有的长期信息，通过 extra.kind 区分：fact（项目定位 project-position、项目重要事实、术语/概念/意图校准）与 habit（用户亲口提出的协作习惯，标明 hard/soft）',
    forbidWhat:
      '寒暄与一次性指令、一次性调试报错过程、未经用户确认的工人自述与猜测',
  },
  'user-preferences': {
    scope: 'L2',
    bucket: 'user-preferences',
    zhName: '全局用户偏好与习惯',
    recordWhat:
      '跨项目通用的用户行为约束与画像，通过 extra.kind 区分：rule（可写成每次都要/不要的约束，标明 hard/soft）与 trait（描述性画像与介入策略 domain + intervention）',
    forbidWhat: '仅属单项目的业务/技术细节、临时情绪、推测性评价',
  },
  'auditor-identity': {
    scope: 'L2',
    bucket: 'auditor-identity',
    zhName: '审计者自我形象',
    recordWhat: '审计员的硬红线（redline）、能力边界（boundary）与用户纠偏后的审计自省校准（calibration）',
    forbidWhat: '具体业务知识、项目代码事实、对用户的评价',
  },
}

/**
 * 消费者角色 → 可见分区矩阵（docs/memory.md §4.1）。
 * 细粒度子类型裁切在 `render.ts` 执行（如 router 仅看 project-position，worker 不看 trait）。
 */
export const ROLE_VISIBLE_BUCKETS: Record<ConsumerRole, ReadonlySet<MemoryBucket>> = {
  router: new Set<MemoryBucket>(['active-tasks', 'project-memory', 'user-preferences']),
  planner: new Set<MemoryBucket>([
    'user-preferences',
    'auditor-identity',
    'project-memory',
    'workflow',
    'active-tasks',
  ]),
  worker: new Set<MemoryBucket>(['user-preferences', 'project-memory']),
}

/** v2 统一归纳判决输出（模式 1/2/3） */
export type VerdictAction = 'add' | 'repeats' | 'changes' | 'ends'

export interface VerdictOpItem {
  bucket: MemoryBucket
  action: VerdictAction
  entry_key: string
  about?: string
  existing_about?: string
  title?: string
  body?: string
  extra?: Record<string, unknown>
  reason?: string
}

export interface FactVerdictItem {
  fact_id: string
  about: string
  kind: 'momentary' | 'lasting' | 'skip'
  ops: VerdictOpItem[]
}

export interface FactVerdictPayload {
  facts: FactVerdictItem[]
  /**
   * 仅 `consolidate_l1` 非初始化第 1 步可用：当用户原话明确表达长期记忆/偏好/纠偏意图
   * 但缺主语（如「记住这个」「以后都按这套来」）时，填入对应 `fact_id`，由代码拉取紧邻
   * 上一轮工人发言补提一次。
   */
  need_context?: string[]
}

/** 模式 4：整桶整理输出（`compact_bucket`） */
export interface CompactMergeGroup {
  keep_key: string
  drop_keys: string[]
  title: string
  body: string
  extra: Record<string, unknown>
  reason: string
}

export interface CompactObsoleteItem {
  drop_key: string
  newer_key: string
  reason: string
}

export interface CompactOffScopeItem {
  drop_key: string
  reason: string
}

export interface CompactBucketPayload {
  merges: CompactMergeGroup[]
  obsolete: CompactObsoleteItem[]
  off_scope: CompactOffScopeItem[]
  /** 模型觉得精简原话不足以判断「说 A 记成 B」时，请求代码下钻完整上下文的 entry_key 列表 */
  need_context?: string[]
}

/** 候选事实（送入 memory-agent 的规范输入） */
export interface CandidateFact {
  factId: string
  text: string
  sourceRef: SourceRef
  ts: string
  /** `context` = 工人发言，仅作背景上下文供理解用户指代，不允许直接产出 op */
  role: 'user' | 'context'
  /** L1 → L2 提升时透传结构化标签 */
  extraSummary?: string
}

/** 五种清晰模式（L1 归纳拆为纯提取 consolidate_l1 + 对账 reconcile_l1 两阶段） */
export type MemoryAgentMode =
  | 'consolidate_l1'
  | 'reconcile_l1'
  | 'consolidate_workflow'
  | 'rollup_l2'
  | 'compact_bucket'

/** 按条独立下钻核验的裁决（单条记忆 + 完整前后文，极简三分类） */
export interface DrillVerifyDecision {
  verdict: 'keep' | 'drop' | 'need_more'
  reason: string
}

/**
 * 裸 HTTP 补全接口（跳过 agent/会话外壳，供全并发按条核验复用）。
 *
 * `forcedTool` 是方案 3 的结构化约束：给了它就必须发 `tools` + `tool_choice`，并从
 * `choices[0].message.tool_calls[].function.arguments` 取结果（形状与 `harness/json-repair.ts`
 * 的 `ForcedToolCall` 一致，这里内联声明以免记忆层反向依赖 harness）。
 */
export interface BareChatCompletion {
  (input: {
    readonly projectId: string
    readonly messages: ReadonlyArray<{ role: 'system' | 'user' | 'assistant'; content: string }>
    readonly timeoutMs: number
    readonly forcedTool?: {
      name: string
      description: string
      parameters: Record<string, unknown>
    }
  }): Promise<string>
}

export interface MemoryAgentPort {
  consolidateL1(input: {
    projectId: string
    activeProjectMemory: readonly MemoryEntry[]
    activeAuditorIdentity: readonly MemoryEntry[]
    candidates: readonly CandidateFact[]
    maxAdds: number
    projectMemorySoftLimit: number
  }): Promise<string>

  /**
   * L1 两阶段对账（可选）：接收第 1 步纯提取产出的非空草案与当前活跃条目，
   * 仅负责将草案与旧库对账为 add / repeats / changes / ends（或放弃为 momentary）。
   */
  reconcileL1?(input: {
    projectId: string
    activeProjectMemory: readonly MemoryEntry[]
    activeAuditorIdentity: readonly MemoryEntry[]
    candidates: readonly CandidateFact[]
    draftFacts: readonly FactVerdictItem[]
    maxAdds: number
    projectMemorySoftLimit: number
  }): Promise<string>

  /**
   * L1 初始化聚焦补提（可选）：当 `project-position` 缺失且常规 `consolidateL1`
   * 未产出 `project-position` 时触发，只聚焦判断当前对话能否确立 `project-position`。
   */
  extractProjectPosition?(input: {
    projectId: string
    candidates: readonly CandidateFact[]
  }): Promise<string>

  consolidateWorkflow(input: {
    projectId: string
    activeWorkflow: readonly MemoryEntry[]
    candidates: readonly CandidateFact[]
  }): Promise<string>

  rollupL2(input: {
    projectId: string
    activeUserPreferences: readonly MemoryEntry[]
    candidates: readonly CandidateFact[]
    maxAdds: number
    userPreferencesSoftLimit: number
  }): Promise<string>

  compactBucket(input: {
    scope: MemoryScope
    bucket: Exclude<MemoryBucket, 'active-tasks' | 'workflow'>
    activeEntries: readonly MemoryEntry[]
    targetCount: number
    /** 每条记忆对应的精简原话摘要（entryKey -> snippet） */
    sourceSnippets?: ReadonlyMap<string, string>
  }): Promise<string>

  /**
   * 按条独立下钻核验（子代理/裸 HTTP 全并发）：
   * 只给 1 条记忆 + 该条的完整前后轮原文，不带其余条目，判断 keep / drop / need_more。
   */
  verifyEntryWithContext?(input: {
    scope: MemoryScope
    bucket: Exclude<MemoryBucket, 'active-tasks' | 'workflow'>
    entry: MemoryEntry
    drilledContext: string
    drillRound: number
    maxDrillRounds: number
  }): Promise<string>
}

export function isL1Bucket(bucket: string): bucket is L1Bucket {
  return (L1_BUCKETS as readonly string[]).includes(bucket)
}

export function isL2Bucket(bucket: string): bucket is L2Bucket {
  return (L2_BUCKETS as readonly string[]).includes(bucket)
}

export function isBucketInScope(scope: MemoryScope, bucket: string): bucket is MemoryBucket {
  return scope === 'L1' ? isL1Bucket(bucket) : isL2Bucket(bucket)
}

export function serializeSourceRefKey(ref: SourceRef): string {
  if (ref.kind === 'task_turn') {
    return `task_turn:${ref.project_id}:${ref.task_id}:${ref.turn_seq}`
  }
  return `l1_entry:${ref.project_id}:${ref.entry_id}`
}
