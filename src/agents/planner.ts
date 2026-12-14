/**
 * 任务包工头的业务壳（docs/framework.md §4.4、orchestration.md §6）。
 *
 * 只做三件事：把交接包交给执行层、带 schema 解析 JSON、把结果交回编排层。
 * **不判定语义、不拼交接包、不发消息。**
 */

import { ACTIVE_TASK_BODY_MAX_CHARS, TITLE_MAX_CHARS } from '../memory/types.js'
import { extractJsonCandidate } from '../harness/json-repair.js'
import type { StructuredOutputSchema } from '../harness/types.js'
import {
  DECISION_ACTIONS,
  GATE_TYPES,
  PLANNER_VERDICTS,
  VERDICTS,
  type CharterFactPatch,
  type CharterUpdate,
  type DecisionAction,
  type GateType,
  type TaskDecision,
  type Verdict,
  decisionParseError,
} from './decision.js'
import type { AgentRuntimePort } from './runtime.js'
import { enumValue, objectSchema, optionalStr, str, strArray } from './schema.js'

export type PlannerMode =
  | 'audit_worker'
  | 'locate_deviation'
  | 'audit_restate'

function parseFacts(value: unknown): CharterFactPatch[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) throw decisionParseError('"confirmed_facts" must be an array')
  return value.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw decisionParseError(`confirmed_facts[${index}] must be an object`)
    }
    const fact = raw as Record<string, unknown>
    const hasTurn = fact.source_turn !== undefined && fact.source_turn !== null
    return {
      id: str(fact.id, `confirmed_facts[${index}].id`, { maxChars: 16 }),
      text: str(fact.text, `confirmed_facts[${index}].text`, { maxChars: 300 }),
      ...(hasTurn ? { source_turn: Number(fact.source_turn) } : {}),
      status: enumValue(fact.status, `confirmed_facts[${index}].status`, [
        'active',
        'superseded',
      ] as const),
    }
  })
}

function parseCharter(value: unknown): CharterUpdate | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw decisionParseError('"charter" must be an object')
  }
  const charter = value as Record<string, unknown>
  const patch: CharterUpdate = {}
  const title = optionalStr(charter.title, 'charter.title', TITLE_MAX_CHARS)
  if (title) patch.title = title
  const body = optionalStr(charter.body, 'charter.body', ACTIVE_TASK_BODY_MAX_CHARS)
  if (body) patch.body = body
  const facts = parseFacts(charter.confirmed_facts)
  if (facts) patch.confirmed_facts = facts
  if (charter.non_goals !== undefined) patch.non_goals = strArray(charter.non_goals, 'charter.non_goals')
  const nextStep = optionalStr(charter.next_step, 'charter.next_step', 120)
  if (nextStep) patch.next_step = nextStep
  if (charter.deviation_patterns !== undefined) {
    patch.deviation_patterns = strArray(charter.deviation_patterns, 'charter.deviation_patterns')
  }
  return patch
}

/** 独立章程提炼 schema（`charter:<pid>/<tid>` 会话专用，不含审计字段） */
export const CHARTER_UPDATE_SCHEMA: StructuredOutputSchema<CharterUpdate> = objectSchema<CharterUpdate>({
  properties: {
    title: { type: ['string', 'null'], maxLength: TITLE_MAX_CHARS },
    body: { type: ['string', 'null'], maxLength: ACTIVE_TASK_BODY_MAX_CHARS },
    confirmed_facts: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', maxLength: 16 },
          text: { type: 'string', maxLength: 300 },
          source_turn: { type: ['integer', 'null'] },
          status: { type: 'string', enum: ['active', 'superseded'] },
        },
      },
    },
    non_goals: { type: 'array', items: { type: 'string' } },
    next_step: { type: ['string', 'null'], maxLength: 120 },
    deviation_patterns: { type: 'array', items: { type: 'string' } },
  },
  parse(value) {
    // 兼容少量模型仍把结果包在 `{ charter: {...} }` 里的情况，优先读顶层字段
    const inner =
      value.charter &&
      typeof value.charter === 'object' &&
      !Array.isArray(value.charter) &&
      value.title === undefined &&
      value.body === undefined &&
      value.confirmed_facts === undefined &&
      value.non_goals === undefined &&
      value.next_step === undefined &&
      value.deviation_patterns === undefined
        ? value.charter
        : value
    return parseCharter(inner) ?? {}
  },
})

/** 任务决策 schema（`responseSchema` 的第一道防线，§6.1） */
export const TASK_DECISION_SCHEMA: StructuredOutputSchema<TaskDecision> = objectSchema<TaskDecision>({
  properties: {
    verdict: { type: 'string', enum: [...PLANNER_VERDICTS] },
    action: { type: 'string', enum: [...DECISION_ACTIONS] },
    to_agent: { type: ['string', 'null'] },
    cited_fact_ids: { type: 'array', items: { type: 'string' } },
    reason: { type: 'string', maxLength: 80 },
    deviation_pattern: { type: ['string', 'null'], maxLength: 60 },
    rewind_event_id: { type: ['string', 'null'] },
    needs_restart: { type: ['boolean', 'null'] },
  },
  parse(value) {
    // 解析层仍接受 `RESTART`（系统内部流转、既有夹具与历史数据都在用）；
    // 约束模型**不要**产出它的地方在 schema 的 enum（`PLANNER_VERDICTS`）。
    const verdict = enumValue(value.verdict, 'verdict', VERDICTS) as Verdict
    const action: DecisionAction = enumValue(value.action, 'action', DECISION_ACTIONS)
    let toAgent: string | null = null
    if (value.to_agent !== undefined && value.to_agent !== null) {
      toAgent = str(value.to_agent, 'to_agent', { maxChars: 60 })
    }
    const cited = strArray(value.cited_fact_ids, 'cited_fact_ids')
    const reason = str(value.reason, 'reason', { maxChars: 80 })
    const deviation = optionalStr(value.deviation_pattern, 'deviation_pattern', 60)
    const rewindEventId = optionalStr(value.rewind_event_id, 'rewind_event_id', 200)

    return {
      verdict,
      action,
      to_agent: toAgent,
      cited_fact_ids: cited,
      reason,
      ...(deviation ? { deviation_pattern: deviation } : {}),
      ...(rewindEventId ? { rewind_event_id: rewindEventId } : {}),
      // 只认「真的建议重开」；模型写 null / false / 缺省都按不建。
      ...(value.needs_restart === true ? { needs_restart: true } : {}),
    }
  },
})

export interface PlannerCallInput {
  mode: PlannerMode
  /** 交接包全文（flows 已拼好，角色块在末尾） */
  prompt: string
  projectId: string
  taskId: string
  tools?: readonly string[]
  timeoutMs?: number
}

export interface PlannerCallResult {
  decision: TaskDecision
  raw: string
  sessionId: string
  entryEventId?: string
}

export interface CharterCallInput {
  /** 章程提炼交接包全文（flows 已拼好，角色块在末尾） */
  prompt: string
  projectId: string
  taskId: string
  tools?: readonly string[]
  timeoutMs?: number
}

export interface CharterCallResult {
  charter: CharterUpdate
  raw: string
  sessionId: string
  entryEventId?: string
}

export function plannerSessionKey(projectId: string, taskId: string): string {
  return `review:${projectId}/${taskId}`
}

/** 独立章程提炼会话键：与 `review:` 彻底隔离，避免审计轮次受章程输出惯性污染 */
export function charterSessionKey(projectId: string, taskId: string): string {
  return `charter:${projectId}/${taskId}`
}

/**
 * 调独立章程提炼会话一轮（共用 `planner` 档模型配置，但会话键与 schema 独立）。
 */
export async function callCharterUpdater(
  runtime: AgentRuntimePort,
  input: CharterCallInput,
): Promise<CharterCallResult> {
  const result = await runtime.run({
    role: 'planner',
    projectId: input.projectId,
    sessionKey: charterSessionKey(input.projectId, input.taskId),
    prompt: input.prompt,
    responseSchema: CHARTER_UPDATE_SCHEMA,
    ...(input.tools ? { tools: input.tools } : {}),
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
  })

  let charter: CharterUpdate
  try {
    charter = CHARTER_UPDATE_SCHEMA.parse(JSON.parse(extractJsonCandidate(result.text)) as unknown)
  } catch (error) {
    throw decisionParseError(error instanceof Error ? error.message : String(error))
  }

  return {
    charter,
    raw: result.text,
    sessionId: result.sessionId,
    ...(result.entryEventId ? { entryEventId: result.entryEventId } : {}),
  }
}

/**
 * 调 `planner` 一轮。
 *
 * `mode` 只是拼进 prompt 的指令（由 `handoff.ts` 负责），本函数不做语义分流；
 * 解析失败抛 `HarnessError('invalid-options')`，调用方据此走「重试 1 次 → R2」。
 */
export async function callPlanner(
  runtime: AgentRuntimePort,
  input: PlannerCallInput,
): Promise<PlannerCallResult> {
  const result = await runtime.run({
    role: 'planner',
    projectId: input.projectId,
    sessionKey: plannerSessionKey(input.projectId, input.taskId),
    prompt: input.prompt,
    responseSchema: TASK_DECISION_SCHEMA,
    ...(input.tools ? { tools: input.tools } : {}),
    // 不传 = 不设时限（与工人一致）；审计要读全量产出，不该被固定上限卡死
    ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
  })

  let decision: TaskDecision
  try {
    decision = TASK_DECISION_SCHEMA.parse(JSON.parse(extractJsonCandidate(result.text)) as unknown)
  } catch (error) {
    // 模型产出非 JSON 时必须是 HarnessError，否则上游的重试门禁
    // （`if (!(error instanceof HarnessError)) throw error`）会直接跳过重试与 R2 兜底。
    throw decisionParseError(error instanceof Error ? error.message : String(error))
  }

  return {
    decision,
    raw: result.text,
    sessionId: result.sessionId,
    ...(result.entryEventId ? { entryEventId: result.entryEventId } : {}),
  }
}
