/**
 * 交接包拼装（docs/orchestration.md §3.2 / §6 第 3 步 / §5.2）。
 *
 * 段序固定，**越靠前越静态**，角色块恒在末尾（保 KV cache 命中）。
 * 纯函数：零 IO、零 LLM、零自由改写 —— 用户与工人原文逐字进入对应标签。
 */

import { injectRoleBlock, roleBlockNonce } from '../agents/role-block.js'

export interface HandoffLimits {
  /** `<worker_output>` 硬上限 */
  workerOutput: number
  workerHead: number
  workerTail: number
  /** `<user_message>` 硬上限 */
  userMessage: number
  /** 单次交接包总量上限 */
  total: number
}

export const HANDOFF_LIMITS: HandoffLimits = {
  workerOutput: 3000,
  workerHead: 2000,
  workerTail: 1000,
  userMessage: 4000,
  total: 8000,
}

/** 头 + 标记 + 尾；超长时保留头尾，中间标已截断 */
export function truncateMiddle(
  text: string,
  head: number,
  tail: number,
  marker = '[…已截断，完整原文见 raw_turn.db]',
): string {
  const chars = [...text]
  if (chars.length <= head + tail) return text
  return `${chars.slice(0, head).join('')}\n${marker}\n${chars.slice(chars.length - tail).join('')}`
}

export type HandoffAction = 'normal' | 'reject' | 'restart' | 'user'

export interface HandoffInput {
  action: HandoffAction
  fromAgent?: string | null
  toAgent: string
  /** 章程渲染文本（含 `confirmed_facts` / `non_goals` / `gate_types`） */
  charterText: string
  /** 记忆注入文本（按 `ROLE_VISIBLE_BUCKETS` 已过滤） */
  memoryText: string
  /** 本棒产出要求（workflow 的 `expected_output`） */
  expectedOutput: string
  /**
   * 工人本棒产出。与 `userMessage` **可同时提供**：审计要同时看到两段。
   */
  workerOutput?: string
  /**
   * 用户本棒原话。提供时进 `<user_message>` 段；与 `workerOutput` 并存时两段都放。
   */
  userMessage?: string
  /** `restart` 时只放偏离模式；此处即 `buildRestartPrompt` 的产物 */
  restartContext?: string
  /** 附加指令（如 planner 的 `mode=...`、门禁摘要） */
  instruction?: string
  /** 角色块（`role-block.ts` 产物）；提供时拼在末尾 */
  roleBlock?: string
}

function actionLabel(input: HandoffInput): string {
  switch (input.action) {
    case 'normal':
      return input.fromAgent ? `正常流转：${input.fromAgent} → ${input.toAgent}` : `派活：→ ${input.toAgent}`
    case 'reject':
      return `打回修改：${input.fromAgent ?? '?'} → ${input.toAgent}`
    case 'restart':
      return `偏离重开：→ ${input.toAgent}`
    case 'user':
      return `用户介入 → ${input.toAgent}`
  }
}

export function buildHandoffPrompt(input: HandoffInput): string {
  const sections: string[] = []

  sections.push('[交接上下文 · 代码拼装]')
  sections.push(`1. 交接动作：${actionLabel(input)}`)
  sections.push(`2. 本棒角色：${input.toAgent}`)
  sections.push(`3. 本棒产出要求：${input.expectedOutput}`)
  if (input.instruction) sections.push(`4. 附加指令：${input.instruction}`)

  sections.push('')
  sections.push('[任务章程 <task_charter>]')
  sections.push(input.charterText.trim() || '(无)')

  sections.push('')
  sections.push('[记忆注入]')
  sections.push(input.memoryText.trim() || '(无)')

  sections.push('')
  if (input.action === 'restart') {
    sections.push('[重开上下文]')
    sections.push(input.restartContext?.trim() || '(无偏离模式)')
  } else {
    // 两段可**同时**出现：审计必须同时看到「用户说了什么」与「工人回了什么」。
    // 只放工人产出时，用户说「这就算完成了」它看不见，只能把工人的复述判成空转
    // —— 2026-11-30 实测：初始化任务因此永远结不了单。
    const hasUserMessage = input.userMessage !== undefined
    const hasWorkerOutput = input.workerOutput !== undefined
    if (hasUserMessage) {
      sections.push('[本棒输入 <user_message>]')
      sections.push(
        truncateMiddle(
          input.userMessage ?? '',
          HANDOFF_LIMITS.userMessage - 200,
          200,
          '[…已截断，完整原文见 raw_turn.db]',
        ),
      )
      if (hasWorkerOutput) sections.push('')
    }
    if (hasWorkerOutput || !hasUserMessage) {
      sections.push('[本棒输入 <worker_output>]')
      sections.push(
        truncateMiddle(
          input.workerOutput ?? '',
          HANDOFF_LIMITS.workerHead,
          HANDOFF_LIMITS.workerTail,
        ),
      )
    }
  }

  let prompt = sections.join('\n')

  // 总量上限：按 worker_output → 记忆 → 章程 的顺序压缩（§5.2）
  const total = [...prompt].length
  const over = total - HANDOFF_LIMITS.total
  if (over > 0) {
    prompt = compressToBudget(prompt, input, over)
  }

  return input.roleBlock
    ? injectRoleBlock(prompt, input.roleBlock, { nonce: roleBlockNonce() })
    : prompt
}

/**
 * 超预算时的确定性压缩。
 *
 * 只压三处，且把「压了什么」写进包内，便于 `handoff_logs` 追责：
 * 1. `<worker_output>` 先砍到 800 字；
 * 2. 再砍记忆注入到 1200 字；
 * 3. 最后砍章程到 1500 字。
 */
function compressToBudget(prompt: string, input: HandoffInput, over: number): string {
  const notes: string[] = []
  let text = prompt

  if (input.workerOutput && input.action !== 'restart' && input.action !== 'user') {
    const shrunk = truncateMiddle(input.workerOutput, 500, 300, '[…压缩以适配总量上限]')
    text = text.replace(truncateMiddle(input.workerOutput, HANDOFF_LIMITS.workerHead, HANDOFF_LIMITS.workerTail), shrunk)
    notes.push('压缩 <worker_output>')
  }
  if ([...text].length > HANDOFF_LIMITS.total) {
    const memory = input.memoryText.trim()
    if (memory) {
      const shrunk = truncateMiddle(memory, 900, 300, '[…压缩以适配总量上限]')
      text = text.replace(memory, shrunk)
      notes.push('压缩记忆注入')
    }
  }
  if ([...text].length > HANDOFF_LIMITS.total) {
    const charter = input.charterText.trim()
    if (charter) {
      const target = Math.max(200, [...charter].length - over)
      text = text.replace(charter, truncateMiddle(charter, target, 0, '[…压缩以适配总量上限]'))
      notes.push('压缩章程')
    }
  }

  return notes.length > 0 ? `${text}\n\n[压缩记录] ${notes.join('；')}` : text
}
