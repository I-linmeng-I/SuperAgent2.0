/**
 * 熔断计数器与三情况分流（docs/orchestration.md §9.1 / §7.2）。
 *
 * 计数器只由代码维护，LLM 不可绕（Control Illusion 2502.15851 的落点）。
 * 纯函数：零 IO。
 */

import type { Verdict } from '../agents/decision.js'
import { DEFAULT_ORCHESTRATION_CONFIG } from '../config/defaults.js'

export interface Counters {
  auto_restart: number
  reject_streak: number
  gate_fail_streak: number
}

export const CIRCUIT_LIMITS = {
  auto_restart: DEFAULT_ORCHESTRATION_CONFIG.circuit.autoRestart,
  reject_streak: DEFAULT_ORCHESTRATION_CONFIG.circuit.rejectStreak,
  gate_fail_streak: DEFAULT_ORCHESTRATION_CONFIG.circuit.gateFailStreak,
  nudge_count: DEFAULT_ORCHESTRATION_CONFIG.circuit.nudgeCount,
  restate_round: DEFAULT_ORCHESTRATION_CONFIG.circuit.restateRound,
}

/** 熔断上限的可注入形态（与 `CIRCUIT_LIMITS` 同形） */
export type CircuitLimits = typeof CIRCUIT_LIMITS

export function emptyCounters(): Counters {
  return { auto_restart: 0, reject_streak: 0, gate_fail_streak: 0 }
}

export type CounterEvent = 'restart' | 'reject' | 'gate-fail' | 'pass'

/**
 * 按本轮结果推进计数器。
 *
 * `pass` 清 `reject_streak` 与 `gate_fail_streak`（一次性失败不累积），
 * 但**不清 `auto_restart`** —— 重开次数是整任务级别，只有 `/reset` 才归零。
 */
export function nextCounters(counters: Counters, event: CounterEvent): Counters {
  switch (event) {
    case 'restart':
      return { ...counters, auto_restart: counters.auto_restart + 1 }
    case 'reject':
      return { ...counters, reject_streak: counters.reject_streak + 1 }
    case 'gate-fail':
      return { ...counters, gate_fail_streak: counters.gate_fail_streak + 1 }
    case 'pass':
      return { ...counters, reject_streak: 0, gate_fail_streak: 0 }
  }
}

export interface CircuitState {
  counters: Counters
  /** 同一棒内已自动续跑次数（`nudge`） */
  nudgeCount: number
  /** 复述短轮已用次数 */
  restateRound: number
}

export type CircuitOutcome = { halt: true; reason: string } | { halt: false }

/**
 * 触顶判定：任一计数器达上限即挂起并人工介入（§9.3 R8）。
 *
 * 语义约定：**计数器是「已发生次数」**，上限 N 表示「允许 N 次」。
 *
 * 2026-12-14 起 `auto_restart` 已退役：模型的 verdict 里不再有 `RESTART`
 * （重开不可反悔，执行权只给用户 —— 见 `agents/decision.ts` 的 `PLANNER_VERDICTS`），
 * 这个计数器不会被任何路径自增，判定保留只为兼容既有配置与历史数据。
 * 现在真正兜住死循环的是 `reject_streak`：连续打回达上限就停下来问用户。
 *
 * 两个计数器的比较符不同，因为**自增时机不同**，不是笔误：
 * - `auto_restart` 在**判定之前**自增（`auditRound` 先 `nextCounters` 再 `evaluateCircuit`），
 *   所以用 `>`：`>=` 会让默认上限 1 在第一次 `RESTART` 当场挂起。
 * - `restate_round` 在**判定之后**自增（`inbound` 先过熔断检查、再进 RESTART 分支自增），
 *   所以用 `>=`：第 N 次复用之前就会挂起，正好允许 N 次。
 */
export function evaluateCircuit(
  state: CircuitState,
  limits: CircuitLimits = CIRCUIT_LIMITS,
): CircuitOutcome {
  const { counters } = state
  if (counters.auto_restart > limits.auto_restart) {
    return { halt: true, reason: `auto_restart 超过上限 ${limits.auto_restart} 次` }
  }
  if (counters.reject_streak >= limits.reject_streak) {
    return { halt: true, reason: `连续打回 ${limits.reject_streak} 次` }
  }
  if (counters.gate_fail_streak >= limits.gate_fail_streak) {
    return { halt: true, reason: `门禁连续失败 ${limits.gate_fail_streak} 次` }
  }
  if (state.nudgeCount >= limits.nudge_count) {
    return { halt: true, reason: `同一轮已自动续跑 ${limits.nudge_count} 次仍未收敛` }
  }
  if (state.restateRound >= limits.restate_round) {
    return { halt: true, reason: `复述轮已用尽（上限 ${limits.restate_round} 次）` }
  }
  return { halt: false }
}

/** `/reset` 只清这三个计数器 */
export function resetCounters(): Counters {
  return emptyCounters()
}

export type DeviationSituation = 1 | 2 | 3

export interface SituationInput {
  /** 用户明确说「不对」 */
  userComplains: boolean
  /** 本轮审计判决；undefined = 本轮还没审（没交接完） */
  auditVerdict?: Verdict
}

/**
 * 三情况分流（architecture.md §6.3.1）：
 *
 * - 1：用户觉得不对、审计**还没判** → `rewind`，同 sessionId
 * - 2：审计自己判出偏离 → `restart`，新 sessionId
 * - 3：审计判了 PASS（漏判）、用户觉得偏 → `restart`，新 sessionId
 *
 * 没偏离返回 `undefined`。
 */
export function classifySituation(input: SituationInput): DeviationSituation | undefined {
  const auditedDeviation =
    input.auditVerdict === 'REJECT' || input.auditVerdict === 'RESTART'

  if (auditedDeviation) return 2
  if (input.auditVerdict === undefined && input.userComplains) return 1
  if (input.userComplains) return 3
  return undefined
}
