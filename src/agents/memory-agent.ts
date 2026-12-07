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
import { repairJsonWithApi } from '../harness/json-repair.js'
import type { AgentRuntimePort } from './runtime.js'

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
        return `- fact_id=${c.factId} | [worker·仅限项目事实与工作流] ts=${c.ts} | ${c.text}`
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
  '你是记忆忠实度核验器。你会看到 1 条已入库的长期记忆以及它对应的原始对话上下文。',
  '只判断一件事：这条记忆是否忠实反映用户意图、且确实属于长期有效内容（而非报错踩坑、易过期 API 状态、单轮临时指令或“说 A 记成 B”的歪曲）。',
  '裁决规则（宁漏勿错）：',
  '1. 明确失真（说 A 记成 B）、把“这次先…”等临时指令夸大成长期规则、或属报错踩坑/易过期外部 API 状态 → verdict = "drop"。',
  '2. 上下文足以证明记忆忠实准确且长期有效 → verdict = "keep"。',
  '3. 当前窗口仍截断了关键前文（例如用户说“按第 2 点来”，但第 2 点在更早轮次里）且未到最后一轮 → verdict = "need_more"。',
  '只输出一个合法 JSON 对象：{"verdict":"keep|drop|need_more","reason":"<=40字简短理由"}。禁止代码围栏外多余文字。',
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
    validate: (text: string) => { ok: boolean; reason?: string },
    schemaHint: string,
  ): Promise<string> {
    const first = validate(raw)
    if (first.ok || !options.chatCompletion) return raw
    console.warn(
      `[memory] 输出格式异常，触发一次性 OpenAI API 格式修复 project=${options.projectId}: ${first.reason ?? 'invalid JSON'}`,
    )
    try {
      return await repairJsonWithApi({
        projectId: options.projectId,
        rawText: raw,
        errorReason: first.reason ?? 'invalid JSON',
        completion: options.chatCompletion,
        schemaHint,
      })
    } catch {
      // 记忆修复失败不抛错：交回原文本给 maintenance 按既有降级逻辑跳过本轮归纳
      return raw
    }
  }

  return {
    async consolidateL1(input) {
      const raw = await call(buildConsolidateL1Prompt(input))
      return repairIfInvalid(
        raw,
        (t) => parseFactVerdict(t),
        '{"facts": [{"fact_id": "...", "action": "add|repeats|changes|ends|ignore", ...}]}',
      )
    },
    async consolidateWorkflow(input) {
      const raw = await call(buildConsolidateWorkflowPrompt(input))
      return repairIfInvalid(
        raw,
        (t) => parseFactVerdict(t),
        '{"facts": [{"fact_id": "...", "bucket": "workflow", "action": "add|repeats|changes|ends|ignore", ...}]}',
      )
    },
    async rollupL2(input) {
      const raw = await call(buildRollupL2Prompt(input))
      return repairIfInvalid(
        raw,
        (t) => parseFactVerdict(t),
        '{"facts": [{"fact_id": "...", "bucket": "user-preferences", "action": "add|repeats|changes|ends|ignore", ...}]}',
      )
    },
    async compactBucket(input) {
      const raw = await call(buildCompactBucketPrompt(input))
      return repairIfInvalid(
        raw,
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
