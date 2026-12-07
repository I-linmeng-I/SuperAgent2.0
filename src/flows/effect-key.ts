/**
 * 副作用幂等键（docs/orchestration.md §11.4）。
 *
 * `effectKey = sha256(projectId | taskId | step | sourceId | ordinal)`。
 * `step` 是闭集，`flows/` 内不得自造 —— 拼错的 step 会让崩溃续跑判定失效。
 *
 * 边界：纯函数，零 IO。
 */

import { createHash } from 'node:crypto'

export const EFFECT_STEPS = [
  'session-create',
  'open-topic',
  'send-handoff',
  'send-artifact',
  'send-service',
  'charter-write',
  'nudge',
  'restate',
  'rewind-point',
  'snapshot',
  'merge-commit',
  'merge-abort',
  'baseline-commit',
  'baseline-discard',
  'worktree-remove',
  'memory-update',
] as const

export type EffectStep = (typeof EFFECT_STEPS)[number]

const EFFECT_STEP_SET: ReadonlySet<string> = new Set<string>(EFFECT_STEPS)

export interface EffectKeyInput {
  projectId: string
  /** 项目级副作用（如 `session-create`）可省略 */
  taskId?: string
  step: EffectStep
  /** 触发源：`handoff_seq` / `turn_seq` / `messageId` / `sessionKey` */
  sourceId: string
  /** 同一步内第 n 个副作用（一次 handoff 可能有消息 + 章程写两组） */
  ordinal: number
}

/**
 * 计算幂等键。
 *
 * `ordinal` 用十进制原样拼接（不补零）—— 键只用于等值比较与排序，不需要字典序。
 * 非法 `step` 直接抛错而不是静默返回一个键：静默会让「重复副作用」变成「两个不同的键」。
 */
export function computeEffectKey(input: EffectKeyInput): string {
  if (!EFFECT_STEP_SET.has(input.step)) {
    throw new Error(`Invalid effect step "${input.step}"`)
  }
  if (!input.projectId.trim()) throw new Error('projectId must be non-empty')
  if (!input.sourceId.trim()) throw new Error('sourceId must be non-empty')
  if (!Number.isInteger(input.ordinal) || input.ordinal < 0) {
    throw new Error(`ordinal must be a non-negative integer, got ${input.ordinal}`)
  }

  const raw = [
    input.projectId,
    input.taskId ?? '-',
    input.step,
    input.sourceId,
    String(input.ordinal),
  ].join('|')

  return createHash('sha256').update(raw, 'utf8').digest('hex')
}
