/**
 * LLM 判决清洗与确定性翻译（纯函数，docs/memory.md §6.6）。
 *
 * 借鉴：
 * - DeepTutor: clean_thinking_tags() 剥离推理模型 <think> 块与代码围栏
 * - Hindsight: FactConsolidation -> to_actions（momentary 强丢弃、近似名防护、
 *              same_as_fact 折叠、单条坏记录隔离、1-by-1 仲裁 fail-closed 默认 keep）
 *
 * 边界：纯函数，不碰磁盘、不调 LLM。
 */

import {
  serializeSourceRefKey,
  type CandidateFact,
  type DedupDecision,
  type ExistingJudgement,
  type FactVerdictItem,
  type FactVerdictPayload,
  type MemoryBucket,
  type MemoryEntry,
  type MemoryOp,
  type MemoryOrigin,
  type SourceRef,
  type VerdictEffect,
} from './types.js'

export interface DroppedVerdict {
  factId: string
  reason: string
}

export interface TranslateVerdictsResult {
  ops: MemoryOp[]
  dropped: DroppedVerdict[]
  foldedFacts: Array<{ factId: string; intoFactId: string; entryKey: string }>
  /** D2: 抄写核对不严格但已按「只追加证据」处理的事实（不丢数据，仅供参考） */
  softWarnings: Array<{ factId: string; reason: string }>
}

const VALID_EFFECTS = new Set<VerdictEffect>(['unrelated', 'repeats', 'changes', 'ends'])

/**
 * 剥离推理模型的 <think> / <thinking> 块（含未闭合标签）与外层 Markdown 代码围栏。
 */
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
    // B2 Fail-Closed: 只有显式为 'lasting' 才放行；缺失/拼错/中文/momentary 一律归为 momentary 丢弃
    const kind = kindRaw === 'lasting' ? 'lasting' : 'momentary'

    const existingList: ExistingJudgement[] = []
    if (Array.isArray(obj.existing)) {
      for (const ex of obj.existing) {
        if (!ex || typeof ex !== 'object' || Array.isArray(ex)) continue
        const exObj = ex as Record<string, unknown>
        const entryKey = typeof exObj.entry_key === 'string' ? exObj.entry_key.trim() : ''
        const existingAbout =
          typeof exObj.existing_about === 'string' ? exObj.existing_about.trim() : ''
        const effectRaw = typeof exObj.effect === 'string' ? exObj.effect.trim().toLowerCase() : ''
        if (!entryKey || !VALID_EFFECTS.has(effectRaw as VerdictEffect)) continue
        existingList.push({
          entry_key: entryKey,
          existing_about: existingAbout,
          effect: effectRaw as VerdictEffect,
          merged_title: typeof exObj.merged_title === 'string' ? exObj.merged_title.trim() : '',
          merged_body: typeof exObj.merged_body === 'string' ? exObj.merged_body.trim() : '',
          merged_extra:
            exObj.merged_extra &&
            typeof exObj.merged_extra === 'object' &&
            !Array.isArray(exObj.merged_extra)
              ? (exObj.merged_extra as Record<string, unknown>)
              : null,
        })
      }
    }

    const addsRaw = typeof obj.adds === 'string' ? obj.adds.trim().toLowerCase() : 'no'
    const adds: 'yes' | 'no' = addsRaw === 'yes' ? 'yes' : 'no'

    const newEntries: FactVerdictItem['new'] = []
    if (Array.isArray(obj.new)) {
      for (const nw of obj.new) {
        if (!nw || typeof nw !== 'object' || Array.isArray(nw)) continue
        const nwObj = nw as Record<string, unknown>
        const entryKey = typeof nwObj.entry_key === 'string' ? nwObj.entry_key.trim() : ''
        const title = typeof nwObj.title === 'string' ? nwObj.title.trim() : ''
        const body = typeof nwObj.body === 'string' ? nwObj.body.trim() : ''
        const extra =
          nwObj.extra && typeof nwObj.extra === 'object' && !Array.isArray(nwObj.extra)
            ? (nwObj.extra as Record<string, unknown>)
            : {}
        if (!entryKey || !title || !body) continue
        newEntries.push({ entry_key: entryKey, title, body, extra })
      }
    }

    const sameAsFact =
      typeof obj.same_as_fact === 'string' && obj.same_as_fact.trim().length > 0
        ? obj.same_as_fact.trim()
        : null

    facts.push({
      fact_id: factId,
      about,
      kind,
      existing: existingList,
      adds,
      new: newEntries,
      same_as_fact: sameAsFact,
    })
  }

  return { ok: true, payload: { facts } }
}

/**
 * 解析 1-by-1 去重仲裁响应（Fail-Closed：任何异常、缺失或非标量 action 一律默认 keep）。
 */
export function parseDedupDecision(raw: string | Record<string, unknown>): DedupDecision {
  const fallback = (reason: string): DedupDecision => ({
    action: 'keep',
    mergedTitle: '',
    mergedBody: '',
    reason,
  })

  let obj: Record<string, unknown>
  if (typeof raw === 'string') {
    const cleaned = stripThinkingAndFences(raw)
    const jsonStr = extractFirstJsonObject(cleaned)
    if (!jsonStr) return fallback('unparseable dedup response; defaulting to keep')
    try {
      const parsed: unknown = JSON.parse(jsonStr)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return fallback('non-object dedup response; defaulting to keep')
      }
      obj = parsed as Record<string, unknown>
    } catch {
      return fallback('invalid JSON in dedup response; defaulting to keep')
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw
  } else {
    return fallback('invalid dedup input; defaulting to keep')
  }

  const rawAction = obj.action
  if (typeof rawAction !== 'string') {
    return fallback('missing or non-scalar action; defaulting to keep')
  }

  const normalizedAction = rawAction.trim().toLowerCase()
  const reason = typeof obj.reason === 'string' ? obj.reason.trim() : ''

  if (normalizedAction === 'keep') {
    return { action: 'keep', mergedTitle: '', mergedBody: '', reason }
  }

  if (normalizedAction === 'merge') {
    const mergedTitle =
      typeof obj.merged_title === 'string' ? obj.merged_title.trim() : ''
    const mergedBody =
      typeof obj.merged_body === 'string'
        ? obj.merged_body.trim()
        : typeof obj.text === 'string'
          ? obj.text.trim()
          : ''
    if (!mergedBody) {
      return fallback('merge missing merged_body; defaulting to keep')
    }
    return {
      action: 'merge',
      mergedTitle,
      mergedBody,
      reason,
    }
  }

  return fallback(`invalid action "${rawAction}"; defaulting to keep`)
}

/** 单条有效性仲裁结果（仅 calibration / workflow 使用） */
export interface PruneDecision {
  action: 'invalidate' | 'keep'
  reason: string
}

/**
 * 解析 `prune_adjudicate` 响应（Fail-Closed：任何异常、缺失或非标量 action 一律默认 keep）。
 *
 * 注意问的是「是否仍成立」，**不是**「有没有价值」：
 * - calibration：这条误解是否已被后续事实推翻或细化？
 * - workflow：这个角色/链路在当前项目里是否还存在？
 */
export function parsePruneDecision(raw: string | Record<string, unknown>): PruneDecision {
  const fallback = (reason: string): PruneDecision => ({ action: 'keep', reason })

  let obj: Record<string, unknown>
  if (typeof raw === 'string') {
    const cleaned = stripThinkingAndFences(raw)
    const jsonStr = extractFirstJsonObject(cleaned)
    if (!jsonStr) return fallback('unparseable prune response; defaulting to keep')
    try {
      const parsed: unknown = JSON.parse(jsonStr)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return fallback('non-object prune response; defaulting to keep')
      }
      obj = parsed as Record<string, unknown>
    } catch {
      return fallback('invalid JSON in prune response; defaulting to keep')
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw
  } else {
    return fallback('invalid prune input; defaulting to keep')
  }

  const rawAction = obj.action
  if (typeof rawAction !== 'string') {
    return fallback('missing or non-scalar action; defaulting to keep')
  }
  const reason = typeof obj.reason === 'string' ? obj.reason.trim() : ''
  const normalized = rawAction.trim().toLowerCase()
  // `prune` 是 `invalidate` 的同义写法：早期提示词写的是 `prune`，模型也习惯这个字，
  // 只认 `invalidate` 会让淘汰永远静默不生效。两个都收。
  if (normalized === 'invalidate' || normalized === 'prune') {
    return { action: 'invalidate', reason: reason || 'invalidated by prune adjudication' }
  }
  return fallback(reason)
}

const IDENTIFIER_RE = /^[a-z0-9][a-z0-9._-]{1,}$/i

/**
 * 检查 about 与 existing_about 是否属于近似标识符误配（如 ledger-sync vs ledger-sink）。
 * 若两者均为 ASCII 标识符形态且大小写无关比较不相等，视为不同主语，禁止误改。
 */
function isConfusableIdentifierMismatch(about: string, existingAbout: string): boolean {
  const a = about.trim().toLowerCase()
  const b = existingAbout.trim().toLowerCase()
  if (!a || !b || a === b) return false
  if (IDENTIFIER_RE.test(a) && IDENTIFIER_RE.test(b)) {
    return true
  }
  return false
}

/**
 * 校验模型抄写的 existing_about 是否确实源自目标条目，避免张冠李戴。
 */
function matchesExistingEntry(existingAbout: string, entry: MemoryEntry): boolean {
  const needle = existingAbout.trim().toLowerCase()
  if (!needle) return true
  const haystack = `${entry.entryKey} ${entry.title} ${entry.body}`.toLowerCase()
  if (haystack.includes(needle)) return true
  // 允许按空白拆分后的核心词命中至少一个
  const tokens = needle.split(/\s+/).filter((t) => t.length >= 2)
  return tokens.some((t) => haystack.includes(t))
}

/**
 * 将 Per-Fact Verdict 确定性翻译为 MemoryOp[]。
 *
 * 规则：
 * 1. 按候选事实的原始时间顺序（旧在前、新在后）处理；
 * 2. kind === 'momentary' 强丢弃（忽略模型误填的 adds/new）；
 * 3. same_as_fact 指向本批已新建条目时折叠，不重复建槽位；
 * 4. 近似名张冠李戴拦截；
 * 5. 同批内多个新事实命中同一 entry_key 时，较后一条覆盖较早一条（后胜前）。
 */
export function translateVerdictsToOps(input: {
  bucket: MemoryBucket
  activeEntries: MemoryEntry[]
  candidates: CandidateFact[]
  payload: FactVerdictPayload
}): TranslateVerdictsResult {
  const activeByKey = new Map<string, MemoryEntry>()
  for (const entry of input.activeEntries) {
    if (entry.bucket === input.bucket && entry.status === 'active') {
      activeByKey.set(entry.entryKey, entry)
    }
  }

  const candidateById = new Map<string, CandidateFact>()
  const candidateOrder = new Map<string, number>()
  input.candidates.forEach((c, idx) => {
    candidateById.set(c.factId, c)
    candidateOrder.set(c.factId, idx)
  })

  // 按候选事实时间顺序排序（未知 fact_id 放末尾并在后续单条丢弃）
  const orderedFacts = [...input.payload.facts].sort((a, b) => {
    const ia = candidateOrder.get(a.fact_id) ?? Number.MAX_SAFE_INTEGER
    const ib = candidateOrder.get(b.fact_id) ?? Number.MAX_SAFE_INTEGER
    return ia - ib
  })

  const dropped: DroppedVerdict[] = []
  const foldedFacts: Array<{ factId: string; intoFactId: string; entryKey: string }> = []
  const plannedByKey = new Map<string, MemoryOp>()
  const createdKeyByFactId = new Map<string, string>()
  // 本批命中「已有 active 条目」的事实 → 目标 entry_key（供 same_as_fact 回退折叠）
  const touchedKeyByFactId = new Map<string, string>()
  // D2: 抄写核对失败但仅做「证据累加」的条目，退回软告警（不丢整条事实）
  const softWarnings: Array<{ factId: string; reason: string }> = []

  const originOf = (candidate: CandidateFact): MemoryOrigin =>
    candidate.speakerRole === 'worker' ? 'worker' : 'user'

  const collectRefsFromOp = (op: MemoryOp | undefined): SourceRef[] => {
    if (!op) return []
    if (op.op === 'invalidate') {
      return op.source_ref ? [op.source_ref] : []
    }
    return [op.source_ref, ...(op.extra_source_refs ?? [])]
  }

  const mergeRefsIntoOp = (nextOp: MemoryOp, earlierRefs: readonly SourceRef[]): MemoryOp => {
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

  const setPlannedOp = (entryKey: string, nextOp: MemoryOp): void => {
    const prev = plannedByKey.get(entryKey)
    const earlierRefs = collectRefsFromOp(prev)
    plannedByKey.set(entryKey, mergeRefsIntoOp(nextOp, earlierRefs))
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

    // 1. B2 Fail-Closed: 非 lasting（包括 momentary、空值、非法词）一律强丢弃
    if (fact.kind !== 'lasting') {
      dropped.push({ factId: fact.fact_id, reason: `non-lasting kind "${fact.kind}" filtered` })
      continue
    }

    // 2. same_as_fact 折叠到本批较早处理的事实，同时保留本条证据指针（B1 防丢证据）
    //    D1: 目标事实可能只是命中「已有条目」而未新建，此时回退到 touchedKeyByFactId
    if (fact.same_as_fact) {
      const targetKey =
        createdKeyByFactId.get(fact.same_as_fact) ?? touchedKeyByFactId.get(fact.same_as_fact)
      if (targetKey) {
        const existingPlanned = plannedByKey.get(targetKey)
        if (existingPlanned && existingPlanned.op !== 'invalidate') {
          plannedByKey.set(targetKey, mergeRefsIntoOp(existingPlanned, [candidate.sourceRef]))
        }
        foldedFacts.push({
          factId: fact.fact_id,
          intoFactId: fact.same_as_fact,
          entryKey: targetKey,
        })
        continue
      }
    }

    // 3. 处理对已有 active 条目的判决
    let touchedExisting = false
    for (const ex of fact.existing ?? []) {
      if (ex.effect === 'unrelated') continue

      const target = activeByKey.get(ex.entry_key)
      if (!target) {
        dropped.push({
          factId: fact.fact_id,
          reason: `existing entry_key "${ex.entry_key}" not active`,
        })
        continue
      }

      if (isConfusableIdentifierMismatch(fact.about, ex.existing_about)) {
        dropped.push({
          factId: fact.fact_id,
          reason: `confusable subject mismatch: "${fact.about}" vs "${ex.existing_about}"`,
        })
        continue
      }

      // D2: `existing_about` 只是模型抄写的主语，多主题轮次里它必然只能覆盖其中一题。
      // 仅对「会改写正文」的 changes/ends 保持硬拒绝；对「只追加证据」的 repeats 降为软告警，
      // 否则一句口语讲三件事时会整条丢失。
      if (
        ex.existing_about &&
        !matchesExistingEntry(ex.existing_about, target) &&
        (ex.effect === 'changes' || ex.effect === 'ends')
      ) {
        dropped.push({
          factId: fact.fact_id,
          reason: `existing_about "${ex.existing_about}" does not match target "${ex.entry_key}"`,
        })
        continue
      }
      if (ex.existing_about && !matchesExistingEntry(ex.existing_about, target)) {
        softWarnings.push({
          factId: fact.fact_id,
          reason: `existing_about copied loosely for "${ex.entry_key}"; evidence-only merge kept`,
        })
      }

      if (ex.effect === 'repeats') {
        setPlannedOp(ex.entry_key, {
          op: 'merge',
          bucket: input.bucket,
          entry_key: ex.entry_key,
          title: target.title,
          body: target.body,
          extra: target.extra,
          source_ref: candidate.sourceRef,
          origin: originOf(candidate),
        })
        touchedExisting = true
        touchedKeyByFactId.set(fact.fact_id, ex.entry_key)
      } else if (ex.effect === 'changes') {
        const nextBody = ex.merged_body?.trim() || ''
        if (!nextBody) {
          dropped.push({
            factId: fact.fact_id,
            reason: `effect "changes" on "${ex.entry_key}" missing merged_body`,
          })
          continue
        }
        setPlannedOp(ex.entry_key, {
          op: 'supersede',
          bucket: input.bucket,
          entry_key: ex.entry_key,
          title: ex.merged_title?.trim() || target.title,
          body: nextBody,
          extra: ex.merged_extra ?? target.extra,
          reason: `superseded by ${fact.fact_id}`,
          source_ref: candidate.sourceRef,
          origin: originOf(candidate),
        })
        touchedExisting = true
        touchedKeyByFactId.set(fact.fact_id, ex.entry_key)
      } else if (ex.effect === 'ends') {
        setPlannedOp(ex.entry_key, {
          op: 'invalidate',
          bucket: input.bucket,
          entry_key: ex.entry_key,
          reason: ex.merged_body?.trim() || `ended by ${fact.fact_id}`,
          source_ref: candidate.sourceRef,
        })
        touchedExisting = true
        touchedKeyByFactId.set(fact.fact_id, ex.entry_key)
      }
    }

    // 4. 处理新建条目（adds === 'yes'）
    if (fact.adds === 'yes' && fact.new && fact.new.length > 0) {
      for (const nw of fact.new) {
        if (activeByKey.has(nw.entry_key)) {
          dropped.push({
            factId: fact.fact_id,
            reason: `new entry_key "${nw.entry_key}" already active`,
          })
          continue
        }
        // D1: 同批已为该槽位排过 op 时不整批拒，但要区分两种情况：
        // - 已排 add（同批多条事实各自新建同名条目）→ 保持「后胜前」，用本条正文覆盖；
        // - 已排 merge/supersede（同一 fact 既判 repeats 又给同名 new）→ 只并入证据，不覆盖。
        const alreadyPlanned = plannedByKey.get(nw.entry_key)
        if (alreadyPlanned && alreadyPlanned.op !== 'invalidate') {
          if (alreadyPlanned.op === 'add') {
            const earlierRefs = collectRefsFromOp(alreadyPlanned)
            plannedByKey.set(
              nw.entry_key,
              mergeRefsIntoOp(
                {
                  op: 'add',
                  bucket: input.bucket,
                  entry_key: nw.entry_key,
                  title: nw.title,
                  body: nw.body,
                  extra: nw.extra,
                  source_ref: candidate.sourceRef,
                },
                earlierRefs,
              ),
            )
          } else {
            plannedByKey.set(
              nw.entry_key,
              mergeRefsIntoOp(alreadyPlanned, [candidate.sourceRef]),
            )
          }
          createdKeyByFactId.set(fact.fact_id, nw.entry_key)
          foldedFacts.push({
            factId: fact.fact_id,
            intoFactId: '(same-batch)',
            entryKey: nw.entry_key,
          })
          continue
        }
        setPlannedOp(nw.entry_key, {
          op: 'add',
          bucket: input.bucket,
          entry_key: nw.entry_key,
          title: nw.title,
          body: nw.body,
          extra: nw.extra,
          source_ref: candidate.sourceRef,
          origin: originOf(candidate),
        })
        createdKeyByFactId.set(fact.fact_id, nw.entry_key)
      }
    } else if (!touchedExisting && fact.adds === 'no') {
      // 无变更的 lasting 事实，无需产 op
    }
  }

  return {
    ops: [...plannedByKey.values()],
    dropped,
    foldedFacts,
    softWarnings,
  }
}
