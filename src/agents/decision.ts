/**
 * 决策联合类型与合法性校验（docs/framework.md §4.2、docs/orchestration.md §6 第 6 步）。
 *
 * 边界：纯类型与纯函数。不做 IO、不调 LLM、不发消息。
 * 「语义判定」由 LLM 出；本文件只核对**格式与引用是否真实存在**。
 */

import { HarnessError } from '../domain/errors.js'

export type Verdict = 'PASS' | 'REJECT' | 'UNCERTAIN' | 'RESTART'

/**
 * 模型能自己选的全部 verdict。
 *
 * **不含 `RESTART`**：重开会销毁工人会话、可能丢弃工作区改动，是这套系统里唯一
 * 不可反悔的动作 —— 用户点了 `/stop`、取消了结单、打回了返工，都还能再来一次，
 * 而重开过后旧上下文就没了。这类动作的执行权只在用户手里（飞书手打 `/reset`、
 * 面板上的「重开任务」），模型最多只能说「我觉得这活重开才解决得了」（`needs_restart`），
 * 由用户决定发不发指令。`Verdict` 里仍保留 `RESTART`，那是系统内部的流转状态，不是模型输出。
 */
export const PLANNER_VERDICTS: readonly Verdict[] = ['PASS', 'REJECT', 'UNCERTAIN']

/** 全量 verdict（含系统内部流转用的 `RESTART`） */
export const VERDICTS: readonly Verdict[] = ['PASS', 'REJECT', 'UNCERTAIN', 'RESTART']

/**
 * `action` 的受控词表。
 *
 * 它看着像给人看的描述，实际是**编排层的路由开关**：`flows/inbound.ts` 靠
 * `action === '结单' | '提议合并'` 判断这一轮是不是真的收尾（否则 `PASS + null`
 * 会被当成「漏判」拦回 `waiting_user`），还会写进章程的 `next_step` 交给下一棒。
 * 所以它必须是闭集 —— 自由文本一旦写进来，路由就只是碰运气。
 *
 * 生效点在 `agents/planner.ts` 的解析层，凡是把决策序列化成 JSON 再解析回来的
 * 都受它约束 —— 不只是真实 LLM 输出，测试夹具同样如此（夹具写了闭集外的字面量
 * 会被拒收，`flows/inbound.ts` 的 `auditRound` 随后重试会消费掉下一条决策，
 * 表现为流程静默错位而不是报错）。
 */
export const DECISION_ACTIONS = [
  '正常流转',
  '提议合并',
  '结单',
  '打回修改',
  '偏离重开',
  '人工介入',
  '复述通过',
] as const

export type DecisionAction = (typeof DECISION_ACTIONS)[number]

/** `reason` 硬上限（提示词要求 ≤50，代码在 80 处截断） */
export const REASON_MAX_CHARS = 80
/** `deviation_pattern` 硬上限 */
export const DEVIATION_PATTERN_MAX_CHARS = 60

/** 门禁类型闭集（orchestration.md §8.1） */
export type GateType = 'none' | 'file_exists' | 'command_pass' | 'git_diff'

export const GATE_TYPES: readonly GateType[] = [
  'none',
  'file_exists',
  'command_pass',
  'git_diff',
]

export interface CharterFactPatch {
  id: string
  text: string
  /** 首次确认该事实的用户轮次编号；模型可省略，由 `charter-sync` 自动回填当轮用户轮次 */
  source_turn?: number
  status: 'active' | 'superseded'
}

/** `update_charter` 模式的增量字段（未出现的字段 = 不改） */
export interface CharterUpdate {
  title?: string
  body?: string
  confirmed_facts?: CharterFactPatch[]
  non_goals?: string[]
  /** 不在里面：门禁类型由代码按实际解析到的 `gates.json` 反推（工人提出、代码校验） */
  next_step?: string
  deviation_patterns?: string[]
}

export interface TaskDecision {
  verdict: Verdict
  /** 动作的一句话描述（如「正常流转」「打回修改」） */
  action: string
  /** 下一棒角色名；转人工 / 结单为 null */
  to_agent: string | null
  /** `REJECT` 时必须非空，且每个 id 都命中章程 */
  cited_fact_ids: string[]
  reason: string
  deviation_pattern?: string
  /**
   * 模型的**建议**：这活重开才解决得了。
   *
   * 只是建议 —— 系统不会因此重开会话，只会发一张提醒卡，请用户自己发 `/reset`。
   * 原因见 `PLANNER_VERDICTS` 的注释：重开不可反悔，发不发指令由用户定。
   */
  needs_restart?: boolean
  /** 情况 1：`planner` 给出的回退点 */
  rewind_event_id?: string
  /** `update_charter` 模式 */
  charter?: CharterUpdate
}

export interface ProjectDecision {
  decision: 'attach' | 'create'
  /** `attach` 时必填 */
  task_id?: string
  /** `create` 时可选的任务标题 */
  title?: string
}

export function truncateChars(text: string, max: number): string {
  const chars = [...text]
  return chars.length <= max ? text : `${chars.slice(0, max).join('')}…`
}

export interface DecisionValidationInput {
  decision: TaskDecision
  /** workflow 里该角色的 `hands_off_to` 并集 */
  allowedAgents: readonly string[]
  /** 章程里可用于引用的条款 id（F* / NG* / H* / C*） */
  allowedFactIds: readonly string[]
}

export type DecisionValidation =
  | { ok: true; decision: TaskDecision }
  | { ok: false; reason: string }

/**
 * 校验一条审计决策。
 *
 * 只查三件事（语义不归这里）：
 * 1. `REJECT` 必须引用至少 1 条**真实存在**的条款；
 * 2. `PASS`/`REJECT`/`RESTART` 的 `to_agent` 必须在 workflow 允许的下一棒集合内；
 *
 * 另有一处不拒绝、只**归正**：`UNCERTAIN` 的 `to_agent` 一律钉成 `null`（见下）。
 */
export function validateTaskDecision(
  input: DecisionValidationInput,
): DecisionValidation {
  const d = input.decision
  const factIds = new Set(input.allowedFactIds)
  const agents = new Set(input.allowedAgents)

  if (d.action.trim() === '更新章程') {
    return { ok: false, reason: 'audit decision must not use action "更新章程"' }
  }

  if (d.verdict === 'REJECT') {
    if (d.cited_fact_ids.length === 0) {
      return { ok: false, reason: 'REJECT requires at least one cited_fact_id' }
    }
    const unknown = d.cited_fact_ids.filter((id) => !factIds.has(id))
    if (unknown.length > 0) {
      return { ok: false, reason: `cited_fact_ids not found in charter: ${unknown.join(', ')}` }
    }
  }

  if (d.verdict === 'PASS' || d.verdict === 'REJECT') {
    if (d.to_agent !== null && !agents.has(d.to_agent)) {
      return { ok: false, reason: `to_agent "${d.to_agent}" is not in workflow hands_off_to` }
    }
  }

  // `UNCERTAIN` 的语义是「我不知道用户怎么想」，那下一棒交给谁也不能替他定。
  // 模型偶尔写出 `UNCERTAIN + to_agent = 某角色`，从前按校验拒绝，代价是整轮白跑、
  // 用户只看到一条 `decision rejected`。`verdict` 已经把语义定死，`to_agent` 只是
  // 从属字段：钉成 `null` 比作废一轮更接近模型本意，也让后续交棒不会乱交给别人。
  const decision: TaskDecision =
    d.verdict === 'UNCERTAIN' && d.to_agent !== null ? { ...d, to_agent: null } : d

  if (d.verdict === 'RESTART') {
    if (!d.deviation_pattern || !d.deviation_pattern.trim()) {
      return { ok: false, reason: 'RESTART requires deviation_pattern' }
    }
    if (d.to_agent !== null && !agents.has(d.to_agent)) {
      return { ok: false, reason: `RESTART to_agent "${d.to_agent}" is not in workflow` }
    }
  }

  return {
    ok: true,
    decision: {
      ...decision,
      reason: truncateChars(decision.reason, REASON_MAX_CHARS),
      ...(decision.deviation_pattern
        ? { deviation_pattern: truncateChars(decision.deviation_pattern, DEVIATION_PATTERN_MAX_CHARS) }
        : {}),
    },
  }
}

/** 解析失败时统一抛出的错误（供 §9.3 R2 分流） */
export function decisionParseError(message: string): HarnessError {
  return new HarnessError('invalid-options', `decision parse failed: ${message}`)
}
