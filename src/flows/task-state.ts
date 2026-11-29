/**
 * 任务阶段状态机（docs/framework.md §4.2）。
 *
 * 词表必须与三处保持一致：`memory/types.ts` 的 `ActiveTaskExtra.phase`、
 * `memory/apply.ts` 的 `VALID_TASK_PHASE`、本文件的 `PHASES`。
 *
 * 边界：**只加断言，不改语义**。非法转移由调用方保留原阶段并记一行 `handoff_logs`，
 * 不写库、不抛错、不中断任务 —— 状态机在这里是护栏，不是熔断器。
 *
 * 结单不走 phase：结单 = `active-tasks` 条目 `invalidate`（条目移出活跃集），
 * 所以这里没有 `merged` / `rejected` 两个态（文档曾误写，已同步）。
 */

export const PHASES = ['active', 'reviewing', 'waiting_user', 'blocked'] as const

export type Phase = (typeof PHASES)[number]

const PHASE_SET: ReadonlySet<string> = new Set<string>(PHASES)

export function isPhase(value: unknown): value is Phase {
  return typeof value === 'string' && PHASE_SET.has(value)
}

/**
 * 允许的转移。
 *
 * - `reviewing` 置位权目前没有生产调用方（合并审批前不单独切态），但保留为合法态，
 *   以便将来「待合并」需要区分时不必再改词表。
 * - 任何态都能回 `active`（用户下一句话就是继续推进）。
 * - `blocked` 与 `waiting_user` 可互相转：前者是「系统原因等」，后者是「等用户输入」。
 */
const ALLOWED: Readonly<Record<Phase, readonly Phase[]>> = {
  active: ['reviewing', 'waiting_user', 'blocked'],
  reviewing: ['active', 'waiting_user', 'blocked'],
  waiting_user: ['active', 'blocked'],
  blocked: ['active', 'waiting_user'],
}

/** 同态视为允许（幂等重写），否则查转移表 */
export function canTransition(from: Phase, to: Phase): boolean {
  if (from === to) return true
  return ALLOWED[from].includes(to)
}

export interface PhaseTransitionCheck {
  ok: boolean
  /** 实际应写入的阶段：允许时是 `to`，拒绝时是原阶段（保持不动） */
  phase: Phase
  /** 拒绝原因；`ok = true` 时不存在 */
  reason?: string
}

/**
 * 校验一次阶段转移。
 *
 * `from` 非法（历史脏数据 / 新建前）按 `active` 处理，不阻断 —— 任务天然从 `active` 起步。
 * `to` 非法一律拒绝：写一个 schema 不认的值只会在 `apply.ts` 被整批拒绝，不如在这里挡掉。
 */
export function checkPhaseTransition(from: unknown, to: unknown): PhaseTransitionCheck {
  const current: Phase = isPhase(from) ? from : 'active'

  if (!isPhase(to)) {
    return {
      ok: false,
      phase: current,
      reason: `非法阶段值 "${String(to)}"（允许：${PHASES.join(' | ')}）`,
    }
  }
  if (canTransition(current, to)) return { ok: true, phase: to }
  return {
    ok: false,
    phase: current,
    reason: `非法阶段转移 ${current} → ${to}`,
  }
}
