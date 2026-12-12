/**
 * 记忆归纳智能体的生产实现（`MemoryAgentPort`，v2 架构）。
 *
 * 四种清晰模式：`consolidate_l1` / `consolidate_workflow` / `rollup_l2` / `compact_bucket`。
 * 每次调用走无状态一次性会话（`ephemeral: true`），只返回原始 JSON 文本交给 `verdict.ts` 解析。
 */

import {
  formatCapacityHint,
  parseCompactBucket,
  parseDrillVerifyDecision,
  parseFactVerdict,
  type BareChatCompletion,
  type CandidateFact,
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
  return [
    '[本轮任务] mode=consolidate_l1',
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
    '<candidates>',
    ...(input.candidates.length > 0 ? [renderCandidates(input.candidates)] : ['(空)']),
    '</candidates>',
    '',
    '[输出] 只输出一个合法 JSON 对象（见 system 指令的 facts[] 契约）。',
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
    '[按需下钻] 每条记忆已附精简原话 source；若因截断或前文太长拿不准是否「说 A 记成 B」，请将其 entry_key 放入 need_context（不限条数，代码会按条全并发独立核验），不要瞎猜。',
    '',
    '<active_entries>',
    ...(input.activeEntries.length > 0 ? input.activeEntries.map(renderCompactLine) : ['(空)']),
    '</active_entries>',
    '',
    '[输出] 只输出一个合法 JSON 对象：{ "merges": [...], "obsolete": [...], "off_scope": [...], "need_context": [...] }。',
  ].join('\n')
}

export const DRILL_VERIFY_SYSTEM_PROMPT = [
  '我是记忆忠实度与边界核验员。我会看到 1 条已入库的常驻记忆，以及它对应的原始对话上下文。',
  '常驻记忆会在未来每一次毫不相干的任务里自动注入给 AI：如果把历史功能需求、产品规格或记歪的临时指令留在库里，未来 AI 每次干活都会被迫背诵一堆旧需求甚至被误导；反过来，真正跨任务成立的共识被误删，用户又得反复重说。',
  '我对照上下文和条目本身，判断两件事：1）它是否忠实反映用户本意；2）它是否真正属于常驻记忆的合法范围（项目定位、真实发生过的概念/术语/边界误解校准、长期协作习惯、用户画像、判定口径自省）。',
  '判断依据：',
  '1. 属于以下任一情况，输出 verdict = "drop"：',
  '   - 本质上是产品功能需求、规格、UI/交互细节或代码实现说明——代码库和文档才是它们的真源，哪怕已经做完长期生效，也不该留在常驻记忆里干扰无关任务；',
  '   - 非 project-position 的 fact，但对话里并没有发生 AI 认知误解被用户纠正，只是把某次需求或改动凑成「此前未明确」塞进来的伪校准；',
  '   - 明显失真（说 A 记成 B），或把「这次先…」这类单轮临时指令夸大成长期规则；',
  '   - 报错排查、依赖修复、调试踩坑或易随环境失效的外部状态断言。',
  '2. 属于合法范围（项目定位 / 真实误解校准 / 长期协作习惯 / 用户画像 / 判定口径自省）且上下文证明忠实准确 → verdict = "keep"。',
  '3. 若 `<raw_context>` 显示原始上下文不可用，我不因为缺原话就瞎猜它是临时指令而误删：此时按条目正文语义判断——正文明显是功能需求、产品规格、实现细节或报错踩坑才 drop，语义合法则 keep。',
  '4. 仅当存在真实上下文但当前窗口截断了关键前文（例如用户只回「按第 2 点来」），且未到最后一轮 → verdict = "need_more"。',
  '下游代码会直接解析我的输出，我只输出一个合法 JSON 对象：{"verdict":"keep|drop|need_more","reason":"<=40字简短理由"}，代码块外不加多余文字。',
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
      prompt: options.promptMarkdown ? `${options.promptMarkdown}\n\n${prompt}` : prompt,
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
