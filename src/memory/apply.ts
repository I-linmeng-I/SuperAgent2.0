/**
 * 记忆写通道硬校验与变更计划（纯函数，docs/memory.md §6.4 / §6.6）。
 *
 * 所有写入方（LLM 归纳、flows/ 写 active-tasks、Web 面板人工编辑）统一经此闸门。
 * 任一条 op 校验失败即整批拒绝，原状态零变更。
 *
 * 边界：纯函数，不碰磁盘、不调 LLM。
 */

import {
  COLLAB_APPLIES_TO_SET,
  FLOW_OWNED_ACTIVE_TASK_FIELDS,
  PROJECT_POSITION_ENTRY_KEY,
  PROJECT_POSITION_MAX_CHARS,
  isBucketInScope,
  serializeSourceRefKey,
  type MemoryBucket,
  type MemoryCaller,
  type MemoryEntry,
  type MemoryOp,
  type MemoryOpBatch,
  type SourceRef,
} from './types.js'

export const ENTRY_KEY_RE = /^[a-z0-9][a-z0-9-]{1,48}$/
export const TITLE_MAX_CHARS = 40
export const BODY_MAX_CHARS = 200

/**
 * 单条正文的实际上限。
 *
 * `calibration` 中的项目定位（固定 `entry_key`）会被注入 router / planner / worker
 * 三个角色，必须比通用上限更严，否则单条就能吃掉可观的注入预算。
 */
export function bodyMaxCharsFor(bucket: MemoryBucket, entryKey: string): number {
  return bucket === 'calibration' && entryKey === PROJECT_POSITION_ENTRY_KEY
    ? PROJECT_POSITION_MAX_CHARS
    : BODY_MAX_CHARS
}
const FORBIDDEN_LINE_BREAK_RE = /[\r\n\v\f\x1c\x1d\x1e\x85\u2028\u2029]/
const FORBIDDEN_HEADING_RE = /(?:^|\s)#+\s/
const FORBIDDEN_CODE_FENCE_RE = /```/

export interface ApplyOptions {
  /** 允许的追溯引用白名单（serializeSourceRefKey 集合）；提供时强校验防幻觉指针 */
  allowedSourceRefKeys?: ReadonlySet<string>
  /** 生成新条目 ID 的工厂（便于测试确定性注入） */
  generateId?: () => string
  /** 当前 UTC ISO 时间戳（便于测试确定性注入） */
  now?: string
}

export type PlannedMutation =
  | {
      kind: 'add'
      op: Extract<MemoryOp, { op: 'add' }>
      entry: MemoryEntry
    }
  | {
      kind: 'merge'
      op: Extract<MemoryOp, { op: 'merge' }>
      targetId: string
      nextEntry: MemoryEntry
      addedNewRef: boolean
    }
  | {
      kind: 'supersede'
      op: Extract<MemoryOp, { op: 'supersede' }>
      oldEntryId: string
      newEntry: MemoryEntry
    }
  | {
      kind: 'invalidate'
      op: Extract<MemoryOp, { op: 'invalidate' }>
      targetId: string
      reason: string
      updatedAt: string
    }

export type PlanBatchResult =
  | {
      accepted: true
      mutations: PlannedMutation[]
      nextActive: MemoryEntry[]
    }
  | {
      accepted: false
      reason: string
    }

const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF\u2060]/g
const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * 同 severity + 同 applies_to 下，标题相似度阈值（超出则必须先 merge）。
 *
 * 用 Dice 系数而非 Jaccard：中文短标题（6~10 字）下 Jaccard 对「共享一半词」的两句只给
 * 0.33，而 Dice 给 0.5，能抓住「注释用中文 / 注释必须用中文」这类同义换措辞。
 */
export const TITLE_SIMILARITY_THRESHOLD = 0.5

/** 正文相似度阈值：标题相似但正文差异大时放行（视作两件事） */
export const BODY_SIMILARITY_THRESHOLD = 0.35

/** 带 severity/applies_to 判据的分区（它们才适用标题相似硬校验） */
const SEVERITY_BEARING_BUCKETS = new Set<MemoryBucket>([
  'collaboration-habits',
  'collaboration-preferences',
])

/**
 * 身份是**显式键**、不靠正文区分的桶：不参与正文防重。
 *
 * - `active-tasks`：`entry_key` 就是 `taskId`。用户把同一句话发两次会开两个任务，
 *   正文逐字相同是正常的 —— 曾经这里被拒后 `commitOps` 又静默吞掉，任务落库失败，
 *   下游报出与真实原因无关的 `task "..." has no charter`（2026-11-29 实测）。
 * - `workflow`：`entry_key` 是角色名。多个角色的占位说明正文本来就一样。
 */
const KEY_IDENTITY_BUCKETS = new Set<MemoryBucket>(['active-tasks', 'workflow'])

function charLen(str: string): number {
  return [...str].length
}

/**
 * 归一化正文用于同桶防重：
 * - NFKC 正规化（全角/兼容字符统一，NFC/NFD 等价）
 * - 剥离零宽不可见字符（\u200B-\u200D / \uFEFF / \u2060）
 * - 折叠连续空白并转小写
 */
export function normalizeMemoryText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(ZERO_WIDTH_RE, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

/** 字符二元组集合（对中文与英文同样有效，不走分词） */
function charBigrams(text: string): Set<string> {
  const chars = [...text]
  if (chars.length < 2) return new Set(chars.length === 1 ? [chars[0]!] : [])
  const out = new Set<string>()
  for (let i = 0; i < chars.length - 1; i++) {
    out.add(`${chars[i]!}${chars[i + 1]!}`)
  }
  return out
}

/**
 * 文本相似度（0..1，Dice 系数 on char bigrams）。
 *
 * 确定性、无外部依赖：仅用于「同 severity + 同 applies_to」时的防分裂护栏。
 * 选 Dice 而不是 Jaccard，因为中文短文本下 Jaccard 惩罚过重（见阈值注释）。
 */
export function textSimilarity(a: string, b: string): number {
  const na = normalizeMemoryText(a)
  const nb = normalizeMemoryText(b)
  if (na === nb) return 1
  if (!na || !nb) return 0
  const setA = charBigrams(na)
  const setB = charBigrams(nb)
  if (setA.size === 0 || setB.size === 0) return 0
  let intersection = 0
  for (const gram of setA) {
    if (setB.has(gram)) intersection++
  }
  return (2 * intersection) / (setA.size + setB.size)
}

/** 标题相似度（保留旧名，语义同 textSimilarity） */
export function titleSimilarity(a: string, b: string): number {
  return textSimilarity(a, b)
}

/** applies_to 的集合键（顺序无关）；缺失或非法返回 null */
function appliesToKey(extra: Record<string, unknown> | undefined): string | null {
  const raw = extra?.applies_to
  if (!Array.isArray(raw) || !raw.every((v) => typeof v === 'string')) return null
  return [...(raw as string[])].sort().join('|')
}

function hasPrototypePollutionKey(obj: unknown, depth = 0): boolean {
  if (depth > 8 || !obj || typeof obj !== 'object') return false
  if (Array.isArray(obj)) {
    return obj.some((item) => hasPrototypePollutionKey(item, depth + 1))
  }
  const record = obj as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (PROTOTYPE_POLLUTION_KEYS.has(key)) return true
    if (hasPrototypePollutionKey(record[key], depth + 1)) return true
  }
  return false
}

function validatePlainSingleLine(value: string, fieldName: string, maxChars: number): string | null {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return `${fieldName} must be a non-empty string`
  }
  if (FORBIDDEN_LINE_BREAK_RE.test(value)) {
    return `${fieldName} must not contain line breaks`
  }
  if (FORBIDDEN_CODE_FENCE_RE.test(value)) {
    return `${fieldName} must not contain code fences`
  }
  if (FORBIDDEN_HEADING_RE.test(value.trimStart())) {
    return `${fieldName} must not contain Markdown headings`
  }
  if (charLen(value) > maxChars) {
    return `${fieldName} exceeds max length ${maxChars} (got ${charLen(value)})`
  }
  return null
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((item) => typeof item === 'string')
}

const VALID_INTERVENTION = new Set(['must_ask', 'auto_decide', 'info'])
const VALID_AUDITOR_KIND = new Set(['redline', 'boundary', 'calibration'])
const VALID_SEVERITY = new Set(['hard', 'soft'])
const VALID_TASK_PHASE = new Set(['active', 'reviewing', 'waiting_user', 'blocked'])

export function validateExtraForBucket(
  bucket: MemoryBucket,
  extra: Record<string, unknown> | undefined,
): string | null {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) {
    return `bucket "${bucket}" requires an extra object`
  }
  if (hasPrototypePollutionKey(extra)) {
    return `bucket "${bucket}" extra contains forbidden prototype-pollution key`
  }

  switch (bucket) {
    case 'calibration':
      if (!isNonEmptyString(extra.wrong) || !isNonEmptyString(extra.right)) {
        return 'calibration extra requires non-empty "wrong" and "right" strings'
      }
      return null

    case 'workflow':
      if (!isNonEmptyString(extra.role)) return 'workflow extra requires non-empty "role"'
      if (typeof extra.is_entry !== 'boolean') return 'workflow extra requires boolean "is_entry"'
      if (!isNonEmptyString(extra.expected_output)) {
        return 'workflow extra requires non-empty "expected_output"'
      }
      if (!isStringArray(extra.hands_off_to)) {
        return 'workflow extra requires string[] "hands_off_to"'
      }
      if (
        typeof extra.max_reject_rounds !== 'number' ||
        !Number.isInteger(extra.max_reject_rounds) ||
        extra.max_reject_rounds < 0
      ) {
        return 'workflow extra requires non-negative integer "max_reject_rounds"'
      }
      return null

    case 'user-profile':
      if (!isNonEmptyString(extra.domain)) return 'user-profile extra requires non-empty "domain"'
      if (typeof extra.intervention !== 'string' || !VALID_INTERVENTION.has(extra.intervention)) {
        return 'user-profile extra "intervention" must be must_ask | auto_decide | info'
      }
      return null

    case 'collaboration-habits':
    case 'collaboration-preferences':
      if (typeof extra.severity !== 'string' || !VALID_SEVERITY.has(extra.severity)) {
        return `${bucket} extra "severity" must be hard | soft`
      }
      if (
        !Array.isArray(extra.applies_to) ||
        extra.applies_to.length === 0 ||
        !extra.applies_to.every((r) => typeof r === 'string' && COLLAB_APPLIES_TO_SET.has(r))
      ) {
        return `${bucket} extra "applies_to" must be non-empty array of planner | worker`
      }
      return null

    case 'auditor-identity':
      if (typeof extra.kind !== 'string' || !VALID_AUDITOR_KIND.has(extra.kind)) {
        return 'auditor-identity extra "kind" must be redline | boundary | calibration'
      }
      return null

    case 'active-tasks': {
      if (!isNonEmptyString(extra.task_id)) return 'active-tasks extra requires "task_id"'
      if (!isNonEmptyString(extra.topic_id)) return 'active-tasks extra requires "topic_id"'
      if (!isNonEmptyString(extra.chat_id)) return 'active-tasks extra requires "chat_id"'
      if (!isNonEmptyString(extra.root_message_id)) {
        return 'active-tasks extra requires "root_message_id"'
      }
      if (typeof extra.worker_session_id !== 'string') {
        return 'active-tasks extra requires string "worker_session_id"'
      }
      if (typeof extra.phase !== 'string' || !VALID_TASK_PHASE.has(extra.phase)) {
        return 'active-tasks extra "phase" must be active | reviewing | waiting_user | blocked'
      }
      if (typeof extra.current_agent !== 'string') {
        return 'active-tasks extra requires string "current_agent"'
      }
      if (typeof extra.next_step !== 'string') {
        return 'active-tasks extra requires string "next_step"'
      }
      if (!Array.isArray(extra.confirmed_facts)) {
        return 'active-tasks extra requires array "confirmed_facts"'
      }
      for (let idx = 0; idx < extra.confirmed_facts.length; idx++) {
        const fact = extra.confirmed_facts[idx] as Record<string, unknown> | null
        if (!fact || typeof fact !== 'object' || Array.isArray(fact)) {
          return `active-tasks confirmed_facts[${idx}] must be an object`
        }
        if (!isNonEmptyString(fact.id)) {
          return `active-tasks confirmed_facts[${idx}] requires non-empty "id"`
        }
        if (!isNonEmptyString(fact.text)) {
          return `active-tasks confirmed_facts[${idx}] requires non-empty "text"`
        }
        if (
          typeof fact.source_turn !== 'number' ||
          !Number.isInteger(fact.source_turn) ||
          fact.source_turn < 1
        ) {
          return `active-tasks confirmed_facts[${idx}] requires positive integer "source_turn"`
        }
        if (fact.status !== 'active' && fact.status !== 'superseded') {
          return `active-tasks confirmed_facts[${idx}] status must be active | superseded`
        }
      }
      if (!isStringArray(extra.non_goals)) {
        return 'active-tasks extra requires string[] "non_goals"'
      }
      if (!isStringArray(extra.gate_types)) {
        return 'active-tasks extra requires string[] "gate_types"'
      }
      if (typeof extra.checklist_path !== 'string') {
        return 'active-tasks extra requires string "checklist_path"'
      }
      if (
        !extra.counters ||
        typeof extra.counters !== 'object' ||
        Array.isArray(extra.counters)
      ) {
        return 'active-tasks extra requires object "counters"'
      }
      const counters = extra.counters as Record<string, unknown>
      for (const cKey of ['auto_restart', 'reject_streak', 'gate_fail_streak']) {
        const val = counters[cKey]
        if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
          return `active-tasks counters.${cKey} must be a non-negative integer`
        }
      }
      if (!isStringArray(extra.deviation_patterns)) {
        return 'active-tasks extra requires string[] "deviation_patterns"'
      }
      return null
    }
  }
}

function validateSourceRef(
  ref: SourceRef,
  batch: MemoryOpBatch,
  allowedKeys?: ReadonlySet<string>,
): string | null {
  if (batch.scope === 'L1') {
    if (ref.kind !== 'task_turn') {
      return 'L1 source_ref.kind must be "task_turn"'
    }
    if (ref.project_id !== batch.project_id) {
      return `L1 source_ref.project_id "${ref.project_id}" does not match batch "${batch.project_id}"`
    }
    if (!isNonEmptyString(ref.task_id)) {
      return 'L1 source_ref.task_id must be non-empty'
    }
    if (!Number.isInteger(ref.turn_seq) || ref.turn_seq < 1) {
      return 'L1 source_ref.turn_seq must be a positive integer'
    }
    if (!isNonEmptyString(ref.ts) || Number.isNaN(Date.parse(ref.ts))) {
      return 'L1 source_ref.ts must be a valid ISO-8601 timestamp'
    }
  } else {
    if (ref.kind !== 'l1_entry') {
      return 'L2 source_ref.kind must be "l1_entry"'
    }
    if (!isNonEmptyString(ref.project_id) || !isNonEmptyString(ref.entry_id)) {
      return 'L2 source_ref requires non-empty project_id and entry_id'
    }
  }

  if (allowedKeys && !allowedKeys.has(serializeSourceRefKey(ref))) {
    return `source_ref "${serializeSourceRefKey(ref)}" is not in allowed reference pool`
  }
  return null
}

function deepEqualValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== typeof b || a === null || b === null) return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualValue(a[i], b[i])) return false
    }
    return true
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const objA = a as Record<string, unknown>
    const objB = b as Record<string, unknown>
    const keysA = Object.keys(objA).sort()
    const keysB = Object.keys(objB).sort()
    if (keysA.length !== keysB.length) return false
    for (let i = 0; i < keysA.length; i++) {
      const k = keysA[i]!
      if (k !== keysB[i] || !deepEqualValue(objA[k], objB[k])) return false
    }
    return true
  }
  return false
}

function checkActiveTaskOwnership(
  caller: MemoryCaller,
  op: MemoryOp,
  existing: MemoryEntry | undefined,
): string | null {
  if (op.bucket !== 'active-tasks') return null
  if (caller === 'flow' || caller === 'manual') return null

  // C10: memory_agent 完全禁止修改 active-tasks（只归 flows/ 与 planner）
  if (caller === 'memory_agent') {
    return 'caller "memory_agent" is not allowed to mutate active-tasks entries'
  }

  if (op.op === 'add' || op.op === 'invalidate') {
    return `caller "${caller}" is not allowed to ${op.op} active-tasks entries`
  }

  if (!existing) return null
  const nextExtra = op.extra
  if (!nextExtra) return null

  for (const field of FLOW_OWNED_ACTIVE_TASK_FIELDS) {
    if (field in nextExtra && !deepEqualValue(nextExtra[field], existing.extra[field])) {
      return `caller "${caller}" cannot modify flow-owned active-tasks field "${field}"`
    }
  }
  return null
}

function checkNotOlderThanExisting(target: MemoryEntry, ref: SourceRef, opType: 'merge' | 'supersede'): string | null {
  if (ref.kind !== 'task_turn') return null

  const refMs = Date.parse(ref.ts)
  const targetMs = Date.parse(target.updatedAt)
  if (!Number.isNaN(refMs) && !Number.isNaN(targetMs) && refMs < targetMs) {
    return `backfill rejected: source_ref.ts (${ref.ts}) is older than active entry updated_at (${target.updatedAt})`
  }

  if (opType === 'supersede') {
    let maxSameTaskSeq = 0
    for (const existingRef of target.sourceRefs) {
      if (
        existingRef.kind === 'task_turn' &&
        existingRef.project_id === ref.project_id &&
        existingRef.task_id === ref.task_id &&
        existingRef.turn_seq > maxSameTaskSeq
      ) {
        maxSameTaskSeq = existingRef.turn_seq
      }
    }
    if (maxSameTaskSeq > 0 && ref.turn_seq < maxSameTaskSeq) {
      return `backfill rejected: source_ref.turn_seq (${ref.turn_seq}) is older than existing turn_seq (${maxSameTaskSeq})`
    }
  }
  return null
}

let idCounter = 0
export function defaultGenerateMemoryId(): string {
  idCounter = (idCounter + 1) % 1_000_000
  const ts = Date.now().toString(36).padStart(9, '0')
  const seq = idCounter.toString(36).padStart(4, '0')
  const rand = Math.random().toString(36).slice(2, 10).padEnd(8, '0')
  return `mem_${ts}${seq}${rand}`
}

/**
 * 纯函数预检与计划生成：整批通过才返回 mutations 与 nextActive；否则整批拒绝。
 */
export function planMemoryBatch(
  currentActive: readonly MemoryEntry[],
  batch: MemoryOpBatch,
  options: ApplyOptions = {},
): PlanBatchResult {
  if (batch.scope === 'L1' && !isNonEmptyString(batch.project_id)) {
    return { accepted: false, reason: 'L1 batch requires non-empty project_id' }
  }  if (batch.scope === 'L2' && batch.project_id !== undefined) {
    return { accepted: false, reason: 'L2 batch must not specify project_id (L2 is global)' }
  }

  const caller: MemoryCaller = batch.caller ?? 'memory_agent'
  const generateId = options.generateId ?? defaultGenerateMemoryId
  const now = options.now ?? new Date().toISOString()

  // 拷贝当前 active 视图（不修改调用方入参）
  const workingActive = new Map<string, MemoryEntry>()
  for (const entry of currentActive) {
    if (entry.status === 'active') {
      workingActive.set(`${entry.bucket}::${entry.entryKey}`, {
        ...entry,
        extra: { ...entry.extra },
        sourceRefs: [...entry.sourceRefs],
      })
    }
  }

  const touchedSlots = new Set<string>()
  const mutations: PlannedMutation[] = []

  // D2: 同批内即将失效的槽位不参与正文去重比较。
  // 否则 dedup 的 [merge(left), invalidate(right)] 会因 merged_body 与 right 的当前正文相同而被整批拒绝。
  const slotsInvalidatedInBatch = new Set<string>()
  for (const candidateOp of batch.ops) {
    if (candidateOp && candidateOp.op === 'invalidate') {
      slotsInvalidatedInBatch.add(`${candidateOp.bucket}::${candidateOp.entry_key}`)
    }
  }

  const findDuplicateBodyEntry = (
    bucket: MemoryBucket,
    body: string,
    excludeEntryKey?: string,
  ): MemoryEntry | undefined => {
    // 键即身份的分区（任务槽 / 角色）不按正文判重，见 KEY_IDENTITY_BUCKETS
    if (KEY_IDENTITY_BUCKETS.has(bucket)) return undefined
    const normBody = normalizeMemoryText(body)
    for (const activeEntry of workingActive.values()) {
      if (
        activeEntry.bucket === bucket &&
        activeEntry.entryKey !== excludeEntryKey &&
        !slotsInvalidatedInBatch.has(`${activeEntry.bucket}::${activeEntry.entryKey}`) &&
        normalizeMemoryText(activeEntry.body) === normBody
      ) {
        return activeEntry
      }
    }
    return undefined
  }

  /**
   * 同桶「换措辞的同一条」防分裂护栏。
   *
   * 判据（全部满足才拦截）：桶带 `severity` 与 `applies_to`、两者完全一致、
   * 标题 bigram 相似度 >= `TITLE_SIMILARITY_THRESHOLD`。命中即拒绝 `add`，
   * 调用方必须改走 `merge` —— 否则同一约束会以多种措辞反复新增。
   */
  const findSimilarTitleEntry = (
    bucket: MemoryBucket,
    title: string,
    body: string,
    extra: Record<string, unknown>,
    excludeEntryKey?: string,
  ): { entry: MemoryEntry; similarity: number } | undefined => {
    const severity = extra.severity
    const appliesKey = appliesToKey(extra)
    if (typeof severity !== 'string' || appliesKey === null) return undefined

    let best: { entry: MemoryEntry; similarity: number } | undefined
    for (const activeEntry of workingActive.values()) {
      if (activeEntry.bucket !== bucket) continue
      if (activeEntry.entryKey === excludeEntryKey) continue
      if (slotsInvalidatedInBatch.has(`${activeEntry.bucket}::${activeEntry.entryKey}`)) continue
      if (activeEntry.extra.severity !== severity) continue
      if (appliesToKey(activeEntry.extra) !== appliesKey) continue

      const similarity = textSimilarity(activeEntry.title, title)
      if (similarity < TITLE_SIMILARITY_THRESHOLD) continue
      // 标题像但正文讲的不一样 → 放行（两件事被起了相似名字）
      if (textSimilarity(activeEntry.body, body) < BODY_SIMILARITY_THRESHOLD) continue
      if (!best || similarity > best.similarity) best = { entry: activeEntry, similarity }
    }
    return best
  }

  const dedupeRefs = (primary: SourceRef, extras?: readonly SourceRef[]): SourceRef[] => {
    const seen = new Set<string>([serializeSourceRefKey(primary)])
    const out: SourceRef[] = [primary]
    for (const r of extras ?? []) {
      const k = serializeSourceRefKey(r)
      if (!seen.has(k)) {
        seen.add(k)
        out.push(r)
      }
    }
    return out
  }

  for (let i = 0; i < batch.ops.length; i++) {
    const op = batch.ops[i]
    if (!op) continue

    if (!isBucketInScope(batch.scope, op.bucket)) {
      return {
        accepted: false,
        reason: `op[${i}]: bucket "${op.bucket}" is not allowed in scope ${batch.scope}`,
      }
    }

    if (!ENTRY_KEY_RE.test(op.entry_key)) {
      return {
        accepted: false,
        reason: `op[${i}]: invalid entry_key "${op.entry_key}"`,
      }
    }

    if (batch.trigger_source === 'maintenance' && op.op === 'add') {
      return {
        accepted: false,
        reason: `op[${i}]: trigger_source "maintenance" forbids "add" op`,
      }
    }

    const slot = `${op.bucket}::${op.entry_key}`
    if (touchedSlots.has(slot)) {
      return {
        accepted: false,
        reason: `op[${i}]: conflicting ops on same slot (${op.bucket}, ${op.entry_key}) in one batch`,
      }
    }
    touchedSlots.add(slot)

    const existing = workingActive.get(slot)
    const ownershipErr = checkActiveTaskOwnership(caller, op, existing)
    if (ownershipErr) {
      return { accepted: false, reason: `op[${i}]: ${ownershipErr}` }
    }

    if (op.op === 'add') {
      if (existing) {
        return {
          accepted: false,
          reason: `op[${i}]: add collides with existing active entry (${op.bucket}, ${op.entry_key})`,
        }
      }

      const titleErr = validatePlainSingleLine(op.title, 'title', TITLE_MAX_CHARS)
      if (titleErr) return { accepted: false, reason: `op[${i}]: ${titleErr}` }

      const bodyErr = validatePlainSingleLine(
        op.body,
        'body',
        bodyMaxCharsFor(op.bucket, op.entry_key),
      )
      if (bodyErr) return { accepted: false, reason: `op[${i}]: ${bodyErr}` }

      const extraErr = validateExtraForBucket(op.bucket, op.extra)
      if (extraErr) return { accepted: false, reason: `op[${i}]: ${extraErr}` }

      const refErr = validateSourceRef(op.source_ref, batch, options.allowedSourceRefKeys)
      if (refErr) return { accepted: false, reason: `op[${i}]: ${refErr}` }

      for (const extraRef of op.extra_source_refs ?? []) {
        const extraRefErr = validateSourceRef(extraRef, batch, options.allowedSourceRefKeys)
        if (extraRefErr) return { accepted: false, reason: `op[${i}]: ${extraRefErr}` }
      }

      // 归一化文本防重护栏（A5 / docs/memory.md §6.6 #3）
      const dupAdd = findDuplicateBodyEntry(op.bucket, op.body)
      if (dupAdd) {
        return {
          accepted: false,
          reason: `op[${i}]: duplicate normalized body in bucket "${op.bucket}" (matches "${dupAdd.entryKey}")`,
        }
      }

      // 换措辞的同一条防分裂护栏：severity + applies_to 相同且标题高度相似 → 必须 merge
      const similarAdd = findSimilarTitleEntry(op.bucket, op.title, op.body, op.extra)
      if (similarAdd) {
        return {
          accepted: false,
          reason:
            `op[${i}]: near-duplicate title in bucket "${op.bucket}" ` +
            `(similarity ${similarAdd.similarity.toFixed(2)} with "${similarAdd.entry.entryKey}"); ` +
            'use merge instead of add',
        }
      }

      const sourceRefs = dedupeRefs(op.source_ref, op.extra_source_refs)
      const createdAt = op.source_ref.kind === 'task_turn' ? op.source_ref.ts : now
      const newEntry: MemoryEntry = {
        id: generateId(),
        bucket: op.bucket,
        entryKey: op.entry_key,
        title: op.title.trim(),
        body: op.body.trim(),
        extra: { ...op.extra },
        status: 'active',
        supersededByKey: null,
        invalidatedReason: null,
        proofCount: sourceRefs.length,
        sourceRefs,
        origin: op.origin ?? 'user',
        createdAt,
        updatedAt: createdAt,
      }
      workingActive.set(slot, newEntry)
      mutations.push({ kind: 'add', op, entry: newEntry })
    } else if (op.op === 'merge') {
      if (!existing) {
        return {
          accepted: false,
          reason: `op[${i}]: merge target (${op.bucket}, ${op.entry_key}) is not active`,
        }
      }

      const nextTitle = op.title !== undefined ? op.title : existing.title
      const titleErr = validatePlainSingleLine(nextTitle, 'title', TITLE_MAX_CHARS)
      if (titleErr) return { accepted: false, reason: `op[${i}]: ${titleErr}` }

      const bodyErr = validatePlainSingleLine(
        op.body,
        'body',
        bodyMaxCharsFor(op.bucket, op.entry_key),
      )
      if (bodyErr) return { accepted: false, reason: `op[${i}]: ${bodyErr}` }

      // A5: merge 不得将正文改成与同桶另一 active 条目重复
      const dupMerge = findDuplicateBodyEntry(op.bucket, op.body, op.entry_key)
      if (dupMerge) {
        return {
          accepted: false,
          reason: `op[${i}]: duplicate normalized body in bucket "${op.bucket}" (matches "${dupMerge.entryKey}")`,
        }
      }

      const nextExtra = op.extra !== undefined ? { ...existing.extra, ...op.extra } : existing.extra
      const extraErr = validateExtraForBucket(op.bucket, nextExtra)
      if (extraErr) return { accepted: false, reason: `op[${i}]: ${extraErr}` }

      const refErr = validateSourceRef(op.source_ref, batch, options.allowedSourceRefKeys)
      if (refErr) return { accepted: false, reason: `op[${i}]: ${refErr}` }

      const extraRefs = op.extra_source_refs ?? []
      for (const extraRef of extraRefs) {
        const extraRefErr = validateSourceRef(extraRef, batch, options.allowedSourceRefKeys)
        if (extraRefErr) return { accepted: false, reason: `op[${i}]: ${extraRefErr}` }
      }

      if (batch.trigger_source !== 'maintenance') {
        const backfillErr = checkNotOlderThanExisting(existing, op.source_ref, 'merge')
        if (backfillErr) return { accepted: false, reason: `op[${i}]: ${backfillErr}` }
      }

      const existingRefKeys = new Set(existing.sourceRefs.map(serializeSourceRefKey))
      const nextRefs = [...existing.sourceRefs]
      let newlyAddedCount = 0
      for (const candidateRef of [op.source_ref, ...extraRefs]) {
        const key = serializeSourceRefKey(candidateRef)
        if (!existingRefKeys.has(key)) {
          existingRefKeys.add(key)
          nextRefs.push(candidateRef)
          newlyAddedCount++
        }
      }
      const nextProofCount = existing.proofCount + newlyAddedCount
      const candidateTs = op.source_ref.kind === 'task_turn' ? op.source_ref.ts : now
      const nextUpdatedAt =
        batch.trigger_source === 'maintenance' &&
        !Number.isNaN(Date.parse(candidateTs)) &&
        !Number.isNaN(Date.parse(existing.updatedAt)) &&
        Date.parse(candidateTs) < Date.parse(existing.updatedAt)
          ? existing.updatedAt
          : candidateTs

      const nextEntry: MemoryEntry = {
        ...existing,
        title: nextTitle.trim(),
        body: op.body.trim(),
        extra: nextExtra,
        proofCount: nextProofCount,
        sourceRefs: nextRefs,
        // 来源只向更保守方向升级：一旦有用户亲口确认的证据，就不再降级为 worker
        origin: existing.origin === 'user' || op.origin === 'user' ? 'user' : 'worker',
        updatedAt: nextUpdatedAt,
      }
      workingActive.set(slot, nextEntry)
      mutations.push({
        kind: 'merge',
        op,
        targetId: existing.id,
        nextEntry,
        addedNewRef: newlyAddedCount > 0,
      })
    } else if (op.op === 'supersede') {
      if (!existing) {
        return {
          accepted: false,
          reason: `op[${i}]: supersede target (${op.bucket}, ${op.entry_key}) is not active`,
        }
      }

      const titleErr = validatePlainSingleLine(op.title, 'title', TITLE_MAX_CHARS)
      if (titleErr) return { accepted: false, reason: `op[${i}]: ${titleErr}` }

      const bodyErr = validatePlainSingleLine(
        op.body,
        'body',
        bodyMaxCharsFor(op.bucket, op.entry_key),
      )
      if (bodyErr) return { accepted: false, reason: `op[${i}]: ${bodyErr}` }

      // A5: supersede 不得将正文改成与同桶另一 active 条目重复
      const dupSupersede = findDuplicateBodyEntry(op.bucket, op.body, op.entry_key)
      if (dupSupersede) {
        return {
          accepted: false,
          reason: `op[${i}]: duplicate normalized body in bucket "${op.bucket}" (matches "${dupSupersede.entryKey}")`,
        }
      }

      const extraErr = validateExtraForBucket(op.bucket, op.extra)
      if (extraErr) return { accepted: false, reason: `op[${i}]: ${extraErr}` }

      if (!isNonEmptyString(op.reason)) {
        return { accepted: false, reason: `op[${i}]: supersede requires non-empty reason` }
      }

      const refErr = validateSourceRef(op.source_ref, batch, options.allowedSourceRefKeys)
      if (refErr) return { accepted: false, reason: `op[${i}]: ${refErr}` }

      for (const extraRef of op.extra_source_refs ?? []) {
        const extraRefErr = validateSourceRef(extraRef, batch, options.allowedSourceRefKeys)
        if (extraRefErr) return { accepted: false, reason: `op[${i}]: ${extraRefErr}` }
      }

      const backfillErr = checkNotOlderThanExisting(existing, op.source_ref, 'supersede')
      if (backfillErr) return { accepted: false, reason: `op[${i}]: ${backfillErr}` }

      const sourceRefs = dedupeRefs(op.source_ref, op.extra_source_refs)
      const createdAt = op.source_ref.kind === 'task_turn' ? op.source_ref.ts : now
      const newEntry: MemoryEntry = {
        id: generateId(),
        bucket: op.bucket,
        entryKey: op.entry_key,
        title: op.title.trim(),
        body: op.body.trim(),
        extra: { ...op.extra },
        status: 'active',
        supersededByKey: null,
        invalidatedReason: null,
        // B11 契约：supersede 代表认知翻转，新版本 proofCount 从本批证据数起算（不继承旧误解次数）
        proofCount: sourceRefs.length,
        sourceRefs,
        origin: existing.origin === 'user' || op.origin === 'user' ? 'user' : 'worker',
        createdAt,
        updatedAt: createdAt,
      }
      workingActive.set(slot, newEntry)
      mutations.push({
        kind: 'supersede',
        op,
        oldEntryId: existing.id,
        newEntry,
      })
    } else if (op.op === 'invalidate') {
      if (!existing) {
        return {
          accepted: false,
          reason: `op[${i}]: invalidate target (${op.bucket}, ${op.entry_key}) is not active`,
        }
      }
      if (!isNonEmptyString(op.reason)) {
        return { accepted: false, reason: `op[${i}]: invalidate requires non-empty reason` }
      }
      if (op.source_ref) {
        const refErr = validateSourceRef(op.source_ref, batch, options.allowedSourceRefKeys)
        if (refErr) return { accepted: false, reason: `op[${i}]: ${refErr}` }
      }

      workingActive.delete(slot)
      mutations.push({
        kind: 'invalidate',
        op,
        targetId: existing.id,
        reason: op.reason.trim(),
        updatedAt: now,
      })
    }
  }

  return {
    accepted: true,
    mutations,
    nextActive: [...workingActive.values()],
  }
}
