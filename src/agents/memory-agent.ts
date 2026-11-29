/**
 * 记忆归纳智能体的生产实现（`MemoryAgentPort`，docs/memory.md §6 / §6.6）。
 *
 * 边界：只产出**原始 JSON 文本**交给 `src/memory/verdict.ts` 解析；
 * 不写库、不判 op 合法性（那是 `apply.ts` 的事）、不落 Markdown。
 */

import type {
  BucketMission,
  CandidateFact,
  MemoryAgentPort,
  MemoryEntry,
  MemoryScope,
  ConsolidateMode,
  MemoryBucket,
} from '../memory/index.js'
import type { AgentRuntimePort } from './runtime.js'

export interface MemoryAgentOptions {
  runtime: AgentRuntimePort
  /** 绑定项目：`memory:<pid>` 每项目一条会话（§3.1） */
  projectId: string
  /** 静态 System 前缀（`memory.md` 正文）。缺省时由 `index.ts` 从文件读入 */
  promptMarkdown?: string
  timeoutMs?: number
}

export function memorySessionKey(projectId: string): string {
  return `memory:${projectId}`
}

/** 条目压缩成单行：`key | title | body`（≤200 字，与渲染口径一致） */
function renderEntryLine(entry: MemoryEntry): string {
  return `- ${entry.entryKey} | ${entry.title} | ${entry.body}`
}

function renderCandidates(candidates: readonly CandidateFact[]): string {
  return candidates
    .map(
      (c) =>
        `- fact_id=${c.factId} | speaker=${c.speakerRole ?? 'user'} | turn=${c.sourceRef.kind === 'task_turn' ? `#t${c.sourceRef.turn_seq}` : c.sourceRef.entry_id} | ${c.text}`,
    )
    .join('\n')
}

interface PromptParts {
  mode: ConsolidateMode
  scope: MemoryScope
  bucket: MemoryBucket
  mission: BucketMission
  activeEntries: readonly MemoryEntry[]
  candidates: readonly CandidateFact[]
  capacityHint: string
  maxAdds?: number
  globalEntries?: readonly MemoryEntry[]
}

/**
 * 归纳 prompt：静态规则在前，可变数据在后（保 KV cache，§6.6 第 5 条）。
 *
 * `MISSION` 与容量水位放**本轮 user 输入**，不进静态前缀。
 */
export function buildConsolidatePrompt(parts: PromptParts): string {
  const lines: string[] = []
  lines.push(`[本轮任务] mode=${parts.mode} scope=${parts.scope} bucket=${parts.bucket}`)
  lines.push(`[分区] ${parts.mission.zhName}`)
  lines.push(`[记什么] ${parts.mission.recordWhat}`)
  lines.push(`[禁止记什么] ${parts.mission.forbidWhat}`)
  lines.push(`[容量] ${parts.capacityHint}`)
  if (parts.maxAdds !== undefined) {
    lines.push(`[本轮 add 预算] 最多 ${parts.maxAdds} 条`)
  }
  if (parts.globalEntries && parts.globalEntries.length > 0) {
    lines.push('')
    lines.push('<global_entries>')
    lines.push(...parts.globalEntries.map(renderEntryLine))
    lines.push('</global_entries>')
  }
  lines.push('')
  lines.push('<active_entries>')
  lines.push(...(parts.activeEntries.length > 0 ? parts.activeEntries.map(renderEntryLine) : ['(空)']))
  lines.push('</active_entries>')
  lines.push('')
  lines.push('<candidate_facts>')
  lines.push(...(parts.candidates.length > 0 ? [renderCandidates(parts.candidates)] : ['(空)']))
  lines.push('</candidate_facts>')
  lines.push('')
  lines.push('[输出] 只输出一个合法 JSON 对象，字段见 system 指令的 facts[] 契约。')
  return lines.join('\n')
}

export function createMemoryAgent(options: MemoryAgentOptions): MemoryAgentPort {
  const { runtime } = options

  async function call(prompt: string): Promise<string> {
    const result = await runtime.run({
      role: 'memory',
      projectId: options.projectId,
      sessionKey: memorySessionKey(options.projectId),
      prompt: options.promptMarkdown ? `${options.promptMarkdown}\n\n${prompt}` : prompt,
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    })
    return result.text
  }

  return {
    consolidate(input) {
      return call(buildConsolidatePrompt(input))
    },

    adjudicateDedup(input) {
      const prompt = [
        '[本轮任务] mode=dedup_adjudicate',
        `[分区] ${input.scope} / ${input.bucket}`,
        '',
        '<left>',
        renderEntryLine(input.left),
        '</left>',
        '<right>',
        renderEntryLine(input.right),
        '</right>',
        '',
        '[输出] 只输出一个合法 JSON 对象：{ action: "merge" | "keep", merged_title, merged_body, reason }',
      ].join('\n')
      return call(prompt)
    },

    adjudicatePrune(input) {
      // 问法必须桶专属：问「还有没有价值」会得到全 keep 或误删（memory.md §7.5）。
      // 输出 token 必须与 `verdict.parsePruneDecision` 一致（`invalidate`），
      // 曾经这里写 `prune` 而解析器只认 `invalidate`，导致淘汰永远不会发生且不报错。
      const question =
        input.bucket === 'calibration'
          ? '这条「我原本以为 A，实际是 B」的校准，是否已被后续对话推翻或细化？'
          : input.bucket === 'workflow'
            ? '这个角色/交接链路在当前项目里是否还存在？'
            : '这条记录在其所属分区里是否仍然成立？'
      const peers = input.activeEntries
        .filter((entry) => entry.entryKey !== input.entry.entryKey)
        .slice(0, 10)
      const prompt = [
        '[本轮任务] mode=prune_adjudicate',
        `[分区] ${input.scope} / ${input.bucket}`,
        `[问法] ${question}`,
        '[纪律] 只有确实被推翻/细化/已不存在才能 invalidate；久未被提及、看起来不重要、不像会再用到，都不是失效依据。',
        '',
        '<entry>',
        renderEntryLine(input.entry),
        '</entry>',
        '',
        '<other_active_entries>',
        ...(peers.length > 0 ? peers.map(renderEntryLine) : ['(空)']),
        '</other_active_entries>',
        '',
        '[输出] 只输出一个合法 JSON 对象：{ action: "invalidate" | "keep", reason }',
      ].join('\n')
      return call(prompt)
    },
  }
}
