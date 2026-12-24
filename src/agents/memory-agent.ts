/**
 * 记忆归纳智能体的生产实现（`MemoryAgentPort`，v2 架构）。
 *
 * 四种清晰模式：`consolidate_l1` / `consolidate_workflow` / `rollup_l2` / `compact_bucket`。
 * 每次调用走无状态一次性会话（`ephemeral: true`），只返回原始 JSON 文本交给 `verdict.ts` 解析。
 */

import {
  PROJECT_POSITION_ENTRY_KEY,
  formatCapacityHint,
  parseCompactBucket,
  parseDrillVerifyDecision,
  parseFactVerdict,
  type BareChatCompletion,
  type CandidateFact,
  type FactVerdictItem,
  type MemoryAgentPort,
  type MemoryEntry,
} from '../memory/index.js'
import { recoverStructuredWithApi } from '../harness/json-repair.js'
import type { StructuredOutputSchema } from '../harness/types.js'
import type { AgentRuntimePort } from './runtime.js'

/**
 * 记忆三类输出的顶层骨架（方案 3 的强制工具调用拿它当函数参数）。
 *
 * **只约束骨架，不做字段级校验**：记忆的语义把关在 `verdict.ts` 的解析器里（对非法项是
 * 「丢弃」而非「报错」），这里的用途是「逼模型把结果填进函数参数」而不是替代它。
 */
function memoryShape(jsonSchema: Record<string, unknown>): StructuredOutputSchema {
  return { toJSONSchema: () => jsonSchema, parse: (value) => value }
}

const FACTS_SHAPE = memoryShape({
  type: 'object',
  properties: {
    facts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          fact_id: { type: 'string' },
          about: { type: 'string' },
          kind: { type: 'string' },
          ops: { type: 'array', items: { type: 'object' } },
        },
      },
    },
    need_context: {
      type: 'array',
      items: { type: 'string' },
    },
  },
  required: ['facts'],
})

const COMPACT_SHAPE = memoryShape({
  type: 'object',
  properties: {
    merges: { type: 'array', items: { type: 'object' } },
    obsolete: { type: 'array', items: { type: 'object' } },
    off_scope: { type: 'array', items: { type: 'object' } },
    need_context: { type: 'array', items: { type: 'string' } },
  },
  required: ['merges', 'obsolete', 'off_scope'],
})

const DRILL_SHAPE = memoryShape({
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['keep', 'drop', 'need_more'] },
    reason: { type: 'string' },
  },
  required: ['verdict', 'reason'],
})

export interface MemoryAgentOptions {
  runtime: AgentRuntimePort
  projectId: string
  /**
   * `memory.md` 原文。**只用于** `recoverStructuredWithApi` 的结构化恢复 —— 那条路
   * 走裸 `/chat/completions`，没有 system 通道，只能把正文拼进 prompt。
   * agent 会话本身（`runtime.run`）的正文由装配层作为 system 注入，这里不参与。
   */
  promptMarkdown?: string
  timeoutMs?: number
  /**
   * 可选裸 HTTP `/chat/completions`（推荐生产注入）：
   * 用于 `verifyEntryWithContext` 按条全并发下钻核验，跳过 agent 会话与大提示词外壳。
   */
  chatCompletion?: BareChatCompletion
}

export function memorySessionKey(projectId: string): string {
  return `memory:${projectId}`
}

const EXTRA_TAG_KEYS = [
  'kind',
  'severity',
  'wrong',
  'right',
  'domain',
  'intervention',
  'role',
  'is_entry',
  'expected_output',
  'hands_off_to',
  'max_reject_rounds',
  'bootstrap',
] as const

function renderExtraTags(extra: Record<string, unknown>): string {
  const parts: string[] = []
  for (const key of EXTRA_TAG_KEYS) {
    const value = extra[key]
    if (value === undefined || value === null) continue
    if (Array.isArray(value)) {
      const items = value.filter((item): item is string => typeof item === 'string')
      parts.push(`${key}=[${items.join(',')}]`)
      continue
    }
    if (typeof value === 'boolean' || typeof value === 'number') {
      parts.push(`${key}=${String(value)}`)
      continue
    }
    if (typeof value === 'string') {
      const chars = [...value]
      const trimmed = chars.length > 60 ? `${chars.slice(0, 60).join('')}…` : value
      parts.push(`${key}=${trimmed}`)
    }
  }
  return parts.join(', ')
}

function renderEntryLine(entry: MemoryEntry): string {
  const tags = renderExtraTags(entry.extra)
  const suffix = tags ? ` | ${tags}` : ''
  return `- ${entry.entryKey} | ${entry.title} | ${entry.body}${suffix} | proof=${entry.proofCount} | updated_at=${entry.updatedAt}`
}

function renderCandidates(candidates: readonly CandidateFact[]): string {
  return candidates
    .map((c) => {
      if (c.role === 'context') {
        return `- fact_id=${c.factId} | [worker·仅作上下文参照] ts=${c.ts} | ${c.text}`
      }
      const extraTag = c.extraSummary ? ` | ${c.extraSummary}` : ''
      return `- fact_id=${c.factId} | ts=${c.ts}${extraTag} | ${c.text}`
    })
    .join('\n')
}

export function buildConsolidateL1Prompt(input: {
  activeProjectMemory: readonly MemoryEntry[]
  activeAuditorIdentity: readonly MemoryEntry[]
  candidates: readonly CandidateFact[]
  maxAdds: number
  projectMemorySoftLimit: number
}): string {
  const hasProjectPosition = input.activeProjectMemory.some(
    (entry) => entry.entryKey === PROJECT_POSITION_ENTRY_KEY,
  )
  const positionStatus = hasProjectPosition
    ? '已存在（无需重复初始化）'
    : '缺失（系统初始化闸门未放行：若候选已明确项目定位，必须立即输出 add entry_key="project-position"）'

  return [
    '[本轮任务] mode=consolidate_l1（第 1 步：纯提取，故意不注入历史活跃条目以防示例污染）',
    `[project-position 状态] ${positionStatus}`,
    `[本轮 add 预算] 最多 ${input.maxAdds} 条`,
    '[按需钻探] 若某条用户原话明确表达长期记忆/偏好/纠偏意图但缺少主语（如「记住这个」「以后都按这套来」「刚才那个不对，以后别这样」），可将其 fact_id 填入 need_context 数组，代码会拉取其上一轮工人发言补提；纯任务确认（「嗯」「行」「可以」「开工」）严禁填 need_context，直接判 momentary。',
    '',
    '<candidates>',
    ...(input.candidates.length > 0 ? [renderCandidates(input.candidates)] : ['(空)']),
    '</candidates>',
    '',
    '[输出] 只输出一个合法 JSON 对象（见 system 指令的 facts[] 契约；bucket 仅限 project-memory 或 auditor-identity，严禁写 user-preferences 或 workflow；无需考虑旧库去重，若用户明确要求取消或修改旧习惯可输出 ends/changes 意图草案交由第 2 步对账；仅确需补上下文时附可选字段 need_context）。',
  ].join('\n')
}

function renderDraftFacts(
  draftFacts: readonly FactVerdictItem[],
  candidates: readonly CandidateFact[],
): string {
  const byId = new Map(candidates.map((c) => [c.factId, c]))
  return draftFacts
    .map((fact) => {
      const cand = byId.get(fact.fact_id)
      const srcLine = cand ? `ts=${cand.ts} | 原话=${cand.text}` : '原话=(未附)'
      return `- fact_id=${fact.fact_id} | about=${fact.about} | ${srcLine}\n  draft_ops=${JSON.stringify(fact.ops)}`
    })
    .join('\n')
}

export function buildReconcileL1Prompt(input: {
  activeProjectMemory: readonly MemoryEntry[]
  activeAuditorIdentity: readonly MemoryEntry[]
  candidates: readonly CandidateFact[]
  draftFacts: readonly FactVerdictItem[]
  maxAdds: number
  projectMemorySoftLimit: number
}): string {
  return [
    '[本轮任务] mode=reconcile_l1（第 2 步：对账落库，严禁凭空新增 <draft_facts> 之外的条目）',
    `[容量] project-memory ${formatCapacityHint(input.activeProjectMemory.length, input.projectMemorySoftLimit)}`,
    `[本轮 add 预算] 最多 ${input.maxAdds} 条`,
    '',
    '<active_project_memory>',
    ...(input.activeProjectMemory.length > 0
      ? input.activeProjectMemory.map(renderEntryLine)
      : ['(空)']),
    '</active_project_memory>',
    '',
    '<active_auditor_identity>',
    ...(input.activeAuditorIdentity.length > 0
      ? input.activeAuditorIdentity.map(renderEntryLine)
      : ['(空)']),
    '</active_auditor_identity>',
    '',
    '<draft_facts>',
    ...(input.draftFacts.length > 0
      ? [renderDraftFacts(input.draftFacts, input.candidates)]
      : ['(空)']),
    '</draft_facts>',
    '',
    '[输出] 只输出一个合法 JSON 对象（见 system 指令的 facts[] 契约；bucket 仅限 project-memory 或 auditor-identity；仅针对 <draft_facts> 中已列出的 fact_id 与活跃条目对账为 add / repeats / changes / ends，或在确认无需写入时改为 momentary；执行 changes 时必须重写 body，只写当前生效的新要求，彻底剥离草案中的旧值或「不用/不再」对比字样）。',
  ].join('\n')
}

export function buildExtractProjectPositionPrompt(input: {
  candidates: readonly CandidateFact[]
}): string {
  return [
    '[本轮任务] mode=extract_project_position（初始化闸门聚焦补提）',
    '[唯一目标] 项目当前缺少 entry_key="project-position"，导致初始化无法放行。请只判断 <candidates>（含工人整理的项目定位草稿与用户的确认/补充）是否已经明确「这个项目是什么」。',
    '[硬要求]',
    '1. 若已明确（哪怕用户只回了「对」「理解正确」「没问题」等简短确认），必须输出 1 条 bucket="project-memory", action="add", entry_key="project-position", extra={"kind":"fact","wrong":"项目定位尚未成文","right":"<简明定位>"}；title <= 40 字、body <= 240 字，均为单行纯文本（严禁换行符、# 标题或代码块），fact_id 优先挂在用户确认轮（无用户轮时可挂在工人轮）。',
    '2. 若 <candidates> 确实未涉及项目定位，返回 {"facts":[]}。',
    '3. 本次调用禁止输出除 project-position 之外的任何其他条目。',
    '',
    '<candidates>',
    ...(input.candidates.length > 0 ? [renderCandidates(input.candidates)] : ['(空)']),
    '</candidates>',
    '',
    '[输出] 只输出一个合法 JSON 对象：{"facts":[...]}。',
  ].join('\n')
}

export function buildConsolidateWorkflowPrompt(input: {
  activeWorkflow: readonly MemoryEntry[]
  candidates: readonly CandidateFact[]
}): string {
  return [
    '[本轮任务] mode=consolidate_workflow',
    '',
    '<active_workflow>',
    ...(input.activeWorkflow.length > 0 ? input.activeWorkflow.map(renderEntryLine) : ['(空)']),
    '</active_workflow>',
    '',
    '<candidates>',
    ...(input.candidates.length > 0 ? [renderCandidates(input.candidates)] : ['(空)']),
    '</candidates>',
    '',
    '[输出] 只输出一个合法 JSON 对象（见 system 指令的 facts[] 契约，bucket 固定为 workflow）。',
  ].join('\n')
}

export function buildRollupL2Prompt(input: {
  activeUserPreferences: readonly MemoryEntry[]
  candidates: readonly CandidateFact[]
  maxAdds: number
  userPreferencesSoftLimit: number
}): string {
  return [
    '[本轮任务] mode=rollup_l2',
    `[容量] user-preferences ${formatCapacityHint(input.activeUserPreferences.length, input.userPreferencesSoftLimit)}`,
    `[本轮 add 预算] 最多 ${input.maxAdds} 条`,
    '',
    '<active_user_preferences>',
    ...(input.activeUserPreferences.length > 0
      ? input.activeUserPreferences.map(renderEntryLine)
      : ['(空)']),
    '</active_user_preferences>',
    '',
    '<candidate_l1_entries>',
    ...(input.candidates.length > 0 ? [renderCandidates(input.candidates)] : ['(空)']),
    '</candidate_l1_entries>',
    '',
    '[输出] 只输出一个合法 JSON 对象（见 system 指令的 facts[] 契约，bucket 固定为 user-preferences）。',
  ].join('\n')
}

export function buildCompactBucketPrompt(input: {
  scope: 'L1' | 'L2'
  bucket: string
  activeEntries: readonly MemoryEntry[]
  targetCount: number
  sourceSnippets?: ReadonlyMap<string, string>
}): string {
  const renderCompactLine = (entry: MemoryEntry): string => {
    const base = renderEntryLine(entry)
    const snippet = input.sourceSnippets?.get(entry.entryKey)
    return snippet ? `${base} | source=${snippet}` : base
  }

  return [
    '[本轮任务] mode=compact_bucket',
    `[目标桶] ${input.scope} / ${input.bucket}（当前 ${input.activeEntries.length} 条，建议压回 <= ${input.targetCount} 条）`,
    '[按需下钻] 每条记忆附有截取的原始对话片段 source；若 source 因截断缺少关键前文导致无法确认真实语境，将该 entry_key 放入 need_context 后，代码会从会话数据库拉取更宽的对话窗口按条并发执行独立核验。',
    '',
    '<active_entries>',
    ...(input.activeEntries.length > 0 ? input.activeEntries.map(renderCompactLine) : ['(空)']),
    '</active_entries>',
    '',
    '[输出] 只输出一个合法 JSON 对象：{ "merges": [...], "obsolete": [...], "off_scope": [...], "need_context": [...] }。',
  ].join('\n')
}

export const DRILL_VERIFY_SYSTEM_PROMPT = [
  '我是记忆单条核验组件（运行在无状态一次性调用中，无工具，仅依据注入的 1 条常驻记忆及其原始对话上下文 <raw_context> 输出裁决）。',
  '系统信息分层事实：仓库代码与文档承载产品功能规格、UI/接口形态与实现细节（执行智能体直接读仓库获取最新状态）；当次任务要求与会话承载单次任务的临时安排、具体验收条件与一次性排障过程；常驻记忆则作为静态文本跨任务（L1 注入本项目未来所有任务）或跨项目（L2 注入该用户所有项目）自动注入，只承载项目定位、真实发生过的理解偏差校准、长期协作习惯、用户画像与判定口径校准。',
  '若 <raw_context> 显示原始上下文不可用，则不存在原话反证，只能依据条目自身正文是否属于该常驻记忆桶的承载范围判断。',
  '三种输出 verdict 的系统执行结果：',
  '- "keep"：系统保留该条目，继续在后续任务中作为常驻记忆自动注入；',
  '- "drop"：系统将该条目置为失效并移出常驻记忆库（消除越界记录、伪造的误解校准、扭曲用户原意或将单轮临时安排误记为长期规则的条目）；',
  '- "need_more"：在非最终轮时，系统从会话数据库扩大前后轮次窗口再次调用核验；在最终轮时代码不再扩大窗口（自动降级按 "keep" 处理）。',
  '只输出一个合法 JSON 对象：{"verdict":"keep|drop|need_more","reason":"<=40字简短说明"}，代码块外不加多余文字。',
].join('\n')

export function buildDrillVerifyUserPrompt(input: {
  scope: 'L1' | 'L2'
  bucket: string
  entry: MemoryEntry
  drilledContext: string
  drillRound: number
  maxDrillRounds: number
}): string {
  const isFinal = input.drillRound >= input.maxDrillRounds
  return [
    `[核验轮次] 第 ${input.drillRound}/${input.maxDrillRounds} 轮${isFinal ? '（最终轮：禁止输出 need_more，必须在 keep 与 drop 中二选一）' : ''}`,
    `[所属桶] ${input.scope} / ${input.bucket}`,
    '',
    '<memory_entry>',
    renderEntryLine(input.entry),
    '</memory_entry>',
    '',
    '<raw_context>',
    input.drilledContext,
    '</raw_context>',
  ].join('\n')
}

export function createMemoryAgent(options: MemoryAgentOptions): MemoryAgentPort {
  const { runtime } = options

  async function call(prompt: string): Promise<string> {
    const result = await runtime.run({
      role: 'memory',
      projectId: options.projectId,
      sessionKey: memorySessionKey(options.projectId),
      // 角色提示词已由装配层作为会话 system 注入（`compileSpec`），这里不能再拼：
      // 同一份正文出现两次会挤占上下文，且把它拉进 user 消息等于每轮重算。
      prompt,
      ephemeral: true,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    })
    return result.text
  }

  async function repairIfInvalid(
    raw: string,
    prompt: string,
    shape: StructuredOutputSchema,
    validate: (text: string) => { ok: boolean; reason?: string },
    schemaHint: string,
  ): Promise<string> {
    const first = validate(raw)
    if (first.ok || !options.chatCompletion) return raw
    console.warn(
      `[memory] 输出格式异常，触发结构化恢复（强制工具调用）project=${options.projectId}: ${first.reason ?? 'invalid JSON'}`,
    )
    try {
      // 方案 3：带上原始提问走一次 `tools` + `tool_choice`，把 schema 变成硬约束重做判断 ——
      // 只改格式的文本修复在原文根本没有 JSON 时无从下手（模型可能吐了工具调用标记/散文）。
      return await recoverStructuredWithApi({
        projectId: options.projectId,
        // 裸 API 没有 system 通道，角色正文只能拼进 prompt（与 `runtime.run` 不同）
        prompt: options.promptMarkdown ? `${options.promptMarkdown}\n\n${prompt}` : prompt,
        rawText: raw,
        errorReason: `${first.reason ?? 'invalid JSON'}；目标格式：${schemaHint}`,
        schema: shape,
        completion: options.chatCompletion,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      })
    } catch {
      // 记忆修复失败不抛错：交回原文本给 maintenance 按既有降级逻辑跳过本轮归纳
      return raw
    }
  }

  return {
    async consolidateL1(input) {
      const prompt = buildConsolidateL1Prompt(input)
      const raw = await call(prompt)
      return repairIfInvalid(
        raw,
        prompt,
        FACTS_SHAPE,
        (t) => parseFactVerdict(t),
        '{"facts": [{"fact_id": "...", "action": "add|repeats|changes|ends|ignore", ...}]}',
      )
    },
    async reconcileL1(input) {
      const prompt = buildReconcileL1Prompt(input)
      const raw = await call(prompt)
      return repairIfInvalid(
        raw,
        prompt,
        FACTS_SHAPE,
        (t) => parseFactVerdict(t),
        '{"facts": [{"fact_id": "...", "action": "add|repeats|changes|ends|ignore", ...}]}',
      )
    },
    async extractProjectPosition(input) {
      const prompt = buildExtractProjectPositionPrompt(input)
      const raw = await call(prompt)
      return repairIfInvalid(
        raw,
        prompt,
        FACTS_SHAPE,
        (t) => parseFactVerdict(t),
        '{"facts": [{"fact_id": "...", "about": "项目定位", "kind": "lasting", "ops": [{"bucket": "project-memory", "action": "add", "entry_key": "project-position", ...}]}]}',
      )
    },
    async consolidateWorkflow(input) {
      const prompt = buildConsolidateWorkflowPrompt(input)
      const raw = await call(prompt)
      return repairIfInvalid(
        raw,
        prompt,
        FACTS_SHAPE,
        (t) => parseFactVerdict(t),
        '{"facts": [{"fact_id": "...", "bucket": "workflow", "action": "add|repeats|changes|ends|ignore", ...}]}',
      )
    },
    async rollupL2(input) {
      const prompt = buildRollupL2Prompt(input)
      const raw = await call(prompt)
      return repairIfInvalid(
        raw,
        prompt,
        FACTS_SHAPE,
        (t) => parseFactVerdict(t),
        '{"facts": [{"fact_id": "...", "bucket": "user-preferences", "action": "add|repeats|changes|ends|ignore", ...}]}',
      )
    },
    async compactBucket(input) {
      const prompt = buildCompactBucketPrompt(input)
      const raw = await call(prompt)
      return repairIfInvalid(
        raw,
        prompt,
        COMPACT_SHAPE,
        (t) => parseCompactBucket(t),
        '{"merges": [...], "obsolete": [...], "off_scope": [...], "need_context": [...]}',
      )
    },
    async verifyEntryWithContext(input) {
      const userPrompt = buildDrillVerifyUserPrompt(input)
      const raw = options.chatCompletion
        ? await options.chatCompletion({
            projectId: options.projectId,
            messages: [
              { role: 'system', content: DRILL_VERIFY_SYSTEM_PROMPT },
              { role: 'user', content: userPrompt },
            ],
            timeoutMs: options.timeoutMs ?? 60_000,
          })
        : await call(`${DRILL_VERIFY_SYSTEM_PROMPT}\n\n${userPrompt}`)
      return repairIfInvalid(
        raw,
        `${DRILL_VERIFY_SYSTEM_PROMPT}\n\n${userPrompt}`,
        DRILL_SHAPE,
        (t) => {
          const decision = parseDrillVerifyDecision(t, {
            allowNeedMore: input.drillRound < input.maxDrillRounds,
          })
          // parseDrillVerifyDecision 解析失败时会静默回退为 keep 并带特定英文 reason
          if (/unparseable|invalid JSON|non-object/i.test(decision.reason)) {
            return { ok: false, reason: decision.reason }
          }
          return { ok: true }
        },
        '{"verdict": "keep|drop|need_more", "reason": "<=40字简短理由"}',
      )
    },
  }
}
