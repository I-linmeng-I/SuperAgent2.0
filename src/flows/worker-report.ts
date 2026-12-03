/**
 * 工人的一轮，以及「产出 → 门禁 → 审计 → 派发/打回/重开/找人」回路
 * （docs/orchestration.md §6 的 12 步）。
 *
 * 边界：不决定「该不该开任务」（inbound）、不改记忆 aside from `active-tasks` 的 flow 字段。
 */

import { HarnessError } from '../domain/errors.js'
import { callPlanner } from '../agents/planner.js'
import {
  runWorker,
  WORKER_NUDGE_LIMIT,
  WORKER_WATCHDOG_MAX_ELAPSED_MS,
  WORKER_WATCHDOG_MAX_IDENTICAL_TOOL_CALLS,
  WORKER_WATCHDOG_MAX_TOOL_CALLS,
  type WorkerNudgeEvent,
  type WorkerWatchdogLimits,
} from '../agents/worker.js'
import type { WatchdogReason } from '../harness/types.js'
import {
  validateTaskDecision,
  type TaskDecision,
} from '../agents/decision.js'
import type { ActiveTaskExtra } from '../memory/index.js'
import type { AnnounceDetail } from '../domain/gates.js'
import { buildHandoffPrompt } from './handoff.js'
import { nextCounters, evaluateCircuit, type CircuitState } from './circuit.js'
import {
  clip,
  formatHandoffMessage,
  formatWorkerBlock,
  formatWorkerLine,
  WORKER_SUMMARY_MAX,
  type Notifier,
} from './notify.js'
import { parseChecklist, type GateResultSummary, type GateRunInput, type Checklist } from './gate.js'
import { readChangesFile } from './changes-file.js'
import { readStatusFile } from './status-file.js'
import { recordProgress, type ChatCompletion, type ProgressStore } from './progress-file.js'
import { entryAgentOf, handoffTargets, type WorkflowRole } from './lifecycle.js'
import type { AgentRuntimePort, TranscriptPort } from './ports.js'
import type { WorkflowFallbackReason } from './workflow-resolve.js'
import { computeEffectKey } from './effect-key.js'

export interface TaskSnapshot {
  charter: ActiveTaskExtra
  taskTitle: string
  taskBody: string
  workflow: WorkflowRole[]
  /**
   * `workflow` 已被 `resolveWorkflow` 降级替换时的原因。
   *
   * 缺省 = 原样可用。审计 / 门禁 / 结单链路不因它改变，只是把定义换成通用默认。
   */
  workflowFallback?: readonly WorkflowFallbackReason[]
  /** planner 视角渲染好的注入文本 */
  memoryText: string
  /** worker 视角渲染好的注入文本（严格隔离 auditor-identity / trait / workflow） */
  workerMemoryText?: string
  checklist?: Checklist
  checklistMarkdown?: string
}

export interface WorkerRoundInput {
  projectId: string
  taskId: string
  worktreePath: string
  toAgent: string
  userMessage: string
  memoryText: string
  charterText: string
  expectedOutput: string
  roleBlock?: string
  tools?: readonly string[]
  timeoutMs?: number
  /** 看门狗阈值覆盖（缺省取 `orchestration.json`） */
  watchdog?: WorkerWatchdogLimits
  /** 棒内自动续跑上限覆盖（缺省取 `orchestration.json`） */
  nudgeLimit?: number
  /** 复述短轮：工具面收窄为只读（`spec.ts` 的 `RESTATE_READONLY_TOOLS`） */
  restate?: boolean
}

export interface WorkerRoundResult {
  text: string
  sessionId: string
  entryEventId?: string
  turnSeq: number
  /** 该轮的 `raw_turns.created_at`（L1 `sourceRef.ts` 必须与它逐字相等） */
  createdAt: string
  /** 本棒内自动续跑次数（§9.2） */
  nudgeCount: number
  /** 续跑到上限仍未收敛，上层应转 `UNCERTAIN` 并 `@用户` */
  stalled: boolean
}

/** 看门狗触发维度 → 人读原因（写进 `handoff_logs.reason`） */
function describeWatchdog(
  reason: WatchdogReason | undefined,
  limits: { maxElapsedMs: number; maxToolCalls: number; maxIdenticalToolCalls: number },
): string {
  switch (reason) {
    case 'elapsed':
      return `单轮超过 ${Math.round(limits.maxElapsedMs / 60_000)} 分钟`
    case 'tool-calls':
      return `单轮工具调用超过 ${limits.maxToolCalls} 次`
    case 'identical-tool-calls':
      return `同一工具同参数连续 ${limits.maxIdenticalToolCalls} 次原地重试`
    default:
      return '单轮超过看门狗阈值'
  }
}

/** 工人的一棒：拼包 → 跑 → 落 `raw_turns` */
export async function runWorkerRound(
  deps: { runtime: AgentRuntimePort; transcript: TranscriptPort },
  input: WorkerRoundInput,
): Promise<WorkerRoundResult> {
  const prompt = buildHandoffPrompt({
    action: 'user',
    toAgent: input.toAgent,
    charterText: input.charterText,
    memoryText: input.memoryText,
    expectedOutput: input.expectedOutput,
    userMessage: input.userMessage,
    ...(input.roleBlock ? { roleBlock: input.roleBlock } : {}),
  })

  // 续跑事件先收集，等 `runWorker` 返回拿到 sessionId 后再落流水（顺序不变）
  const nudgeEvents: WorkerNudgeEvent[] = []

  const watchdog = {
    maxElapsedMs: input.watchdog?.maxElapsedMs ?? WORKER_WATCHDOG_MAX_ELAPSED_MS,
    maxToolCalls: input.watchdog?.maxToolCalls ?? WORKER_WATCHDOG_MAX_TOOL_CALLS,
    maxIdenticalToolCalls:
      input.watchdog?.maxIdenticalToolCalls ?? WORKER_WATCHDOG_MAX_IDENTICAL_TOOL_CALLS,
  }
  const nudgeLimit = Math.max(0, input.nudgeLimit ?? WORKER_NUDGE_LIMIT)

  const result = await runWorker(deps.runtime, {
    projectId: input.projectId,
    taskId: input.taskId,
    prompt,
    ...(input.tools ? { tools: input.tools } : {}),
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.restate ? { restate: true } : {}),
    watchdog,
    nudgeLimit,
    onNudge: (event) => {
      nudgeEvents.push(event)
    },
  })

  // §9.2：自动续跑不发卡片，但必须在流水里留痕（`action = '自动续跑'`）。
  // 用 `PASS` 作为 verdict —— 续跑不是判决，只是「本轮没有结论」，靠 `action` 区分。
  for (const event of nudgeEvents) {
    deps.transcript.appendHandoff(input.projectId, input.taskId, {
      sessionId: result.sessionId,
      fromAgent: input.toAgent,
      toAgent: input.toAgent,
      verdict: 'PASS',
      action: '自动续跑',
      reason: `第 ${event.attempt}/${nudgeLimit} 次：${describeWatchdog(
        event.reason,
        watchdog,
      )}，已中止并向同一会话发「继续」`,
      sourceTurnSeq: null,
    })
  }

  const record = deps.transcript.appendTurn(input.projectId, input.taskId, {
    sessionId: result.sessionId,
    speakerRole: 'worker',
    workerName: input.toAgent,
    content: result.text,
  })

  // 本棒起点落库：`/stop` 用 `turn_seq` 重算同一个键取回事件 id 做 rewind。
  // engine 不伪造 id —— 拿不到 `entryEventId` 就不登记（§4.1 允许降级提示）。
  if (result.entryEventId !== undefined) {
    deps.transcript.recordEffect(input.projectId, input.taskId, {
      effectKey: computeEffectKey({
        projectId: input.projectId,
        taskId: input.taskId,
        step: 'rewind-point',
        sourceId: String(record.turnSeq),
        ordinal: 0,
      }),
      kind: 'rewind-point',
      payload: {
        eventId: result.entryEventId,
        sessionId: result.sessionId,
        sessionKey: `worker:${input.projectId}/${input.taskId}`,
        turnSeq: record.turnSeq,
      },
    })
  }

  return {
    text: result.text,
    sessionId: result.sessionId,
    ...(result.entryEventId ? { entryEventId: result.entryEventId } : {}),
    turnSeq: record.turnSeq,
    createdAt: record.createdAt,
    nudgeCount: result.nudgeCount,
    stalled: result.stalled,
  }
}

export interface AuditRoundInput {
  projectId: string
  taskId: string
  /** 门禁命令的 cwd（工人 worktree） */
  worktreePath: string
  /** 本棒输入类型：工人产出 / 用户回话 */
  action: 'worker' | 'user' | 'reject'
  /**
   * planner 审计模式：常规审工人产出 / 审复述短轮。
   *
   * 缺省 `audit_worker`；复述轮传 `audit_restate`，`instruction` 与 `callPlanner` 同步。
   */
  mode?: 'audit_worker' | 'audit_restate'
  /** 本任务已用掉的复述轮次数（熔断判定用） */
  restateRound?: number
  fromAgent?: string
  /** 被审的角色（`fromAgent` 没有时为当前角色） */
  toAgent: string
  workerOutput?: string
  userMessage?: string
  /**
   * 兼容字段（仅测试/旧调用方用）。
   *
   * **不再用于播报去重**：去重键必须来自 `handoff_logs` 自增主键，
   * 否则同一 inbound 内的第 N 棒与下一条消息的第 N 棒会算成同一个键、
   * 第二条播报被静默吞掉（2026-11-30 实测）。
   */
  handoffSeq?: number
  roleBlock?: string
  tools?: readonly string[]
  timeoutMs?: number
  /** 播报详细度：`compact` 只发工人行 + 判定词（仍每棒都发） */
  detail?: AnnounceDetail
  /**
   * 转人工（`UNCERTAIN`）时要 `@` 的用户。
   *
   * 提供时把 `@` 合并进交接消息本身，**不再**另发一条「需你确认：…」——
   * 两条内容重复，且用户会被连续 @ 两次。
   */
  askUser?: { userId: string; userName?: string }
}

export interface AuditRoundDeps {
  runtime: AgentRuntimePort
  transcript: TranscriptPort
  notify: Notifier
  loadSnapshot: (projectId: string, taskId: string) => Promise<TaskSnapshot>
  /** 提供则跑门禁；否则按「无门禁」处理 */
  runGate?: (input: GateRunInput) => Promise<{ summary: GateResultSummary; tampered: boolean }>
  /** `checklist.md` 原文读取（供门禁） */
  readChecklist?: (projectId: string, taskId: string) => Promise<string | undefined>
  /** 任务级进度存取（`progress.json`）；不提供则不累积，卡片只显本轮待办 */
  progress?: ProgressStore
  /** 裸 HTTP 补全（合并已完成条目用）；不提供则超限时直接截断 */
  chatCompletion?: ChatCompletion
  circuit: (projectId: string, taskId: string) => CircuitState
}

export interface AuditRoundResult {
  decision: TaskDecision
  summary: GateResultSummary
  halted: boolean
  /** 落库用的流水条目 */
  handoffSeq: number
  counters: CircuitState['counters']
}

/** 章程 → 注入文本（`planner` / `worker` 共用同一渲染，避免两套口径） */
export function renderCharterText(snapshot: TaskSnapshot): string {
  const c = snapshot.charter
  const facts = c.confirmed_facts
    .filter((fact) => fact.status === 'active')
    .map((fact) => `${fact.id}: ${fact.text}（来源 #t${fact.source_turn}）`)
  const lines = [
    `任务：${snapshot.taskTitle}`,
    `目标：${snapshot.taskBody}`,
    `阶段：${c.phase} · 当前角色：${c.current_agent || '(未定)'}`,
    `已确认事实：${facts.length > 0 ? facts.join('；') : '(无)'}`,
    `非目标：${c.non_goals.length > 0 ? c.non_goals.join('；') : '(无)'}`,
    `下一棒：${c.next_step || '(未定)'}`,
    `偏离模式：${c.deviation_patterns.length > 0 ? c.deviation_patterns.join('；') : '(无)'}`,
  ]
  return lines.join('\n')
}

/** 从渲染给 planner 的记忆文本中提取硬约束/红线的 entryKey（允许 REJECT 在 cited_fact_ids 中引用） */
function extractHardMemoryIds(memoryText: string): string[] {
  const ids: string[] = []
  const re = /^- \[(?:hard|redline)\]\s*\(([^)\s]+)\)/gm
  let match: RegExpExecArray | null
  while ((match = re.exec(memoryText)) !== null) {
    if (match[1]) ids.push(match[1])
  }
  return ids
}

/** 按当前角色、审计模式与 verdict 计算合法的下一棒角色集合 */
function allowedAgentsForVerdict(
  workflow: readonly WorkflowRole[],
  currentRole: string,
  verdict: TaskDecision['verdict'],
  mode: AuditRoundInput['mode'] = 'audit_worker',
): string[] {
  if (verdict === 'RESTART' || mode === 'audit_restate') {
    const entry = entryAgentOf(workflow)
    return entry ? [entry] : handoffTargets(workflow)
  }
  const role = workflow.find((item) => item.role === currentRole)
  if (!role) return handoffTargets(workflow)
  if (verdict === 'REJECT') {
    // 打回修改：允许退回当前角色重做，或退回已定义的上游/交接目标
    return [...new Set([role.role, ...role.handsOffTo, ...workflow.filter((r) => r.handsOffTo.includes(role.role)).map((r) => r.role)])]
  }
  // PASS：只允许按当前角色的 hands_off_to 流转（null 表示结单，由 validateTaskDecision 单独放行）
  return [...role.handsOffTo]
}

/** 审计一轮：拼包 → planner → 校验 → 门禁 → 熔断 → 落流水 → 播报 */
export async function auditRound(
  deps: AuditRoundDeps,
  input: AuditRoundInput,
): Promise<AuditRoundResult> {
  const snapshot = await deps.loadSnapshot(input.projectId, input.taskId)
  const charterText = renderCharterText(snapshot)

  let gate: GateResultSummary = { status: 'none', passedKinds: [] }
  let tampered = false
  let activeChecklist: Checklist | undefined = snapshot.checklist
  const checklistRaw = await deps.readChecklist?.(input.projectId, input.taskId)
  if (checklistRaw) {
    activeChecklist = snapshot.checklist ?? parseChecklist(checklistRaw)
  }
  if (deps.runGate && activeChecklist) {
    const gateResult = await deps.runGate({
      checklist: activeChecklist,
      worktreePath: input.worktreePath,
      ...(snapshot.charter.web_port !== undefined ? { port: snapshot.charter.web_port } : {}),
    })
    gate = gateResult.summary
    tampered = gateResult.tampered
  }

  if (tampered) {
    // R4：清单被改，直接转人工，不再请模型审
    const decision: TaskDecision = {
      verdict: 'UNCERTAIN',
      action: '清单被改动',
      to_agent: null,
      cited_fact_ids: [],
      reason: 'checklist.md 哈希不符，已停在当前状态',
    }
    const tamperedHandoff = await deps.transcript.appendHandoff(input.projectId, input.taskId, {
      sessionId: snapshot.charter.worker_session_id,
      fromAgent: input.fromAgent ?? null,
      toAgent: null,
      verdict: 'UNCERTAIN',
      action: decision.action,
      reason: decision.reason,
      gateResult: gate as unknown as Record<string, unknown>,
      sourceTurnSeq: null,
    })
    return {
      decision,
      summary: gate,
      halted: true,
      handoffSeq: tamperedHandoff.handoffSeq,
      counters: snapshot.charter.counters,
    }
  }

  const mode = input.mode ?? 'audit_worker'

  const prompt = buildHandoffPrompt({
    action: input.action === 'worker' ? 'normal' : 'user',
    fromAgent: input.fromAgent ?? null,
    toAgent: input.toAgent,
    charterText,
    memoryText: snapshot.memoryText,
    expectedOutput: snapshot.workflow.find((role) => role.role === input.toAgent)?.expectedOutput ?? '',
    // 两段**都**传（可并存）：审计必须同时看到用户原话与工人产出。
    // 只传工人产出时，用户说「这就算完成了」planner 看不见，只能判「空转 → UNCERTAIN」。
    ...(input.userMessage !== undefined ? { userMessage: input.userMessage } : {}),
    ...(input.workerOutput !== undefined ? { workerOutput: input.workerOutput } : {}),
    instruction: `mode=${mode}${gate.status === 'none' ? '' : `；gate_result=${gate.status}`}`,
    ...(input.roleBlock ? { roleBlock: input.roleBlock } : {}),
  })

  const call = async (): Promise<TaskDecision> => {
    const result = await callPlanner(deps.runtime, {
      mode,
      prompt,
      projectId: input.projectId,
      taskId: input.taskId,
      ...(input.tools ? { tools: input.tools } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    })
    return result.decision
  }

  let decision: TaskDecision
  try {
    decision = await call()
  } catch (error) {
    if (!(error instanceof HarnessError)) throw error
    // 非法 JSON：带错重试 1 次，仍失败由调用方转 R2
    decision = await call()
  }

  const currentRole = input.fromAgent ?? input.toAgent
  const allowedAgents = allowedAgentsForVerdict(snapshot.workflow, currentRole, decision.verdict, mode)

  const checklistGateIds = activeChecklist
    ? activeChecklist.gates.filter((g) => g.type !== 'none').map((g) => g.id)
    : []
  const hardMemoryIds = extractHardMemoryIds(snapshot.memoryText)

  const validated = validateTaskDecision({
    decision,
    allowedAgents,
    allowedFactIds: [
      ...snapshot.charter.confirmed_facts
        .filter((fact) => fact.status === 'active')
        .map((fact) => fact.id),
      ...snapshot.charter.non_goals.map((_, index) => `NG${index + 1}`),
      ...checklistGateIds,
      ...hardMemoryIds,
    ],
  })
  if (!validated.ok) {
    throw new HarnessError('invalid-options', `decision rejected: ${validated.reason}`)
  }
  decision = validated.decision

  // 熔断：先推进计数器，再判定是否触顶
  const event =
    decision.verdict === 'RESTART'
      ? 'restart'
      : decision.verdict === 'REJECT'
        ? 'reject'
        : gate.status === 'fail'
          ? 'gate-fail'
          : 'pass'
  const counters = nextCounters(snapshot.charter.counters, event)
  const circuit = evaluateCircuit({
    counters,
    nudgeCount: 0,
    restateRound: input.restateRound ?? 0,
  })

  // 播报去重键**必须**用落库返回的自增序号：用 inbound 内的循环计数会让
  // 「上一条消息的第 1 棒」与「这一条消息的第 1 棒」算成同一个 key，第二条被吞。
  const handoff = await deps.transcript.appendHandoff(input.projectId, input.taskId, {
    sessionId: snapshot.charter.worker_session_id,
    fromAgent: input.fromAgent ?? null,
    toAgent: decision.to_agent,
    verdict: decision.verdict,
    action: decision.action,
    reason: decision.reason,
    deviationPattern: decision.deviation_pattern ?? null,
    gateResult: gate as unknown as Record<string, unknown>,
    sourceTurnSeq: null,
  })

  const workerLine = formatWorkerLine({
    agent: input.fromAgent ?? input.toAgent,
    nextAgent: decision.to_agent ?? '用户',
    summary: input.workerOutput ? clipSummary(input.workerOutput) : '已处理你的回复',
  })

  // `full` 档必须发工人原文：用户要靠它判断审计判得对不对，一句 60 字摘要做不到；
  // `compact` 档才退回一行摘要。转人工（`UNCERTAIN`）时 `@` 也合进这一条，不另发。
  const workerBlock =
    input.workerOutput
      ? formatWorkerBlock({
          agent: input.fromAgent ?? input.toAgent,
          text: input.workerOutput,
          ...(input.detail === 'compact' ? { max: WORKER_SUMMARY_MAX } : {}),
        })
      : undefined

  // `changes.json` 是工人**显式声明**的「每个文件改了什么」。合并卡一直在用它，
  // 播报卡却只靠从工人正文正则抽 —— 于是同一份数据在两张卡上不一致（播报卡裸文件名）。
  // 这里读一次，两卡同源；文件不存在或格式坏掉时 `readChangesFile` 不抛，退回正则兜底。
  const changes = await readChangesFile(input.worktreePath)

  // 待办 / 风险同样走结构化文件：工人只填字符串数组，前缀、空值、位置全由代码渲染。
  // 工人没写就是空数组 → 卡片渲染成「无」，与「没想起来写」区分开的是建单时那份空文件。
  const status = await readStatusFile(input.worktreePath)

  // 已完成的条目由代码跨轮累积到任务级 `progress.json`（worktree 外）：
  // 工人每轮只报「这一棒做完了什么」，累积起来用户才看得到任务的全貌。
  // 累积失败/超限合并失败都不阻塞播报 —— 最差是历史少几条。
  let done: readonly string[] = []
  if (deps.progress) {
    const recorded = await recordProgress({
      store: deps.progress,
      projectId: input.projectId,
      taskId: input.taskId,
      roundDone: status.done,
      roundTodos: status.todos,
      ...(deps.chatCompletion === undefined ? {} : { chat: deps.chatCompletion }),
    })
    done = recorded.snapshot.done
  }

  await deps.notify.sendHandoff({
    projectId: input.projectId,
    taskId: input.taskId,
    handoffSeq: handoff.handoffSeq,
    text: formatHandoffMessage({
      workerLine,
      decision,
      entryAgent: entryAgentOf(snapshot.workflow),
      gate,
      ...(input.detail === undefined ? {} : { detail: input.detail }),
      ...(workerBlock === undefined ? {} : { workerBlock }),
      ...(changes.summaries.size > 0 ? { fileSummaries: changes.summaries } : {}),
      ...(done.length > 0 ? { done } : {}),
      todos: status.todos,
      risks: status.risks,
    }),
    ...(decision.verdict === 'UNCERTAIN' && input.askUser ? { mention: input.askUser } : {}),
  })

  return { decision, summary: gate, halted: circuit.halt, handoffSeq: handoff.handoffSeq, counters }
}

function clipSummary(text: string): string {
  const firstLine = text.split('\n').find((line) => line.trim()) ?? text
  return firstLine.trim()
}
