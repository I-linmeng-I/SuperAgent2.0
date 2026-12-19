/**
 * 记忆写通道硬校验与变更计划（纯函数，v2 架构）。
 *
 * 所有写入方（LLM 归纳、flows/ 写 active-tasks、Web 面板人工编辑）统一经此闸门。
 * 任一条 op 校验失败即整批拒绝，原状态零变更。
 */

import {
  ACTIVE_TASK_BODY_MAX_CHARS,
  BODY_MAX_CHARS,
  FLOW_OWNED_ACTIVE_TASK_FIELDS,
  PROJECT_POSITION_ENTRY_KEY,
  TITLE_MAX_CHARS,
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

export function bodyMaxCharsFor(bucket: MemoryBucket): number {
  return bucket === 'active-tasks' ? ACTIVE_TASK_BODY_MAX_CHARS : BODY_MAX_CHARS
}

const FORBIDDEN_LINE_BREAK_RE = /[\r\n\v\f\x1c\x1d\x1e\x85\u2028\u2029]/
const FORBIDDEN_HEADING_RE = /(?:^|\s)#+\s/
const FORBIDDEN_CODE_FENCE_RE = /```/
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF\u2060]/g
const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export const TITLE_SIMILARITY_THRESHOLD = 0.5
export const BODY_SIMILARITY_THRESHOLD = 0.35

/** 键即身份的运行态桶不参与正文判重 */
const KEY_IDENTITY_BUCKETS = new Set<MemoryBucket>(['active-tasks', 'workflow'])

export interface ApplyOptions {
  /** 允许的追溯引用白名单（serializeSourceRefKey 集合） */
  allowedSourceRefKeys?: ReadonlySet<string>
  generateId?: () => string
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

function charLen(str: string): number {
  return [...str].length
}

export function normalizeMemoryText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(ZERO_WIDTH_RE, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
}

function charBigrams(text: string): Set<string> {
  const chars = [...text]
  if (chars.length < 2) return new Set(chars.length === 1 ? [chars[0]!] : [])
  const out = new Set<string>()
  for (let i = 0; i < chars.length - 1; i++) {
    out.add(`${chars[i]!}${chars[i + 1]!}`)
  }
  return out
}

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
  entryKey?: string,
): string | null {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) {
    return `bucket "${bucket}" requires an extra object`
  }
  if (hasPrototypePollutionKey(extra)) {
    return `bucket "${bucket}" extra contains forbidden prototype-pollution key`
  }

  switch (bucket) {
    case 'project-memory': {
      const kind = extra.kind
      if (kind === 'fact') {
        if (!isNonEmptyString(extra.wrong) || !isNonEmptyString(extra.right)) {
          return 'project-memory(fact) extra requires non-empty "wrong" and "right" strings'
        }
        return null
      }
      if (kind === 'habit') {
        if (entryKey === PROJECT_POSITION_ENTRY_KEY) {
          return 'project-position must have extra.kind = "fact"'
        }
        if (typeof extra.severity !== 'string' || !VALID_SEVERITY.has(extra.severity)) {
          return 'project-memory(habit) extra "severity" must be hard | soft'
        }
        return null
      }
      return 'project-memory extra "kind" must be fact | habit'
    }

    case 'user-preferences': {
      const kind = extra.kind
      if (kind === 'rule') {
        if (typeof extra.severity !== 'string' || !VALID_SEVERITY.has(extra.severity)) {
          return 'user-preferences(rule) extra "severity" must be hard | soft'
        }
        return null
      }
      if (kind === 'trait') {
        if (!isNonEmptyString(extra.domain)) {
          return 'user-preferences(trait) extra requires non-empty "domain"'
        }
        if (typeof extra.intervention !== 'string' || !VALID_INTERVENTION.has(extra.intervention)) {
          return 'user-preferences(trait) extra "intervention" must be must_ask | auto_decide | info'
        }
        return null
      }
      return 'user-preferences extra "kind" must be rule | trait'
    }

    case 'auditor-identity':
      if (typeof extra.kind !== 'string' || !VALID_AUDITOR_KIND.has(extra.kind)) {
        return 'auditor-identity extra "kind" must be redline | boundary | calibration'
      }
      return null

    case 'workflow':
      if (!isNonEmptyString(extra.role)) return 'workflow extra requires non-empty "role"'
      if (entryKey !== undefined && extra.role !== entryKey) {
        return `workflow extra.role "${extra.role}" must equal entry_key "${entryKey}"`
      }
      if (typeof extra.is_entry !== 'boolean') return 'workflow extra requires boolean "is_entry"'
      if (extra.expected_output !== undefined && typeof extra.expected_output !== 'string') {
        return 'workflow extra "expected_output" must be a string'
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
  bucket: MemoryBucket,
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
    if (!isNonEmptyString(ref.task_id)) return 'L1 source_ref.task_id must be non-empty'
    if (!Number.isInteger(ref.turn_seq) || ref.turn_seq < 1) {
      return 'L1 source_ref.turn_seq must be a positive integer'
    }
    if (!isNonEmptyString(ref.ts) || Number.isNaN(Date.parse(ref.ts))) {
      return 'L1 source_ref.ts must be a valid ISO-8601 timestamp'
    }
  } else if (bucket === 'auditor-identity') {
    // auditor-identity 允许由单次 L1 归纳直接写入（带 task_turn）或由人工/L1 迁移写入
    if (ref.kind === 'task_turn') {
      if (!isNonEmptyString(ref.project_id) || !isNonEmptyString(ref.task_id)) {
        return 'auditor-identity task_turn ref requires project_id and task_id'
      }
      if (!Number.isInteger(ref.turn_seq) || ref.turn_seq < 1) {
        return 'auditor-identity task_turn ref turn_seq must be positive integer'
      }
      if (!isNonEmptyString(ref.ts) || Number.isNaN(Date.parse(ref.ts))) {
        return 'auditor-identity task_turn ref ts must be valid ISO-8601'
      }
    } else if (ref.kind === 'l1_entry') {
      if (!isNonEmptyString(ref.project_id) || !isNonEmptyString(ref.entry_id)) {
        return 'auditor-identity l1_entry ref requires project_id and entry_id'
      }
    }
  } else {
    if (ref.kind !== 'l1_entry') {
      return 'user-preferences source_ref.kind must be "l1_entry"'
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

  if (caller === 'memory_agent') {
    return 'caller "memory_agent" is not allowed to mutate active-tasks entries'
  }
  if (op.op === 'add' || op.op === 'invalidate') {
    return `caller "${caller}" is not allowed to ${op.op} active-tasks entries`
  }
  if (!existing || !op.extra) return null

  for (const field of FLOW_OWNED_ACTIVE_TASK_FIELDS) {
    if (field in op.extra && !deepEqualValue(op.extra[field], existing.extra[field])) {
      return `caller "${caller}" cannot modify flow-owned active-tasks field "${field}"`
    }
  }
  return null
}

/**
 * 仅对「改写正文」的 `supersede` 检查旧事实倒灌；`merge`（repeats 仅追加证据）放行，
 * 避免并发/迟到任务的合法证据累加被拒绝。
 */
function checkNotOlderThanExistingForSupersede(target: MemoryEntry, ref: SourceRef): string | null {
  if (ref.kind !== 'task_turn') return null

  const refMs = Date.parse(ref.ts)
  const targetMs = Date.parse(target.updatedAt)
  if (!Number.isNaN(refMs) && !Number.isNaN(targetMs) && refMs < targetMs) {
    return `backfill rejected: source_ref.ts (${ref.ts}) is older than active entry updated_at (${target.updatedAt})`
  }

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

export function planMemoryBatch(
  currentActive: readonly MemoryEntry[],
  batch: MemoryOpBatch,
  options: ApplyOptions = {},
): PlanBatchResult {
  if (batch.scope === 'L1' && !isNonEmptyString(batch.project_id)) {
    return { accepted: false, reason: 'L1 batch requires non-empty project_id' }
  }
  if (batch.scope === 'L2' && batch.project_id !== undefined) {
    return { accepted: false, reason: 'L2 batch must not specify project_id (L2 is global)' }
  }

  const caller: MemoryCaller = batch.caller ?? 'memory_agent'
  const generateId = options.generateId ?? defaultGenerateMemoryId
  const now = options.now ?? new Date().toISOString()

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

  /** 同桶、同 kind、同 severity 时防分裂护栏 */
  const findSimilarTitleEntry = (
    bucket: MemoryBucket,
    title: string,
    body: string,
    extra: Record<string, unknown>,
    excludeEntryKey?: string,
  ): { entry: MemoryEntry; similarity: number } | undefined => {
    const severity = extra.severity
    if (typeof severity !== 'string') return undefined
    const kind = extra.kind

    let best: { entry: MemoryEntry; similarity: number } | undefined
    for (const activeEntry of workingActive.values()) {
      if (activeEntry.bucket !== bucket) continue
      if (activeEntry.entryKey === excludeEntryKey) continue
      if (slotsInvalidatedInBatch.has(`${activeEntry.bucket}::${activeEntry.entryKey}`)) continue
      if (activeEntry.extra.kind !== kind) continue
      if (activeEntry.extra.severity !== severity) continue

      const similarity = textSimilarity(activeEntry.title, title)
      if (similarity < TITLE_SIMILARITY_THRESHOLD) continue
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

    // 硬保护 project-position：memory_agent 绝不允许 invalidate 它（只有 /reinit、驳回初始化或 manual 可以）
    if (
      caller === 'memory_agent' &&
      op.op === 'invalidate' &&
      op.bucket === 'project-memory' &&
      op.entry_key === PROJECT_POSITION_ENTRY_KEY
    ) {
      return {
        accepted: false,
        reason: `op[${i}]: memory_agent cannot invalidate protected entry "${PROJECT_POSITION_ENTRY_KEY}"`,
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

      const bodyErr = validatePlainSingleLine(op.body, 'body', bodyMaxCharsFor(op.bucket))
      if (bodyErr) return { accepted: false, reason: `op[${i}]: ${bodyErr}` }

      const extraErr = validateExtraForBucket(op.bucket, op.extra, op.entry_key)
      if (extraErr) return { accepted: false, reason: `op[${i}]: ${extraErr}` }

      const refErr = validateSourceRef(op.source_ref, op.bucket, batch, options.allowedSourceRefKeys)
      if (refErr) return { accepted: false, reason: `op[${i}]: ${refErr}` }

      for (const extraRef of op.extra_source_refs ?? []) {
        const extraRefErr = validateSourceRef(extraRef, op.bucket, batch, options.allowedSourceRefKeys)
        if (extraRefErr) return { accepted: false, reason: `op[${i}]: ${extraRefErr}` }
      }

      const dupAdd = findDuplicateBodyEntry(op.bucket, op.body)
      if (dupAdd) {
        return {
          accepted: false,
          reason: `op[${i}]: duplicate normalized body in bucket "${op.bucket}" (matches "${dupAdd.entryKey}")`,
        }
      }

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
        extra: op.extra,
        status: 'active',
        supersededByKey: null,
        invalidatedReason: null,
        proofCount: sourceRefs.length,
        sourceRefs,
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

      const bodyErr = validatePlainSingleLine(op.body, 'body', bodyMaxCharsFor(op.bucket))
      if (bodyErr) return { accepted: false, reason: `op[${i}]: ${bodyErr}` }

      const dupMerge = findDuplicateBodyEntry(op.bucket, op.body, op.entry_key)
      if (dupMerge) {
        return {
          accepted: false,
          reason: `op[${i}]: duplicate normalized body in bucket "${op.bucket}" (matches "${dupMerge.entryKey}")`,
        }
      }

      const nextExtra = op.extra !== undefined ? { ...existing.extra, ...op.extra } : existing.extra
      const extraErr = validateExtraForBucket(op.bucket, nextExtra, op.entry_key)
      if (extraErr) return { accepted: false, reason: `op[${i}]: ${extraErr}` }

      const refErr = validateSourceRef(op.source_ref, op.bucket, batch, options.allowedSourceRefKeys)
      if (refErr) return { accepted: false, reason: `op[${i}]: ${refErr}` }

      const extraRefs = op.extra_source_refs ?? []
      for (const extraRef of extraRefs) {
        const extraRefErr = validateSourceRef(extraRef, op.bucket, batch, options.allowedSourceRefKeys)
        if (extraRefErr) return { accepted: false, reason: `op[${i}]: ${extraRefErr}` }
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
      // merge 不允许把 updatedAt 往回拨
      const nextUpdatedAt =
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

      const bodyErr = validatePlainSingleLine(op.body, 'body', bodyMaxCharsFor(op.bucket))
      if (bodyErr) return { accepted: false, reason: `op[${i}]: ${bodyErr}` }

      const dupSupersede = findDuplicateBodyEntry(op.bucket, op.body, op.entry_key)
      if (dupSupersede) {
        return {
          accepted: false,
          reason: `op[${i}]: duplicate normalized body in bucket "${op.bucket}" (matches "${dupSupersede.entryKey}")`,
        }
      }

      const extraErr = validateExtraForBucket(op.bucket, op.extra, op.entry_key)
      if (extraErr) return { accepted: false, reason: `op[${i}]: ${extraErr}` }

      if (!isNonEmptyString(op.reason)) {
        return { accepted: false, reason: `op[${i}]: supersede requires non-empty reason` }
      }

      const refErr = validateSourceRef(op.source_ref, op.bucket, batch, options.allowedSourceRefKeys)
      if (refErr) return { accepted: false, reason: `op[${i}]: ${refErr}` }

      for (const extraRef of op.extra_source_refs ?? []) {
        const extraRefErr = validateSourceRef(extraRef, op.bucket, batch, options.allowedSourceRefKeys)
        if (extraRefErr) return { accepted: false, reason: `op[${i}]: ${extraRefErr}` }
      }

      const backfillErr = checkNotOlderThanExistingForSupersede(existing, op.source_ref)
      if (backfillErr) return { accepted: false, reason: `op[${i}]: ${backfillErr}` }

      const sourceRefs = dedupeRefs(op.source_ref, op.extra_source_refs)
      const createdAt = op.source_ref.kind === 'task_turn' ? op.source_ref.ts : now
      const newEntry: MemoryEntry = {
        id: generateId(),
        bucket: op.bucket,
        entryKey: op.entry_key,
        title: op.title.trim(),
        body: op.body.trim(),
        extra: op.extra,
        status: 'active',
        supersededByKey: null,
        invalidatedReason: null,
        proofCount: sourceRefs.length,
        sourceRefs,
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
        const refErr = validateSourceRef(
          op.source_ref,
          op.bucket,
          batch,
          options.allowedSourceRefKeys,
        )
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
