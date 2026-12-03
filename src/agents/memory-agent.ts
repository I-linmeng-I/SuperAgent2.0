/**
 * 记忆归纳智能体的生产实现（`MemoryAgentPort`，v2 架构）。
 *
 * 四种清晰模式：`consolidate_l1` / `consolidate_workflow` / `rollup_l2` / `compact_bucket`。
 * 每次调用走无状态一次性会话（`ephemeral: true`），只返回原始 JSON 文本交给 `verdict.ts` 解析。
 */

import {
  formatCapacityHint,
  type CandidateFact,
  type MemoryAgentPort,
  type MemoryEntry,
} from '../memory/index.js'
import type { AgentRuntimePort } from './runtime.js'

export interface MemoryAgentOptions {
  runtime: AgentRuntimePort
  projectId: string
  promptMarkdown?: string
  timeoutMs?: number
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
}): string {
  return [
    '[本轮任务] mode=compact_bucket',
    `[目标桶] ${input.scope} / ${input.bucket}（当前 ${input.activeEntries.length} 条，建议压回 <= ${input.targetCount} 条）`,
    '',
    '<active_entries>',
    ...(input.activeEntries.length > 0 ? input.activeEntries.map(renderEntryLine) : ['(空)']),
    '</active_entries>',
    '',
    '[输出] 只输出一个合法 JSON 对象：{ "merges": [...], "obsolete": [...], "off_scope": [...] }。',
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

  return {
    consolidateL1(input) {
      return call(buildConsolidateL1Prompt(input))
    },
    consolidateWorkflow(input) {
      return call(buildConsolidateWorkflowPrompt(input))
    },
    rollupL2(input) {
      return call(buildRollupL2Prompt(input))
    },
    compactBucket(input) {
      return call(buildCompactBucketPrompt(input))
    },
  }
}
