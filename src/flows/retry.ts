/**
 * 可重试失败：登记、失败卡片、卡片回调（docs/test/harness-boundaries.md §二/§三）。
 *
 * 为什么需要：执行层失败（超时 / provider / 运行期）原先只发一条文字播报，
 * 用户只能手打一遍原话重来。这里把「那次失败对应的入站调用」记在内存里，
 * 用户点卡片上的「重试」就重放同一次入站处理，不必重打。
 *
 * 边界：
 * - 登记是**进程内**的（与 `RetryGate` 同一取舍）：重启后旧卡片点不动，回一句
 *   「已过期」，不猜、不恢复半截状态。
 * - 重试 = 重放**整条**入站处理（`continueTask`），不是只重发一次工人 prompt ——
 *   只重发工人那一棒会跳过审计、播报与结单，产出没人审。
 * - `abandon` 只放弃本次重试机会，**不结单**：任务还在，用户随时可以再发消息。
 */

import { plannerSessionKey } from '../agents/planner.js'
import type { InboundMessage } from '../domain/message.js'
import {
  RetryGate,
  parseRetryPayload,
  type RetryPayload,
} from '../domain/retry.js'
import { HarnessFailure, type FailureKind } from '../harness/failures.js'
import { continueTask, type InboundDeps } from './inbound.js'
import type { Notifier } from './notify.js'
import {
  auditRound,
  fallbackUncertainDecision,
  type AuditRoundInput,
  type AuditRoundResult,
} from './worker-report.js'

/** `planner` 审计失败后重试所需的上下文（不再重跑工人，只重跑本轮审计） */
export interface PlannerRetryContext {
  auditInput: AuditRoundInput
  /** `planner` 本轮出错前的最后一条有效 rewind 点（用于回退掉出错的 planner 输出） */
  plannerPrevEventId?: string
  /** 工人本棒对应的元信息，用于降级或审计通过后把状态写回章程 */
  workerTurnSeq: number
  workerCreatedAt: string
  currentAgent: string
  restateRounds: number
}

/** 一次可重试失败：重放它需要的全部输入。 */
export interface RetryEntry {
  msg: InboundMessage
  text: string
  /** 触发失败的角色（默认 worker；planner 走「abort + rewind + 重跑 planner → 再失败则降级人工介入」） */
  role?: 'worker' | 'planner'
  planner?: PlannerRetryContext
  /** 第几次失败，从 1 开始（同一任务连续失败递增） */
  attemptNo: number
}

/**
 * 可重试失败登记处（进程内）。
 *
 * 键用 `projectId/taskId`：同一任务同时只保留最近一次失败的入站输入。
 * 同一任务连续失败（重试后又失败）序号递增，旧卡片的 `retryKey` 随之失效。
 */
export class RetryRegistry {
  private readonly entries = new Map<string, RetryEntry>()

  private key(projectId: string, taskId: string): string {
    return `${projectId}/${taskId}`
  }

  /** 记一次失败；返回登记后的条目（含递增后的 `attemptNo`）。 */
  remember(
    projectId: string,
    taskId: string,
    msg: InboundMessage,
    text: string,
    extra?: { role?: 'worker' | 'planner'; planner?: PlannerRetryContext },
  ): RetryEntry {
    const previous = this.entries.get(this.key(projectId, taskId))
    const entry: RetryEntry = {
      msg,
      text,
      attemptNo: (previous?.attemptNo ?? 0) + 1,
      ...(extra?.role ? { role: extra.role } : {}),
      ...(extra?.planner ? { planner: extra.planner } : {}),
    }
    this.entries.set(this.key(projectId, taskId), entry)
    return entry
  }

  peek(projectId: string, taskId: string): RetryEntry | undefined {
    return this.entries.get(this.key(projectId, taskId))
  }

  clear(projectId: string, taskId: string): void {
    this.entries.delete(this.key(projectId, taskId))
  }
}

export interface RetryDeps {
  notify: Notifier
  retryRegistry: RetryRegistry
  retryGate: RetryGate
}

/**
 * 发失败卡片（带「重试 / 放弃」）。
 *
 * 只在**已经登记过**的失败上发：没有登记就没有可重放的东西，发一张点了没用的卡
 * 比不发还糟。投递失败只吞掉 —— 失败通知本身不能二次失败。
 */
export async function reportRetryableFailure(
  deps: Pick<RetryDeps, 'notify' | 'retryRegistry'>,
  input: {
    projectId: string
    taskId: string
    kind: FailureKind
    reason: string
    title?: string
    role?: string
  },
): Promise<void> {
  const entry = deps.retryRegistry.peek(input.projectId, input.taskId)
  if (!entry) return
  await deps.notify.sendFailureCard({
    projectId: input.projectId,
    taskId: input.taskId,
    title: input.title ?? `任务 ${input.taskId}`,
    kind: input.kind,
    reason: input.reason,
    attemptNo: entry.attemptNo,
    ...(input.role ? { role: input.role } : {}),
  })
}

export type RetryCardOutcome = 'retried' | 'abandoned' | 'ignored'

/**
 * 处理失败卡片上的「重试 / 放弃」。
 *
 * 幂等：同一 `retryKey` 第二次点击直接回一句提示；旧卡片（`attemptNo` 不匹配）
 * 一律拒绝，不让它复活已经推进的任务。
 */
export async function handleRetryCardAction(
  deps: InboundDeps & RetryDeps,
  input: { projectId: string; value: unknown; messageId: string },
): Promise<RetryCardOutcome> {
  const parsed = parseRetryPayload(input.value)
  if (!parsed.ok) return 'ignored'
  const payload: RetryPayload = parsed.payload
  const taskId = payload.taskId

  const tell = async (text: string): Promise<void> => {
    await deps.notify
      .sendText({
        projectId: input.projectId,
        taskId,
        sourceId: `retry-notice:${input.messageId}:${payload.action}`,
        text,
      })
      .catch(() => undefined)
  }

  const entry = deps.retryRegistry.peek(input.projectId, taskId)
  if (!entry) {
    await tell('这次失败已经处理过了，或任务已经往前走，不需要再重试。')
    return 'ignored'
  }

  if (payload.action === 'abandon') {
    deps.retryRegistry.clear(input.projectId, taskId)
    deps.retryGate.markHandled(payload)
    await tell('已放弃本次重试。要继续的话，直接在话题里发一句说明即可。')
    return 'abandoned'
  }

  const decision = deps.retryGate.decide(payload, entry.attemptNo)
  if (decision.kind === 'duplicate') {
    await tell('这次重试已经执行过了，不用重复点。')
    return 'ignored'
  }
  if (decision.kind === 'stale') {
    await tell('这张卡片已经过期（任务又往前走了一步）。请用最新那张卡片，或直接发消息。')
    return 'ignored'
  }

  deps.retryGate.markHandled(payload)
  // 先清登记：重放期间再次失败会由 `continueTask` 重新登记（序号 +1）
  deps.retryRegistry.clear(input.projectId, taskId)

  if (entry.role === 'planner' && entry.planner) {
    await retryPlannerAudit(deps, input.projectId, taskId, entry, entry.planner)
    return 'retried'
  }

  try {
    await continueTask(deps, entry.msg, taskId, entry.text, { recordUserTurn: false })
    return 'retried'
  } catch (error) {
    /*
     * 再失败：
     * - 工人轮次失败 → `continueTask` 已重新登记（`attemptNo` 递增），补一张新卡；
     * - 其它环节失败（读章程 / 审计异常）不会自动登记 —— 那种失败重放也大概率
     *   同样失败，只回一句文字，不让用户点了个寂寞。
     */
    const hasRegistered = Boolean(deps.retryRegistry.peek(input.projectId, taskId))
    if (hasRegistered) {
      const nextEntry = deps.retryRegistry.peek(input.projectId, taskId)
      await reportRetryableFailure(deps, {
        projectId: input.projectId,
        taskId,
        kind: error instanceof HarnessFailure ? error.kind : 'runtime',
        reason: error instanceof Error ? error.message : String(error),
        ...(nextEntry?.role ? { role: nextEntry.role } : {}),
        ...(error instanceof HarnessFailure && error.meta.role ? { role: error.meta.role } : {}),
      })
    } else if (error instanceof HarnessFailure) {
      await tell(`重试仍然失败：${error.message}`)
    }
    return 'retried'
  }
}

/**
 * 重试出错的 `planner` 审计轮：
 * 1. 先 `abort` 并把 `planner` 会话回退掉出错那一轮；
 * 2. 用同一份交接材料再跑一次 `auditRound`（内部自动走确定性剥离 + 裸 API 兜底）；
 * 3. 若依然失败，直接跳过 `planner`：按通用人工介入（`UNCERTAIN`）把工人原文完整发到话题并 `@用户`，
 *    并把任务阶段置为 `waiting_user`，保证用户永远不被格式报错卡死。
 */
async function retryPlannerAudit(
  deps: InboundDeps & RetryDeps,
  projectId: string,
  taskId: string,
  entry: RetryEntry,
  ctx: PlannerRetryContext,
): Promise<void> {
  const sessionKey = plannerSessionKey(projectId, taskId)
  // 先 abort 再回退掉出错的 planner 输出，避免错误 JSON 留在上下文里继续污染下一轮
  await deps.runtime.abort(sessionKey).catch(() => undefined)
  try {
    const points = await deps.runtime.listRewindPoints(projectId, sessionKey)
    const last = points.points[points.points.length - 1]
    if (last && last.eventId !== ctx.plannerPrevEventId) {
      await deps.runtime
        .rewind(projectId, sessionKey, last.eventId, 'conversation')
        .catch(() => undefined)
    }
  } catch {
    // 拿不到回退点也不阻塞重试
  }

  const snapshot = await deps.loadSnapshot(projectId, taskId)
  const auditDeps = {
    runtime: deps.runtime,
    transcript: deps.transcript,
    notify: deps.notify,
    loadSnapshot: deps.loadSnapshot,
    circuit: () => ({
      counters: snapshot.charter.counters,
      nudgeCount: 0,
      restateRound: ctx.restateRounds,
    }),
    ...(deps.runGate ? { runGate: deps.runGate } : {}),
    ...(deps.progress ? { progress: deps.progress } : {}),
    ...(deps.chatCompletion ? { chatCompletion: deps.chatCompletion } : {}),
  }

  let audit: AuditRoundResult
  try {
    audit = await auditRound(auditDeps, ctx.auditInput)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    console.warn(
      `[retry] planner 重试后仍失败，跳过 planner 直接输出工人内容并转人工 project=${projectId} task=${taskId}: ${reason}`,
    )
    audit = await auditRound(auditDeps, {
      ...ctx.auditInput,
      fallbackDecision: fallbackUncertainDecision(reason),
    })
  }

  const nextPhase = audit.decision.verdict === 'UNCERTAIN' ? 'waiting_user' : snapshot.charter.phase
  await deps.commitOps(projectId, taskId, [
    {
      op: 'merge',
      bucket: 'active-tasks',
      entry_key: taskId,
      body: snapshot.taskBody,
      extra: {
        ...snapshot.charter,
        counters: audit.counters,
        current_agent: audit.decision.to_agent ?? ctx.currentAgent,
        next_step: audit.decision.action,
        phase: nextPhase,
      },
      source_ref: {
        kind: 'task_turn',
        project_id: projectId,
        task_id: taskId,
        turn_seq: ctx.workerTurnSeq,
        ts: ctx.workerCreatedAt,
      },
    },
  ])

  // 若重试后 planner 成功给出了 PASS / REJECT 且还要往下流转，交回 continueTask 补跑后续轮次；
  // 人工介入（UNCERTAIN）或已播报完成则停在这里等用户回复。
  if (audit.decision.verdict === 'PASS' && !audit.decision.to_agent) {
    await deps.notify.askUser({
      projectId,
      taskId,
      userId: entry.msg.userId,
      ...(entry.msg.senderName ? { userName: entry.msg.senderName } : {}),
      text: '审计重试已通过。如需结单合并，请回复「合并」或发 `/force-settle`。',
    })
  }
}
