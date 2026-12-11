/**
 * 偏离处置（docs/orchestration.md §7.2、docs/architecture.md §6.3.1）。
 *
 * 三情况分流：
 * - 情况 1：用户说不对、审计未判 → 对**现有**任务会话 `rewind`，不换 sessionId。
 * - 情况 2/3：审计判偏离 → `restart()` 换新 sessionId，只注入 `deviation_pattern`。
 * - 复述短轮：重开后第一轮工人只输出「目标 + 避坑点」，工具面收窄为只读。
 *
 * 边界：纯函数，零 IO；不调 rewind、不建会话 —— 那些由 `flows/` 按本文件的分流结论执行。
 */

import type { RewindPoints } from '../harness/types.js'

export type CaseOneResolution =
  | { kind: 'rewind'; eventId: string }
  | { kind: 'ask_user'; reason: string }

/**
 * 情况 1 的回退点选择。
 *
 * 顺序：`planner` 给的 `rewind_event_id` → 上一棒 handoff 的 `entryEventId` → 转人工。
 * **绝不在回退点列表之外自造事件 id**（§7.2：编排层不猜事件 id）。
 */
export function resolveCaseOneRewind(input: {
  plannerEventId?: string | null
  fallbackEventId?: string | null
  points: RewindPoints
}): CaseOneResolution {
  const available = new Set(input.points.points.map((point) => point.eventId))

  if (input.plannerEventId && available.has(input.plannerEventId)) {
    return { kind: 'rewind', eventId: input.plannerEventId }
  }
  if (input.fallbackEventId && available.has(input.fallbackEventId)) {
    return { kind: 'rewind', eventId: input.fallbackEventId }
  }

  if (input.points.unavailableReason) {
    return {
      kind: 'ask_user',
      reason: `回退点不可用（${input.points.unavailableReason}），无法自动回退`,
    }
  }
  return {
    kind: 'ask_user',
    reason: '审计给出的回退点不在可回退列表内，且上一棒起点也不可用',
  }
}

/**
 * 重开首轮交接包（情况 2/3）。
 *
 * 只含偏离模式与入口角色，**不带旧历史、不带旧工人产出** —— 这正是 RESTART 与
 * `rewind` 的分工：前者换一条干净会话，后者丢弃后缀。
 *
 * 但「为什么判偏离」必须带上：新会话是白纸，光知道偏离模式名，重开的工人只能靠猜
 * 来避坑，往往会照着同一个模式再犯一次。
 */
export function buildRestartPrompt(input: {
  deviationPattern: string
  /** planner 对这次偏离的说法 */
  deviationReason?: string
  entryAgent: string
  /** 工作区已回退到被中止那棒开始前（由 git 快照还原） */
  workspaceReset?: boolean
}): string {
  const pattern = input.deviationPattern.trim()
  const reason = input.deviationReason?.trim() ?? ''
  return [
    '[重开上下文]',
    `上次偏离：${pattern}`,
    ...(reason ? [`planner 的交接说明：${reason}`] : []),
    `从入口角色 ${input.entryAgent} 重新开始。`,
    ...(input.workspaceReset
      ? ['被判偏离那一棒的文件改动已撤销，工作区已回退到它开始前的状态。']
      : []),
    '本轮只输出 3–5 行「本轮目标 + 避坑点」即停，不动手修改或执行。',
  ].join('\n')
}

export type RestateOutcome = { kind: 'proceed' } | { kind: 'ask_user'; reason: string }

/**
 * 复述短轮的处置：只有 `PASS` 才进执行轮。
 *
 * 复述仍偏离、或审计拿不准 → 直接转人工，**不消耗一轮执行**（§7.2）。
 */
export function resolveRestateVerdict(
  verdict: 'PASS' | 'REJECT' | 'UNCERTAIN' | 'RESTART',
): RestateOutcome {
  if (verdict === 'PASS') return { kind: 'proceed' }
  return {
    kind: 'ask_user',
    reason: `复述未通过（${verdict}），已中断，未进入执行轮`,
  }
}
