/**
 * 任务章程「可维护字段」的提炼（docs/memory.md §6.1.1、docs/test/audit-handoff.md §CHTR-*）。
 *
 * 为什么必须有这一环（2026-11-30 实测）：`planner` 的 `REJECT` 要求 `cited_fact_ids`
 * 命中真实条款，`PASS` 要求「所有 active 事实都有证据」。而这条链路原先只有定义没有调用方
 * （`callPlanner` 的 `mode` 恒为 `audit_worker`），章程 `confirmed_facts` 永远为空 ——
 * 审计既引不出条款、又觉得「没有用户确认的佐证」，于是每轮都只能判 `UNCERTAIN`，
 * 任务（尤其初始化任务）永远结不了单。
 *
 * 边界：**只产出 planner 可维护的字段**（事实 / 非目标 / 偏离模式 / 条目正文），
 * 绝不碰 `flows/` 独占字段（`phase` / `counters` / `current_agent` / `gate_types` /
 * `next_step` / `current_agent`）。语义由 planner 出，来源与格式由本文件校验：
 * `confirmed_facts` 的 `source_turn` 必须指向一条真实存在的 **user** 轮次
 * （防记忆投毒，见 memory.md §6.1.1）。
 */

import { callPlanner } from '../agents/planner.js'
import { HarnessError } from '../domain/errors.js'
import type { ActiveTaskExtra, ConfirmedFact } from '../memory/index.js'
import type { RawTurnRecord } from '../session/transcript.js'
import { validateConfirmedFacts } from './charter.js'
import { buildHandoffPrompt } from './handoff.js'
import type { AgentRuntimePort } from './ports.js'

export interface CharterExtractRequest {
  projectId: string
  taskId: string
  /** 当前章程渲染文本（`renderCharterText` 的产物），作为 `task_charter` 段投递 */
  charterText: string
  /** 本棒用户原话（逐字投递，作为 `new_turns` 的唯一来源） */
  userMessage: string
  roleBlock?: string
  tools?: readonly string[]
  timeoutMs?: number
}

export interface CharterExtractDeps {
  runtime: AgentRuntimePort
  /**
   * 只读轮次视图（生产接 `TaskTranscriptStore.listTurns`）。
   *
   * **必需的**：没有它就无法核验 `source_turn` 是不是真的 user 轮次，
   * 而这正是「工人自述不得成为已确认事实」的唯一机械保证。
   */
  listTurns: (projectId: string, taskId: string) => readonly RawTurnRecord[]
}

/** 提炼结果：条目正文 + 可维护的 extra 字段（都不含 flow 独占字段） */
export interface CharterExtractResult {
  /** `active-tasks` 条目正文（≤200 字，由 `memory/apply.ts` 再校验） */
  body?: string
  extra: Partial<Pick<ActiveTaskExtra, 'confirmed_facts' | 'non_goals' | 'deviation_patterns'>>
}

/** `update_charter` 的交接包：与审计包同一套拼装，只换附加指令 */
export function buildCharterExtractPrompt(input: CharterExtractRequest): string {
  return buildHandoffPrompt({
    action: 'user',
    toAgent: 'planner',
    charterText: input.charterText,
    memoryText: '(无)',
    expectedOutput:
      'mode=update_charter：只提炼用户轮次里的已确认事实与非目标，不改写工人产出、不审质量',
    userMessage: input.userMessage,
    instruction: 'mode=update_charter',
    ...(input.roleBlock ? { roleBlock: input.roleBlock } : {}),
  })
}

/**
 * 提炼一次章程增量。
 *
 * 返回 `undefined` = 无事可写（模型没给 `charter`，或增量全为空）—— 调用方据此跳过写库。
 * **抛 `HarnessError`** = 提炼结果不合规（事实来源不实、JSON 解析失败）；调用方按 R7
 * 降级（只记日志、任务照常推进），不要把章程写成半成品。
 */
export async function extractCharterUpdate(
  deps: CharterExtractDeps,
  request: CharterExtractRequest,
): Promise<CharterExtractResult | undefined> {
  const result = await callPlanner(deps.runtime, {
    mode: 'update_charter',
    prompt: buildCharterExtractPrompt(request),
    projectId: request.projectId,
    taskId: request.taskId,
    ...(request.tools ? { tools: request.tools } : {}),
    ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
  })

  const update = result.decision.charter
  if (!update) return undefined

  const extra: CharterExtractResult['extra'] = {}

  if (update.confirmed_facts !== undefined) {
    const facts: ConfirmedFact[] = update.confirmed_facts.map((fact) => ({
      id: fact.id,
      text: fact.text,
      source_turn: fact.source_turn,
      status: fact.status,
    }))
    const check = validateConfirmedFacts({
      facts,
      turns: [...deps.listTurns(request.projectId, request.taskId)],
    })
    if (!check.ok) {
      throw new HarnessError('invalid-options', `charter facts rejected: ${check.reason}`)
    }
    extra.confirmed_facts = facts
  }

  if (update.non_goals !== undefined) extra.non_goals = update.non_goals
  if (update.deviation_patterns !== undefined) {
    extra.deviation_patterns = update.deviation_patterns
  }

  const body = update.body?.trim()
  const hasExtra =
    extra.confirmed_facts !== undefined ||
    extra.non_goals !== undefined ||
    extra.deviation_patterns !== undefined

  if (!body && !hasExtra) return undefined
  return {
    ...(body ? { body: body.slice(0, 200) } : {}),
    extra,
  }
}
