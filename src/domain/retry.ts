/**
 * 失败卡片的重试载荷与幂等门。
 * 设计见 docs/test/harness-boundaries.md §三。
 *
 * 边界：纯逻辑，不 import 飞书 SDK、不 import 执行层、不做 IO。
 * 重试动作本身（`resumeSession` 重发该轮 prompt）由调用方执行。
 */

/** 卡片按钮动作。 */
export type RetryAction = 'retry' | 'abandon'

/** 重试回调载荷，与 `src/lark/failure-card.ts` 的 `buildRetryPayload` 同形。 */
export interface RetryPayload {
  action: RetryAction
  taskId: string
  projectId: string
  /**
   * 幂等键：`<taskId>:<attemptNo>:<epochSeconds>`。
   * 同一键重复点击只执行一次。
   */
  retryKey: string
}

/** 解析结果。 */
export type RetryParseResult =
  | { ok: true; payload: RetryPayload }
  | { ok: false; reason: string }

const ACTIONS: readonly RetryAction[] = ['retry', 'abandon']

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * 解析卡片回调载荷。
 *
 * 只接受 `action` / `taskId` / `projectId` / `retryKey` 四个字段齐全且非空的记录。
 * 任一字段缺失或类型不对 → `{ ok: false, reason }`。
 */
export function parseRetryPayload(value: unknown): RetryParseResult {
  if (!isRecord(value)) {
    return { ok: false, reason: '回调载荷不是对象' }
  }

  const action = nonEmptyString(value.action)
  if (action === undefined) return { ok: false, reason: '缺少 action' }
  if (!ACTIONS.includes(action as RetryAction)) {
    return { ok: false, reason: `未知 action: ${action}` }
  }

  const taskId = nonEmptyString(value.taskId)
  if (taskId === undefined) return { ok: false, reason: '缺少 taskId' }

  const projectId = nonEmptyString(value.projectId)
  if (projectId === undefined) return { ok: false, reason: '缺少 projectId' }

  const retryKey = nonEmptyString(value.retryKey)
  if (retryKey === undefined) return { ok: false, reason: '缺少 retryKey' }

  return {
    ok: true,
    payload: { action: action as RetryAction, taskId, projectId, retryKey },
  }
}

/**
 * 从 `retryKey` 里取出尝试序号。
 *
 * 格式 `<taskId>:<attemptNo>:<epochSeconds>`，taskId 本身可能含 `:`，
 * 因此从右往左取最后两段。
 */
export function attemptNoOf(retryKey: string): number | undefined {
  const parts = retryKey.split(':')
  if (parts.length < 3) return undefined
  const raw = parts[parts.length - 2]
  if (raw === undefined) return undefined
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1) return undefined
  return n
}

/** 幂等判定结果。 */
export type RetryDecision =
  | { kind: 'accepted' }
  /** 同一 `retryKey` 已处理过。 */
  | { kind: 'duplicate'; retryKey: string }
  /** `retryKey` 的尝试序号与任务当前序号不匹配（旧卡片复活）。 */
  | { kind: 'stale'; expected: number; got: number | undefined }

/**
 * 重试幂等门（进程内）。
 *
 * 规则（docs/test/harness-boundaries.md §三「幂等规则」）：
 * 1. 同一 `retryKey` 重复点击只执行一次；第二次返回 `duplicate`。
 * 2. `retryKey` 的尝试序号与任务当前 `attemptNo` 不匹配 → `stale`。
 *
 * 只记「已处理过的键」，不记任务内容。进程重启后幂等窗口重置 —— 这是已知取舍：
 * 飞书按钮回调本身有重试，但跨进程的强幂等需要持久化，v0 不做。
 */
export class RetryGate {
  /** taskId → 已处理过的 retryKey 集合。 */
  private readonly handled = new Map<string, Set<string>>()

  /**
   * 判定一次重试请求是否应执行。
   *
   * @param payload 解析后的回调载荷
   * @param currentAttemptNo 任务当前尝试序号（从 1 开始）
   */
  decide(payload: RetryPayload, currentAttemptNo: number): RetryDecision {
    const seen = this.handled.get(payload.taskId)
    if (seen?.has(payload.retryKey)) {
      return { kind: 'duplicate', retryKey: payload.retryKey }
    }

    const got = attemptNoOf(payload.retryKey)
    if (got !== currentAttemptNo) {
      return { kind: 'stale', expected: currentAttemptNo, got }
    }

    return { kind: 'accepted' }
  }

  /** 记录一次已执行的重试。**只在 `decide` 返回 `accepted` 且动作真正执行后调用。** */
  markHandled(payload: RetryPayload): void {
    let set = this.handled.get(payload.taskId)
    if (set === undefined) {
      set = new Set<string>()
      this.handled.set(payload.taskId, set)
    }
    set.add(payload.retryKey)
  }

  /** 任务终结（成功 / 放弃）后清空其幂等记录。 */
  forget(taskId: string): void {
    this.handled.delete(taskId)
  }

  /** 当前已记录的任务数。测试用。 */
  get size(): number {
    return this.handled.size
  }
}

/** 给用户看的幂等提示文案。 */
export const RETRY_MESSAGES: Readonly<Record<RetryDecision['kind'], string>> = {
  accepted: '正在重试…',
  duplicate: '该重试已处理，请勿重复点击。',
  stale: '这张卡片已过期，任务已推进到新的尝试。',
}
