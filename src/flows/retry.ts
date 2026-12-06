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

import type { InboundMessage } from '../domain/message.js'
import {
  RetryGate,
  parseRetryPayload,
  type RetryPayload,
} from '../domain/retry.js'
import { HarnessFailure, type FailureKind } from '../harness/failures.js'
import { continueTask, type InboundDeps } from './inbound.js'
import type { Notifier } from './notify.js'

/** 一次可重试失败：重放它需要的全部输入。 */
export interface RetryEntry {
  msg: InboundMessage
  text: string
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
  ): RetryEntry {
    const previous = this.entries.get(this.key(projectId, taskId))
    const entry: RetryEntry = { msg, text, attemptNo: (previous?.attemptNo ?? 0) + 1 }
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
    if (error instanceof HarnessFailure) {
      if (deps.retryRegistry.peek(input.projectId, taskId)) {
        await reportRetryableFailure(deps, {
          projectId: input.projectId,
          taskId,
          kind: error.kind,
          reason: error.message,
          ...(error.meta.role ? { role: error.meta.role } : {}),
        })
      } else {
        await tell(`重试仍然失败：${error.message}`)
      }
    }
    return 'retried'
  }
}
