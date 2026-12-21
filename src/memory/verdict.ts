/**
 * LLM 判决清洗与确定性翻译（纯函数，v2 架构）。
 *
 * 覆盖两套输出解析：
 * 1. `parseFactVerdict` + `translateVerdictsToOps`（模式 1/2/3：`consolidate_l1` / `consolidate_workflow` / `rollup_l2`）
 * 2. `parseCompactBucket` + `translateCompactToOps`（模式 4：`compact_bucket` 整桶整理）
 *
 * 边界：纯函数，不碰磁盘、不调 LLM。
 */

import {
  PROJECT_POSITION_ENTRY_KEY,
  serializeSourceRefKey,
  type CandidateFact,
  type CompactBucketPayload,
  type CompactMergeGroup,
  type CompactObsoleteItem,
  type CompactOffScopeItem,
  type DrillVerifyDecision,
  type FactVerdictItem,
  type FactVerdictPayload,
  type MemoryBucket,
  type MemoryEntry,
  type MemoryOp,
  type SourceRef,
  type VerdictAction,
  type VerdictOpItem,
} from './types.js'

export interface DroppedVerdict {
  factId: string
  reason: string
}

export interface TranslateVerdictsResult {
  opsByBucket: Map<MemoryBucket, MemoryOp[]>
  ops: MemoryOp[]
  dropped: DroppedVerdict[]
  softWarnings: Array<{ factId: string; reason: string }>
}

export interface TranslateCompactResult {
  ops: MemoryOp[]
  dropped: Array<{ key: string; reason: string }>
  /**
   * 合并重定向：被合并掉的条目 id → 保留条目 id。
   * 供 L1 瘦身后改写 L2 `l1_entry` 指针，避免合并把内容留在库里、指针却指向已删行。
   */
  redirects: Array<{ fromId: string; toId: string }>
}

const VALID_ACTIONS = new Set<VerdictAction>(['add', 'repeats', 'changes', 'ends'])
const VALID_BUCKETS = new Set<MemoryBucket>([
  'active-tasks',
  'workflow',
  'project-memory',
  'user-preferences',
  'auditor-identity',
])

export function stripThinkingAndFences(raw: string): string {
  let cleaned = raw
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
    .replace(/<thinking\b[^>]*>[\s\S]*?<\/thinking>/gi, '')
    .replace(/<think\b[^>]*>[\s\S]*$/gi, '')
    .replace(/<thinking\b[^>]*>[\s\S]*$/gi, '')
    .trim()

  const fenceMatch = cleaned.match(/^```(?:json|JSON)?\s*([\s\S]*?)\s*```$/)
  if (fenceMatch && fenceMatch[1] !== undefined) {
    cleaned = fenceMatch[1].trim()
  }

  return cleaned
}

function extractFirstJsonObject(text: string): string | null {
  const start = text.indexOf('{')
  if (start === -1) return null

  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0) {
        return text.slice(start, i + 1)
      }
    }
  }
  return null
}

export function parseFactVerdict(
  raw: string,
): { ok: true; payload: FactVerdictPayload } | { ok: false; reason: string } {
  const cleaned = stripThinkingAndFences(raw)
  const jsonStr = extractFirstJsonObject(cleaned)
  if (!jsonStr) {
    return { ok: false, reason: 'no JSON object found in verdict response' }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonStr)
  } catch (err) {
    return {
      ok: false,
      reason: `invalid JSON in verdict response: ${err instanceof Error ? err.message : String(err)}`,
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'verdict root must be a JSON object' }
  }

  const factsRaw = (parsed as Record<string, unknown>).facts
  if (!Array.isArray(factsRaw)) {
    return { ok: false, reason: 'verdict missing "facts" array' }
  }

  const facts: FactVerdictItem[] = []
  for (const item of factsRaw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const obj = item as Record<string, unknown>
    const factId = typeof obj.fact_id === 'string' ? obj.fact_id.trim() : ''
    const about = typeof obj.about === 'string' ? obj.about.trim() : ''
    const kindRaw = typeof obj.kind === 'string' ? obj.kind.trim().toLowerCase() : ''
    // Fail-Closed：只有显式 'lasting' 放行；'skip' / 'momentary' / 缺失 / 非法一律拦截
    const kind: FactVerdictItem['kind'] =
      kindRaw === 'lasting' ? 'lasting' : kindRaw === 'skip' ? 'skip' : 'momentary'

    const ops: VerdictOpItem[] = []
    if (Array.isArray(obj.ops)) {
      for (const rawOp of obj.ops) {
        if (!rawOp || typeof rawOp !== 'object' || Array.isArray(rawOp)) continue
        const opObj = rawOp as Record<string, unknown>
        const bucketRaw = typeof opObj.bucket === 'string' ? opObj.bucket.trim() : ''
        const actionRaw =
          typeof opObj.action === 'string' ? opObj.action.trim().toLowerCase() : ''
        const entryKey = typeof opObj.entry_key === 'string' ? opObj.entry_key.trim() : ''
        if (!VALID_BUCKETS.has(bucketRaw as MemoryBucket)) continue
        if (!VALID_ACTIONS.has(actionRaw as VerdictAction)) continue
        if (!entryKey) continue

        ops.push({
          bucket: bucketRaw as MemoryBucket,
          action: actionRaw as VerdictAction,
          entry_key: entryKey,
          ...(typeof opObj.about === 'string' && opObj.about.trim()
            ? { about: opObj.about.trim() }
            : {}),
          ...(typeof opObj.existing_about === 'string' && opObj.existing_about.trim()
            ? { existing_about: opObj.existing_about.trim() }
            : {}),
          ...(typeof opObj.title === 'string' && opObj.title.trim()
            ? { title: opObj.title.trim() }
            : {}),
          ...(typeof opObj.body === 'string' && opObj.body.trim()
            ? { body: opObj.body.trim() }
            : {}),
          ...(opObj.extra && typeof opObj.extra === 'object' && !Array.isArray(opObj.extra)
            ? { extra: opObj.extra as Record<string, unknown> }
            : {}),
          ...(typeof opObj.reason === 'string' && opObj.reason.trim()
            ? { reason: opObj.reason.trim() }
            : {}),
        })
      }
    }

    facts.push({ fact_id: factId, about, kind, ops })
  }

  const needContextRaw = (parsed as Record<string, unknown>).need_context
  const needContext: string[] = []
  if (Array.isArray(needContextRaw)) {
    const seen = new Set<string>()
    for (const item of needContextRaw) {
      if (typeof item !== 'string') continue
      const id = item.trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      needContext.push(id)
    }
  }

  return {
    ok: true,
    payload: {
      facts,
      ...(needContext.length > 0 ? { need_context: needContext } : {}),
    },
  }
}

export function parseCompactBucket(
  raw: string,
): { ok: true; payload: CompactBucketPayload } | { ok: false; reason: string } {
  const cleaned = stripThinkingAndFences(raw)
  const jsonStr = extractFirstJsonObject(cleaned)
  if (!jsonStr) {
    return { ok: false, reason: 'no JSON object found in compact response' }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonStr)
  } catch (err) {
    return {
      ok: false,
      reason: `invalid JSON in compact response: ${err instanceof Error ? err.message : String(err)}`,
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'compact root must be a JSON object' }
  }

  const root = parsed as Record<string, unknown>
  const merges: CompactMergeGroup[] = []
  if (Array.isArray(root.merges)) {
    for (const item of root.merges) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const m = item as Record<string, unknown>
      const keepKey = typeof m.keep_key === 'string' ? m.keep_key.trim() : ''
      const dropKeys = Array.isArray(m.drop_keys)
        ? m.drop_keys
            .filter((k): k is string => typeof k === 'string')
            .map((k) => k.trim())
            .filter(Boolean)
        : []
      const title = typeof m.title === 'string' ? m.title.trim() : ''
      const body = typeof m.body === 'string' ? m.body.trim() : ''
      const extra =
        m.extra && typeof m.extra === 'object' && !Array.isArray(m.extra)
          ? (m.extra as Record<string, unknown>)
          : {}
      const reason = typeof m.reason === 'string' ? m.reason.trim() : ''
      if (!keepKey || dropKeys.length === 0 || !body) continue
      merges.push({ keep_key: keepKey, drop_keys: dropKeys, title, body, extra, reason })
    }
  }

  const obsolete: CompactObsoleteItem[] = []
  if (Array.isArray(root.obsolete)) {
    for (const item of root.obsolete) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const o = item as Record<string, unknown>
      const dropKey = typeof o.drop_key === 'string' ? o.drop_key.trim() : ''
      const newerKey = typeof o.newer_key === 'string' ? o.newer_key.trim() : ''
      const reason = typeof o.reason === 'string' ? o.reason.trim() : ''
      if (!dropKey || !newerKey) continue
      obsolete.push({ drop_key: dropKey, newer_key: newerKey, reason })
    }
  }

  const offScope: CompactOffScopeItem[] = []
  if (Array.isArray(root.off_scope)) {
    for (const item of root.off_scope) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const x = item as Record<string, unknown>
      const dropKey = typeof x.drop_key === 'string' ? x.drop_key.trim() : ''
      const reason = typeof x.reason === 'string' ? x.reason.trim() : ''
      if (!dropKey) continue
      offScope.push({ drop_key: dropKey, reason })
    }
  }

  const needContext: string[] = []
  if (Array.isArray(root.need_context)) {
    const seen = new Set<string>()
    for (const item of root.need_context) {
      if (typeof item !== 'string') continue
      const key = item.trim()
      if (!key || seen.has(key)) continue
      seen.add(key)
      needContext.push(key)
    }
  }

  return {
    ok: true,
    payload: {
      merges,
      obsolete,
      off_scope: offScope,
      ...(needContext.length > 0 ? { need_context: needContext } : {}),
    },
  }
}

/**
 * 解析按条独立下钻核验响应（Fail-Closed：解析失败默认 keep，最后一轮把 need_more 降级为 keep）。
 */
export function parseDrillVerifyDecision(
  raw: string,
  options?: { allowNeedMore?: boolean },
): DrillVerifyDecision {
  const fallback = (reason: string): DrillVerifyDecision => ({ verdict: 'keep', reason })
  const cleaned = stripThinkingAndFences(raw)
  const jsonStr = extractFirstJsonObject(cleaned)
  if (!jsonStr) return fallback('unparseable verify response; defaulting to keep')

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonStr)
  } catch {
    return fallback('invalid JSON in verify response; defaulting to keep')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return fallback('non-object verify response; defaulting to keep')
  }
  const obj = parsed as Record<string, unknown>
  const v = typeof obj.verdict === 'string' ? obj.verdict.trim().toLowerCase() : ''
  const reason = typeof obj.reason === 'string' ? obj.reason.trim() : ''
  if (v === 'drop') {
    return { verdict: 'drop', reason: reason || 'verified off-scope or distorted against context' }
  }
  if (v === 'need_more') {
    return options?.allowNeedMore !== false
      ? { verdict: 'need_more', reason: reason || 'need wider context window' }
      : { verdict: 'keep', reason: reason || 'final drill round still uncertain; defaulting to keep' }
  }
  return { verdict: 'keep', reason: reason || 'verified faithful to context' }
}

const IDENTIFIER_RE = /^[a-z0-9][a-z0-9._-]{1,}$/i

/** 近似标识符误配检查（跳过 workflow 桶，避免误杀角色替换/删除） */
function isConfusableIdentifierMismatch(
  bucket: MemoryBucket,
  about: string,
  existingAbout: string,
): boolean {
  if (bucket === 'workflow') return false
  const a = about.trim().toLowerCase()
  const b = existingAbout.trim().toLowerCase()
  if (!a || !b || a === b) return false
  return IDENTIFIER_RE.test(a) && IDENTIFIER_RE.test(b)
}

function matchesExistingEntry(existingAbout: string, entry: MemoryEntry): boolean {
  const needle = existingAbout.trim().toLowerCase()
  if (!needle) return true
  const haystack = `${entry.entryKey} ${entry.title} ${entry.body}`.toLowerCase()
  if (haystack.includes(needle)) return true
  const tokens = needle.split(/\s+/).filter((t) => t.length >= 2)
  return tokens.some((t) => haystack.includes(t))
}

function collectRefsFromOp(op: MemoryOp | undefined): SourceRef[] {
  if (!op) return []
  if (op.op === 'invalidate') return op.source_ref ? [op.source_ref] : []
  return [op.source_ref, ...(op.extra_source_refs ?? [])]
}

function mergeRefsIntoOp(nextOp: MemoryOp, earlierRefs: readonly SourceRef[]): MemoryOp {
  if (nextOp.op === 'invalidate' || earlierRefs.length === 0) return nextOp
  const seen = new Set<string>([serializeSourceRefKey(nextOp.source_ref)])
  const mergedExtras: SourceRef[] = []
  for (const r of [...earlierRefs, ...(nextOp.extra_source_refs ?? [])]) {
    const k = serializeSourceRefKey(r)
    if (!seen.has(k)) {
      seen.add(k)
      mergedExtras.push(r)
    }
  }
  return mergedExtras.length > 0 ? { ...nextOp, extra_source_refs: mergedExtras } : nextOp
}

/**
 * 将 v2 Per-Fact Verdict 确定性翻译为按桶分组的 MemoryOp[]。
 *
 * - 强制 `allowedBuckets` 白名单，防模型跨模式写错桶；
 * - 仅允许 `role === 'user'` 的候选事实产出 op（`context` 工人轮次强丢弃）；
 * - 同批同 `(bucket, entry_key)` 折叠为**后胜前**并累加所有 `source_ref`；
 * - `changes` 缺 `extra` 时自动继承目标条目 `extra`，且禁止跨 `extra.kind` 改写；
 * - 硬保护 `project-position` 不被 `ends`。
 */
export function translateVerdictsToOps(input: {
  allowedBuckets: ReadonlySet<MemoryBucket>
  activeEntries: readonly MemoryEntry[]
  candidates: readonly CandidateFact[]
  payload: FactVerdictPayload
}): TranslateVerdictsResult {
  const activeBySlot = new Map<string, MemoryEntry>()
  for (const entry of input.activeEntries) {
    if (entry.status === 'active') {
      activeBySlot.set(`${entry.bucket}::${entry.entryKey}`, entry)
    }
  }

  const candidateById = new Map<string, CandidateFact>()
  const candidateOrder = new Map<string, number>()
  input.candidates.forEach((c, idx) => {
    candidateById.set(c.factId, c)
    candidateOrder.set(c.factId, idx)
  })

  const orderedFacts = [...input.payload.facts].sort((a, b) => {
    const ia = candidateOrder.get(a.fact_id) ?? Number.MAX_SAFE_INTEGER
    const ib = candidateOrder.get(b.fact_id) ?? Number.MAX_SAFE_INTEGER
    return ia - ib
  })

  const dropped: DroppedVerdict[] = []
  const softWarnings: Array<{ factId: string; reason: string }> = []
  const plannedBySlot = new Map<string, MemoryOp>()

  const setPlannedOp = (slot: string, nextOp: MemoryOp): void => {
    const prev = plannedBySlot.get(slot)
    const earlierRefs = collectRefsFromOp(prev)
    plannedBySlot.set(slot, mergeRefsIntoOp(nextOp, earlierRefs))
  }

  for (const fact of orderedFacts) {
    if (!fact.fact_id) {
      dropped.push({ factId: '(missing)', reason: 'missing fact_id' })
      continue
    }

    const candidate = candidateById.get(fact.fact_id)
    if (!candidate) {
      dropped.push({ factId: fact.fact_id, reason: 'fact_id not in candidate batch' })
      continue
    }

    if (fact.kind !== 'lasting') {
      if (fact.ops.length > 0) {
        dropped.push({
          factId: fact.fact_id,
          reason: `non-lasting kind "${fact.kind}" filtered (ignored ${fact.ops.length} ops)`,
        })
      }
      continue
    }

    for (const op of fact.ops) {
      if (!input.allowedBuckets.has(op.bucket)) {
        dropped.push({
          factId: fact.fact_id,
          reason: `bucket "${op.bucket}" is not allowed in current mode`,
        })
        continue
      }

      // 工人轮次仅作上下文参照：只允许在初始化/工作流场景产出 `workflow` 或 `project-position`；
      // 其他所有条目（普通 fact、habit、user-preferences、auditor-identity）只能由用户亲口轮次产出，
      // 防止把工人汇报的功能实现总结直接抄成长期记忆。
      if (candidate.role !== 'user') {
        const isAllowedWorkerOp =
          op.bucket === 'workflow' ||
          (op.bucket === 'project-memory' && op.entry_key === PROJECT_POSITION_ENTRY_KEY)
        if (!isAllowedWorkerOp) {
          dropped.push({
            factId: fact.fact_id,
            reason: `context (worker) turn cannot emit op (${op.bucket}/${op.entry_key})`,
          })
          continue
        }
      }

      const slot = `${op.bucket}::${op.entry_key}`
      const target = activeBySlot.get(slot)
      const subjectAbout = op.about ?? fact.about

      if (op.action === 'add') {
        if (target) {
          dropped.push({
            factId: fact.fact_id,
            reason: `add collides with active (${op.bucket}, ${op.entry_key})`,
          })
          continue
        }
        if (!op.title || !op.body) {
          dropped.push({
            factId: fact.fact_id,
            reason: `add (${op.bucket}, ${op.entry_key}) missing title or body`,
          })
          continue
        }
        setPlannedOp(slot, {
          op: 'add',
          bucket: op.bucket,
          entry_key: op.entry_key,
          title: op.title,
          body: op.body,
          extra: op.extra ?? {},
          source_ref: candidate.sourceRef,
        })
        continue
      }

      if (!target) {
        dropped.push({
          factId: fact.fact_id,
          reason: `${op.action} target (${op.bucket}, ${op.entry_key}) is not active`,
        })
        continue
      }

      if (
        op.existing_about &&
        isConfusableIdentifierMismatch(op.bucket, subjectAbout, op.existing_about)
      ) {
        dropped.push({
          factId: fact.fact_id,
          reason: `confusable subject mismatch: "${subjectAbout}" vs "${op.existing_about}"`,
        })
        continue
      }

      if (op.existing_about && !matchesExistingEntry(op.existing_about, target)) {
        if (op.action === 'changes' || op.action === 'ends') {
          dropped.push({
            factId: fact.fact_id,
            reason: `existing_about "${op.existing_about}" does not match target "${op.entry_key}"`,
          })
          continue
        }
        softWarnings.push({
          factId: fact.fact_id,
          reason: `existing_about copied loosely for "${op.entry_key}"; evidence-only merge kept`,
        })
      }

      if (op.action === 'repeats') {
        setPlannedOp(slot, {
          op: 'merge',
          bucket: op.bucket,
          entry_key: op.entry_key,
          title: target.title,
          body: target.body,
          extra: target.extra,
          source_ref: candidate.sourceRef,
        })
      } else if (op.action === 'changes') {
        if (!op.body) {
          dropped.push({
            factId: fact.fact_id,
            reason: `changes on (${op.bucket}, ${op.entry_key}) missing body`,
          })
          continue
        }
        const mergedExtra =
          op.extra && Object.keys(op.extra).length > 0
            ? { ...target.extra, ...op.extra }
            : { ...target.extra }
        // 禁止 changes 偷换 extra.kind（如把 fact 改成 habit）
        if (
          typeof target.extra.kind === 'string' &&
          mergedExtra.kind !== target.extra.kind
        ) {
          dropped.push({
            factId: fact.fact_id,
            reason: `changes cannot alter extra.kind on (${op.bucket}, ${op.entry_key})`,
          })
          continue
        }
        setPlannedOp(slot, {
          op: 'supersede',
          bucket: op.bucket,
          entry_key: op.entry_key,
          title: op.title || target.title,
          body: op.body,
          extra: mergedExtra,
          reason: op.reason || `superseded by ${fact.fact_id}`,
          source_ref: candidate.sourceRef,
        })
      } else if (op.action === 'ends') {
        if (op.bucket === 'project-memory' && op.entry_key === PROJECT_POSITION_ENTRY_KEY) {
          dropped.push({
            factId: fact.fact_id,
            reason: `protected entry "${PROJECT_POSITION_ENTRY_KEY}" cannot be ended by memory_agent`,
          })
          continue
        }
        setPlannedOp(slot, {
          op: 'invalidate',
          bucket: op.bucket,
          entry_key: op.entry_key,
          reason: op.reason || op.body || `ended by ${fact.fact_id}`,
          source_ref: candidate.sourceRef,
        })
      }
    }
  }

  const ops = [...plannedBySlot.values()]
  const opsByBucket = new Map<MemoryBucket, MemoryOp[]>()
  for (const op of ops) {
    const list = opsByBucket.get(op.bucket) ?? []
    list.push(op)
    opsByBucket.set(op.bucket, list)
  }

  return { opsByBucket, ops, dropped, softWarnings }
}

/**
 * 将 `compact_bucket` 整桶整理输出确定性翻译为 MemoryOp[]。
 *
 * 硬校验：
 * 1. 所有 key 必须为本桶真实 active 条目；
 * 2. 禁止动 `project-position`；
 * 3. `merges` 与 `obsolete` 之间零 key 重叠、`keep_key ∉ drop_keys`、`drop_key !== newer_key`；
 * 4. 合并组内所有条目必须同 `extra.kind`；任一源条目为 `hard` 时结果强制 `hard`；
 * 5. `obsolete` 的 `drop_key.updatedAt` 不得晚于 `newer_key.updatedAt`；
 * 6. 自动把所有 `drop_keys` 的 `sourceRefs` 并入 `keep_key`。
 */
export function translateCompactToOps(input: {
  bucket: Exclude<MemoryBucket, 'active-tasks' | 'workflow'>
  activeEntries: readonly MemoryEntry[]
  payload: CompactBucketPayload
}): TranslateCompactResult {
  const activeByKey = new Map<string, MemoryEntry>()
  for (const entry of input.activeEntries) {
    if (entry.bucket === input.bucket && entry.status === 'active') {
      activeByKey.set(entry.entryKey, entry)
    }
  }

  const usedKeys = new Set<string>()
  const ops: MemoryOp[] = []
  const dropped: Array<{ key: string; reason: string }> = []
  const redirects: Array<{ fromId: string; toId: string }> = []

  const isProtected = (key: string): boolean =>
    input.bucket === 'project-memory' && key === PROJECT_POSITION_ENTRY_KEY

  for (const group of input.payload.merges) {
    const keepEntry = activeByKey.get(group.keep_key)
    if (!keepEntry) {
      dropped.push({ key: group.keep_key, reason: 'keep_key not active' })
      continue
    }
    if (isProtected(group.keep_key)) {
      dropped.push({ key: group.keep_key, reason: 'project-position cannot be modified by compact' })
      continue
    }
    if (usedKeys.has(group.keep_key)) {
      dropped.push({ key: group.keep_key, reason: 'keep_key overlaps with earlier compact action' })
      continue
    }

    const dropEntries: MemoryEntry[] = []
    let groupError: string | null = null
    const seenDrop = new Set<string>()
    for (const dk of group.drop_keys) {
      if (dk === group.keep_key) {
        groupError = `drop_keys contains keep_key "${dk}"`
        break
      }
      if (seenDrop.has(dk)) continue
      seenDrop.add(dk)
      if (isProtected(dk)) {
        groupError = `cannot drop protected entry "${dk}"`
        break
      }
      if (usedKeys.has(dk)) {
        groupError = `drop_key "${dk}" overlaps with earlier compact action`
        break
      }
      const de = activeByKey.get(dk)
      if (!de) {
        groupError = `drop_key "${dk}" not active`
        break
      }
      if (de.extra.kind !== keepEntry.extra.kind) {
        groupError = `cross-kind merge forbidden (${String(keepEntry.extra.kind)} vs ${String(de.extra.kind)})`
        break
      }
      dropEntries.push(de)
    }

    if (groupError || dropEntries.length === 0) {
      dropped.push({ key: group.keep_key, reason: groupError ?? 'no valid drop_keys' })
      continue
    }

    // 收集所有 dropEntries 的 sourceRefs；若都无 ref，回退到 keepEntry 自己的首个 ref
    const allRefs: SourceRef[] = []
    for (const de of dropEntries) allRefs.push(...de.sourceRefs)
    const primaryRef = allRefs[0] ?? keepEntry.sourceRefs[0]
    if (!primaryRef) {
      dropped.push({ key: group.keep_key, reason: 'no source_ref available for merge' })
      continue
    }

    // 合并 extra：保留 keepEntry.extra.kind；若任一源条目为 hard，强制保 hard
    const nextExtra: Record<string, unknown> = {
      ...keepEntry.extra,
      ...group.extra,
      ...(keepEntry.extra.kind !== undefined ? { kind: keepEntry.extra.kind } : {}),
    }
    const anyHard =
      keepEntry.extra.severity === 'hard' ||
      dropEntries.some((de) => de.extra.severity === 'hard')
    if (anyHard && ('severity' in nextExtra || keepEntry.extra.severity !== undefined)) {
      nextExtra.severity = 'hard'
    }

    usedKeys.add(group.keep_key)
    for (const de of dropEntries) usedKeys.add(de.entryKey)

    ops.push({
      op: 'merge',
      bucket: input.bucket,
      entry_key: group.keep_key,
      title: group.title || keepEntry.title,
      body: group.body,
      extra: nextExtra,
      source_ref: primaryRef,
      extra_source_refs: allRefs.slice(1),
    })

    for (const de of dropEntries) {
      redirects.push({ fromId: de.id, toId: keepEntry.id })
      ops.push({
        op: 'invalidate',
        bucket: input.bucket,
        entry_key: de.entryKey,
        reason: group.reason || `compacted into ${group.keep_key}`,
      })
    }
  }

  for (const item of input.payload.obsolete) {
    if (item.drop_key === item.newer_key) {
      dropped.push({ key: item.drop_key, reason: 'drop_key equals newer_key' })
      continue
    }
    if (isProtected(item.drop_key)) {
      dropped.push({ key: item.drop_key, reason: 'project-position cannot be dropped by compact' })
      continue
    }
    if (usedKeys.has(item.drop_key) || usedKeys.has(item.newer_key)) {
      dropped.push({
        key: item.drop_key,
        reason: 'obsolete overlaps with earlier compact action',
      })
      continue
    }
    const oldEntry = activeByKey.get(item.drop_key)
    const newerEntry = activeByKey.get(item.newer_key)
    if (!oldEntry || !newerEntry) {
      dropped.push({
        key: item.drop_key,
        reason: !oldEntry ? 'drop_key not active' : `newer_key "${item.newer_key}" not active`,
      })
      continue
    }
    const oldMs = Date.parse(oldEntry.updatedAt)
    const newMs = Date.parse(newerEntry.updatedAt)
    if (!Number.isNaN(oldMs) && !Number.isNaN(newMs) && oldMs > newMs) {
      dropped.push({
        key: item.drop_key,
        reason: `drop_key (${oldEntry.updatedAt}) is newer than newer_key (${newerEntry.updatedAt})`,
      })
      continue
    }

    usedKeys.add(item.drop_key)
    usedKeys.add(item.newer_key)
    ops.push({
      op: 'invalidate',
      bucket: input.bucket,
      entry_key: item.drop_key,
      reason: item.reason || `obsoleted by newer entry ${item.newer_key}`,
    })
  }

  for (const item of input.payload.off_scope ?? []) {
    if (isProtected(item.drop_key)) {
      dropped.push({ key: item.drop_key, reason: 'project-position cannot be dropped by compact' })
      continue
    }
    if (usedKeys.has(item.drop_key)) {
      dropped.push({ key: item.drop_key, reason: 'off_scope overlaps with earlier compact action' })
      continue
    }
    const target = activeByKey.get(item.drop_key)
    if (!target) {
      dropped.push({ key: item.drop_key, reason: 'drop_key not active' })
      continue
    }
    usedKeys.add(item.drop_key)
    ops.push({
      op: 'invalidate',
      bucket: input.bucket,
      entry_key: item.drop_key,
      reason: item.reason ? `off_scope: ${item.reason}` : 'off_scope: entry does not belong in this bucket',
    })
  }

  return { ops, dropped, redirects }
}
