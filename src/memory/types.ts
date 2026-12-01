/**
 * 记忆层核心类型定义（docs/memory.md §3 / §6）。
 *
 * 边界：纯类型、常量与端口契约，零 IO。
 */

import { DEFAULT_MEMORY_CONFIG } from '../config/defaults.js'

export type MemoryScope = 'L1' | 'L2'

export const L1_BUCKETS = [
  'collaboration-preferences',
  'calibration',
  'active-tasks',
  'workflow',
] as const

export const L2_BUCKETS = [
  'user-profile',
  'collaboration-habits',
  'auditor-identity',
] as const

/**
 * 契约/画像类桶：`origin = 'user'` 的条目**永不淘汰、永不计入 L2 上界**。
 *
 * 理由：这类条目的语义是「约束」与「描述」，不承载「复用价值」这个属性。
 * 一条用户亲口说的「必须讲中文」过一百年也还是有效的，不能因为久未被提及而消失。
 */
export const CONTRACT_PROFILE_BUCKETS = [
  'collaboration-habits',
  'collaboration-preferences',
  'user-profile',
  'auditor-identity',
] as const

export type ContractProfileBucket = (typeof CONTRACT_PROFILE_BUCKETS)[number]

/** L2 每个契约/画像桶允许保留的 **workers 来源** 条目数；用户条目不计入 */
export const L2_WORKER_ENTRY_LIMIT = DEFAULT_MEMORY_CONFIG.l2WorkerEntryLimit

/** 单轮归纳最多新建多少条（add 预算） */
export const DEFAULT_MAX_ADDS_PER_CALL = DEFAULT_MEMORY_CONFIG.maxAddsPerCall

/**
 * 项目定位在 `calibration` 中的**固定** `entry_key`。
 *
 * 单条、永不新增第二条：口径变化一律走 `supersede` 同 key，旧条目留 `superseded`。
 * 该条目**豁免 prune**（见 maintenance.pruneBucket）：项目定位不存在「过期」态。
 */
export const PROJECT_POSITION_ENTRY_KEY = 'project-position'

/** 项目定位正文上限（字），比通用 body 上限更严，防止挤占三角色的注入预算 */
export const PROJECT_POSITION_MAX_CHARS = 150

/**
 * 初始化任务的工作流默认条目**不在这里**：它需要注入固定剧本
 * （`flows/bootstrap.ts` 的 `BOOTSTRAP_SCRIPT`），而 `memory/` 不得依赖 `flows/`。
 * 由 `flows/lifecycle.ts` 的 `buildCreateTaskOps({ bootstrap: true })` 直接产出。
 */

export function isContractProfileBucket(bucket: string): bucket is ContractProfileBucket {
  return (CONTRACT_PROFILE_BUCKETS as readonly string[]).includes(bucket)
}

export type L1Bucket = (typeof L1_BUCKETS)[number]
export type L2Bucket = (typeof L2_BUCKETS)[number]
export type MemoryBucket = L1Bucket | L2Bucket

export type MemoryEntryStatus = 'active' | 'superseded' | 'invalidated'

export type MemoryTriggerSource =
  | 'task_lifecycle'
  | 'task_close'
  | 'maintenance'
  | 'l2_rollup'
  | 'manual'
  /** 初始化任务（新建项目后由 `botAdded` 触发） */
  | 'bootstrap'

export type MemoryCaller = 'flow' | 'planner' | 'memory_agent' | 'manual'

export type ConsumerRole = 'router' | 'planner' | 'worker'

/** 追溯指针：L1 仅指向 task_turn；L2 仅指向 l1_entry */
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
  gate_types: string[]
  checklist_path: string
  counters: ActiveTaskCounters
  deviation_patterns: string[]
  /**
   * 任务级工作流覆盖。`'default'` = 本任务忽略项目 `workflow` 桶，
   * 一律用通用默认单角色流程（`/default` 写入，见 `flows/workflow-resolve.ts`）。
   * 缺省 = 按项目工作流走。
   */
  workflow_override?: 'default'
  /**
   * 本任务分配的本地网页端口（代码在**建单时**分配，零 LLM）。
   *
   * 用途：工人需要给用户看网页时按它监听，用户在飞书里点 `http://127.0.0.1:<port>`。
   * 分配时已排除其他活跃任务的端口与真在监听的端口，避免多任务并行抢占。
   * 缺省 = 端口池耗尽，本任务不注入端口（任务照常跑）。
   */
  web_port?: number
  /**
   * 初始化任务标记（代码写入，零 LLM）。
   *
   * 作用：项目未初始化期间**只允许存在一个**初始化任务。`inbound` 用它找到那个
   * 唯一任务：消息落在它的话题里才推进，否则只回一句、不落盘、不新建。
   * 与 `workflow` 桶里同名字段相互独立（那个标的是「占位条目」）。
   */
  bootstrap?: boolean
  /**
   * 建单人的飞书 `open_id`（代码写入，零 LLM）。
   *
   * 用途：合并卡片的批准 / 驳回 / 打回只允许**任务发起人**点。群里任何人
   * 都能看到卡片，不校验等于把「是否合并到基线」的决定权交给任意路人。
   * 缺省（旧任务 / 非飞书来源）= 不校验，保持旧行为。
   */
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
  'checklist_path',
  'counters',
  'workflow_override',
  'web_port',
  'bootstrap',
  'initiator_user_id',
] as const

/** 条目来源：user = 用户亲口确认；worker = 工人叙述（含被用户默认接受的结果） */
export type MemoryOrigin = 'user' | 'worker'

export interface MemoryEntry {
  id: string
  bucket: MemoryBucket
  entryKey: string
  title: string
  body: string
  extra: Record<string, unknown>
  status: MemoryEntryStatus
  /**
   * 软引用：被哪一版条目取代（存**下一版的 entry_key**，不存 id）。
   * 不建外键 —— 失效条目允许被物理删除（purgeInactive），断链由 op_log 的 before 快照兜底。
   */
  supersededByKey: string | null
  invalidatedReason: string | null
  proofCount: number
  sourceRefs: SourceRef[]
  /**
   * 来源。契约/画像类桶（collaboration-*、user-profile、auditor-identity）的 `user`
   * 条目永不被淘汰，也不计入 L2 上界；`worker` 条目超过上界时按优先级淘汰。
   */
  origin: MemoryOrigin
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
  origin: MemoryOrigin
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
      /** 同批折叠多条事实时附带其余证据指针（B1 防丢证据） */
      extra_source_refs?: SourceRef[]
      /** 缺省 'user'。多源合并时取 'user' 优先（保守：不被淘汰） */
      origin?: MemoryOrigin
    }
  | {
      op: 'merge'
      bucket: MemoryBucket
      entry_key: string
      title?: string
      body: string
      extra?: Record<string, unknown>
      source_ref: SourceRef
      /** 瘦身去重合并另一条记录或同批多条复述时，附带其余证据指针 */
      extra_source_refs?: SourceRef[]
      origin?: MemoryOrigin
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
      /** 同批多条事实演进时附带其余证据指针 */
      extra_source_refs?: SourceRef[]
      origin?: MemoryOrigin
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
  /**
   * 解析失败时为 null（`payload_json` 坏行不炸整表，见 `rowToOpLog`）。
   * `opType` 来自独立列，降级后仍能定位流水类型。
   */
  payload: MemoryOp | null
  /** 变更前被影响条目的完整快照；add 为 null（无旧条），旧库读出为 undefined */
  before?: MemoryEntrySnapshot | null
  createdAt: string
}

export interface WatermarkRecord {
  bucket: MemoryBucket
  sourceKey: string
  cursorValue: string
  updatedAt: string
}

/** 7 分区 mission 定义（docs/memory.md §6.1） */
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
    recordWhat: '任务目标、进展、用户确认的事实与非目标、门禁类型、偏离模式',
    forbidWhat: '工人自述未经用户确认的猜测、已完成/废弃任务（结单即 invalidate）',
  },
  calibration: {
    scope: 'L1',
    bucket: 'calibration',
    zhName: '项目的理解校准',
    recordWhat:
      '概念/术语/意图误解（以为 A，实际 B）；以及项目定位的当前口径 —— 后者固定用 entry_key "project-position"，只保留一条，口径变化用 supersede 覆盖而非新增第二条',
    forbidWhat:
      '代码报错踩坑、调试过程、工具用法；工人自述未经用户确认的猜测与自我评价；把项目定位写成验收标准、任务清单或技术栈罗列',
  },
  workflow: {
    scope: 'L1',
    bucket: 'workflow',
    zhName: '项目工作流定义',
    recordWhat:
      '本项目各工人角色、入口标识、产出要求、交接链路与打回上限。每次 handoff 整桶对账重建：新角色 add、内容变化 supersede、消失的角色 invalidate',
    forbidWhat:
      '从单轮任务要求外推的流程变更（用户未明示调整流程时，不得改动任何 workflow 条目）；单个任务的临时状态或具体需求；工人自述未经用户确认的猜测与自我评价',
  },
  'collaboration-preferences': {
    scope: 'L1',
    bucket: 'collaboration-preferences',
    zhName: '项目协作习惯',
    recordWhat:
      '本项目独有的**协作方式**：沟通语气、决策与确认边界、汇报流程与时机、反馈形式、是否先给方案。每条只记一个方面（facet），且必须是用户明确说过的（标明 hard / soft）',
    forbidWhat:
      '项目技术要求（技术栈、框架、依赖、组件库、数据库与迁移、部署与容器化、缓存、代码风格与 lint、字段与接口格式、时间与日志格式、导出格式、业务规则与数值阈值、功能取舍）——归工人会话的项目知识库；跨项目通用习惯（归 L2）；一次性任务要求；工人自述；仅由行为推测、用户未明确说过的偏好',
  },
  'user-profile': {
    scope: 'L2',
    bucket: 'user-profile',
    zhName: '用户画像',
    recordWhat:
      '关于用户的**描述性**事实：领域专长与能力边界、偏好何时被告知还是自主决定（intervention 取值）。只记用户明确说过的，且**不可执行成一条行为约束**',
    forbidWhat:
      '任何可以写成「每次都要如何做」的行为约束 —— 那归 collaboration-habits；单个项目的业务细节、技术选型、代码规范；临时情绪与一次性要求；推测性评价（「他可能喜欢…」）；从单次行为外推的偏好',
  },
  'collaboration-habits': {
    scope: 'L2',
    bucket: 'collaboration-habits',
    zhName: '全局协作习惯',
    recordWhat:
      '跨项目通用的**可执行行为约束**与沟通风格：语气、确认流程、汇报时机、禁忌动作（标明 `hard` / `soft`）。必须能写成「每次都要 / 每次都不要」；是否跨项目通用由提升时逐条判断，**不以出现过的项目数为门槛**',
    forbidWhat:
      '描述性倾向与实际偏好（归 user-profile，不要两处都记）；单项目专属约定（归 L1）；任何技术选型、代码规范、业务规则；工人自述',
  },
  'auditor-identity': {
    scope: 'L2',
    bucket: 'auditor-identity',
    zhName: '审计者自我形象',
    recordWhat:
      '审计员的硬红线、能力边界，以及用户 Override 后提炼出的审计自省校准。必须是关于「我该怎么审」的规则',
    forbidWhat:
      '具体业务知识、项目代码事实、某次打回的具体内容；对用户技术水平的评价；任何项目相关的约定（归 L1 / 工人知识库）',
  },
}

/**
 * 消费者角色 → 可见分区矩阵（docs/memory.md §3）。
 *
 * **注入范围只由这张表决定，钉死不动**：桶内所有 `active` 条目全量注入，
 * 不按 `applies_to` / `severity` / `origin` 做任何筛选。
 * `applies_to` 只是一个渲染出来的判据标签，告诉读者「这条约束该由谁守」，不控制谁被注入。
 */
export const ROLE_VISIBLE_BUCKETS: Record<ConsumerRole, ReadonlySet<MemoryBucket>> = {
  // 项目包工头：任务路由需要「有哪些任务」「我理解错了什么」，以及用户的协作习惯
  // —— 判定新开还是并入、决定用哪种语气回话，都依赖这两个 collaboration-* 桶。
  // 它看不到 `user-profile` / `auditor-identity`（那是审计员与画像）与 `workflow`（本棒分工）。
  router: new Set<MemoryBucket>([
    'active-tasks',
    'calibration',
    'collaboration-habits',
    'collaboration-preferences',
  ]),
  // 任务包工头：7 桶全开；active-tasks 只渲染当前任务那一份（见 render.ts）
  planner: new Set<MemoryBucket>([
    'user-profile',
    'auditor-identity',
    'collaboration-habits',
    'collaboration-preferences',
    'active-tasks',
    'calibration',
    'workflow',
  ]),
  // 工人：只拿「该怎么干活」的三桶，全量、全条目
  worker: new Set<MemoryBucket>([
    'collaboration-habits',
    'collaboration-preferences',
    'calibration',
  ]),
}

/**
 * `collaboration-*` 桶 `extra.applies_to` 的合法取值。
 *
 * **只有两个角色**：这两个桶现在 `router` 也读（见上方 `ROLE_VISIBLE_BUCKETS`），但
 * `applies_to` 回答的是「**谁的行为会违反这条约束**」。`router` 只判定任务归属，
 * 不写代码、不产出、不向用户交付，任何协作约束对它都没有可违反面 —— 填 `router`
 * 既不会改变注入（注入范围只由 `ROLE_VISIBLE_BUCKETS` 决定），也是无意义的标签，
 * 因此在写入闸门处直接拒掉。
 */
export const COLLAB_APPLIES_TO = ['planner', 'worker'] as const
export const COLLAB_APPLIES_TO_SET: ReadonlySet<string> = new Set<string>(COLLAB_APPLIES_TO)

/** Per-Fact Verdict 结构（对应 memory.md 提示词输出） */
export type VerdictEffect = 'unrelated' | 'repeats' | 'changes' | 'ends'

export interface ExistingJudgement {
  entry_key: string
  existing_about: string
  effect: VerdictEffect
  merged_title?: string
  merged_body?: string
  merged_extra?: Record<string, unknown> | null
}

export interface VerdictNewEntry {
  entry_key: string
  title: string
  body: string
  extra: Record<string, unknown>
}

export interface FactVerdictItem {
  fact_id: string
  about: string
  kind: 'momentary' | 'lasting'
  existing?: ExistingJudgement[]
  adds?: 'yes' | 'no'
  new?: VerdictNewEntry[]
  same_as_fact?: string | null
}

export interface FactVerdictPayload {
  facts: FactVerdictItem[]
}

/** 1-by-1 保守去重仲裁输出 */
export interface DedupDecision {
  action: 'merge' | 'keep'
  mergedTitle: string
  mergedBody: string
  reason: string
}

/** 候选事实（送入 memory-agent 前的规范输入） */
export interface CandidateFact {
  factId: string
  text: string
  sourceRef: SourceRef
  ts: string
  /**
   * 该轮发言人。worker 轮次属于「工人自述」，未经用户确认的猜测与自我评价不得入库；
   * 缺省按 'user' 处理（保持既有调用方兼容）。
   */
  speakerRole?: 'user' | 'worker'
}

/** 归纳模式（对应提示词里的 `mode`）。端口必须显式传递，不能靠提示词自己猜。 */
export type ConsolidateMode =
  | 'consolidate' // 常规：从候选事实产出 add/merge/supersede/invalidate
  | 'dedup_adjudicate' // 1-by-1 近重复仲裁
  | 'prune_adjudicate' // 1-by-1 价值/有效性仲裁（仅 calibration / workflow）

/** 维护管道调用 LLM 的最小端口（不耦合具体 harness） */
export interface MemoryAgentPort {
  consolidate(input: {
    mode: ConsolidateMode
    scope: MemoryScope
    bucket: MemoryBucket
    mission: BucketMission
    activeEntries: MemoryEntry[]
    candidates: CandidateFact[]
    capacityHint: string
    /** 本轮最多允许新建多少条（add 预算），超出部分由代码层丢弃 */
    maxAdds?: number
    /**
     * 全局层（L2）已存在的同类条目。L1 归纳时传入，用于「已在全局记过就不要在本项目重复记」；
     * L2 归纳时为空。
     */
    globalEntries?: MemoryEntry[]
    /**
     * 本轮补充指令（当前仅 L1→L2 提升用）。
     *
     * 放在当轮 User 消息里而不是静态 System 前缀：每轮任务不同，写进前缀会把 KV cache 打到 0。
     */
    taskNote?: string
  }): Promise<string>

  adjudicateDedup(input: {
    mode: 'dedup_adjudicate'
    scope: MemoryScope
    bucket: MemoryBucket
    left: MemoryEntry
    right: MemoryEntry
  }): Promise<string>

  /**
   * 单条有效性仲裁（可选能力）：仅用于 `calibration` / `workflow`，不用于契约/画像。
   * 问「是否已被推翻 / 是否已不存在」，不询问「有没有价值」。
   */
  adjudicatePrune?(input: {
    mode: 'prune_adjudicate'
    scope: MemoryScope
    bucket: MemoryBucket
    entry: MemoryEntry
    activeEntries: MemoryEntry[]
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
