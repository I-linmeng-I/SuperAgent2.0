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
import {
  ACTIVE_TASK_BODY_MAX_CHARS,
  type ActiveTaskExtra,
  type ConfirmedFact,
} from '../memory/index.js'
import type { RawTurnRecord } from '../session/transcript.js'
import { validateConfirmedFacts } from './charter.js'
import { buildHandoffPrompt } from './handoff.js'
import { toSingleLineText, toTaskTitle } from './lifecycle.js'
import type { AgentRuntimePort } from './ports.js'

export interface CharterExtractRequest {
  projectId: string
  taskId: string
  /** 当前章程渲染文本（`renderCharterText` 的产物），作为 `task_charter` 段投递 */
  charterText: string
  /** 本棒用户原话（逐字投递，作为 `new_turns` 的唯一来源） */
  userMessage: string
  /**
   * 本轮用户轮次编号（`raw_turns.turn_seq`）。
   *
   * 必须给：`validateConfirmedFacts` 硬校验 `source_turn` 命中一条真实的 **user** 轮次，
   * 而 `userMessage` 原文里没有任何轮次号 —— 不给的话模型只能猜，猜错就整次提炼被拒，
   * 而调用方是「失败也只降级」，于是 `confirmed_facts` 静默永不落盘。
   * 缺省时按 `listTurns` 里最后一条 user 轮次回填。
   */
  userTurnSeq?: number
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

/** 提炼结果：标题 / 当前目标摘要 + 可维护的 extra 字段（都不含 flow 独占字段） */
export interface CharterExtractResult {
  /** 任务主题明显切换时更新的展示标题（≤40 字单行） */
  title?: string
  /** `active-tasks` 条目正文：当前核心目标摘要（≤240 字单行，切题直接覆盖旧目标） */
  body?: string
  extra: Partial<Pick<ActiveTaskExtra, 'confirmed_facts' | 'non_goals' | 'deviation_patterns'>>
}

/** `update_charter` 的交接包：与审计包同一套拼装，只换附加指令 */
export function buildCharterExtractPrompt(input: CharterExtractRequest): string {
  const turnHint =
    input.userTurnSeq === undefined
      ? ''
      : `；本条用户消息是 #t${input.userTurnSeq} 轮，新增事实的 source_turn 填 ${input.userTurnSeq}（可省略，代码自动回填）`
  return buildHandoffPrompt({
    action: 'user',
    toAgent: 'planner',
    charterText: input.charterText,
    memoryText: '(无)',
    expectedOutput:
      'mode=update_charter：结合本会话上下文独立归纳本轮确立的核心目标（charter.body，≤240字单行，若用户切换目标直接覆盖旧目标，不拼历史流水账；主题明显切换时可选更新 charter.title ≤40字），并提炼用户轮次里的已确认事实与非目标，不改写工人产出、不审质量' +
      turnHint +
      '；existing_facts 已有的条款原样返回（被新目标推翻的改 status=superseded），不要因为本轮没提到就删掉',
    userMessage: input.userMessage,
    instruction: 'mode=update_charter',
    ...(input.roleBlock ? { roleBlock: input.roleBlock } : {}),
  })
}

/** 最后一条 `speaker_role = 'user'` 轮次的编号（没有则 undefined） */
function lastUserTurnSeq(turns: readonly RawTurnRecord[]): number | undefined {
  let latest: number | undefined
  for (const turn of turns) {
    if (turn.speakerRole !== 'user') continue
    if (latest === undefined || turn.turnSeq > latest) latest = turn.turnSeq
  }
  return latest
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
  const turns = deps.listTurns(request.projectId, request.taskId)
  const userTurnSeq = request.userTurnSeq ?? lastUserTurnSeq(turns)
  const result = await callPlanner(deps.runtime, {
    mode: 'update_charter',
    prompt: buildCharterExtractPrompt(
      userTurnSeq === undefined ? request : { ...request, userTurnSeq },
    ),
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
      // 模型省略 source_turn 时自动回填当轮用户轮次；显式填写的非法轮次仍交给 validateConfirmedFacts 拦截
      source_turn: fact.source_turn ?? userTurnSeq ?? 0,
      status: fact.status,
    }))
    const check = validateConfirmedFacts({
      facts,
      turns: [...turns],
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

  const title = update.title ? toTaskTitle(update.title) : ''
  const body = update.body ? toSingleLineText(update.body, ACTIVE_TASK_BODY_MAX_CHARS) : ''
  const hasExtra =
    extra.confirmed_facts !== undefined ||
    extra.non_goals !== undefined ||
    extra.deviation_patterns !== undefined

  if (!title && !body && !hasExtra) return undefined
  return {
    ...(title ? { title } : {}),
    ...(body ? { body } : {}),
    extra,
  }
}

/**
 * 合并章程增量：**只增不减**。
 *
 * 原先调用方直接 `{ ...snapshot.charter, ...extracted.extra }` —— 模型只要只返回
 * 本轮新增的条款（很常见），历史条款就被整段覆盖掉。这里按 `id` 合并：已存在的同 id
 * 条款用新值覆盖（改口 / 标 superseded），旧 id 全部保留。
 */
export function mergeCharterPatch(
  current: Pick<ActiveTaskExtra, 'confirmed_facts' | 'non_goals' | 'deviation_patterns'>,
  patch: CharterExtractResult['extra'],
): CharterExtractResult['extra'] {
  const out: CharterExtractResult['extra'] = { ...patch }

  if (patch.confirmed_facts !== undefined) {
    const byId = new Map<string, ConfirmedFact>()
    for (const fact of current.confirmed_facts) byId.set(fact.id, fact)
    for (const fact of patch.confirmed_facts) byId.set(fact.id, fact)
    out.confirmed_facts = [...byId.values()]
  }

  const union = (base: readonly string[], next: readonly string[]): string[] => {
    const seen = new Set(base.map((item) => item.trim()))
    const out = [...base]
    for (const item of next) {
      const key = item.trim()
      if (!key || seen.has(key)) continue
      seen.add(key)
      out.push(item)
    }
    return out
  }

  if (patch.non_goals !== undefined) {
    out.non_goals = union(current.non_goals, patch.non_goals)
  }
  if (patch.deviation_patterns !== undefined) {
    out.deviation_patterns = union(current.deviation_patterns, patch.deviation_patterns)
  }

  return out
}
