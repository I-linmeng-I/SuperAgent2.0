/**
 * 跨层错误基类与错误码。
 * 设计见 docs/framework.md §3「依赖规则」与 §4.2。
 *
 * 边界：纯类型，零 import、零 IO，任何层都可以引用它。
 *
 * 分层约定：
 * - 本文件只统一**形状**（类名、`code`、`cause`）。
 * - **报错文本由各自维护**：谁抛谁写自己的 message，不在这里集中。
 * - 各 harness 的失败分类与文案仍归各自所有（`harness/failures.ts`），不下沉。
 */

/**
 * 错误分类码。
 *
 * 分两类，互不混用：
 * - **上游/传输类**（`auth` / `timeout` / `aborted` / `connection` / `model-not-found`）
 *   由 `classifyError` 判定，决定是否重试。
 * - **调用方契约类**（`invalid-options` / `construction` / `permission-denied` /
 *   `lifecycle` / `runtime`）由抛出方直接给出，与 `HarnessFailure.kind` 一一对齐，
 *   上层按 `code` 与按 `kind` 分流得到同一结论。
 *
 * 对齐原因：`construction` / `permission-denied` / `lifecycle` 三类若共用
 * `invalid-options` / `connection`，上层的「参数写错了」与「工具被拒」会混为一谈，
 * 而三者的重试策略完全不同。
 */
export type HarnessErrorCode =
  | 'auth'
  | 'timeout'
  | 'aborted'
  | 'connection'
  | 'model-not-found'
  | 'invalid-options'
  | 'construction'
  | 'permission-denied'
  | 'lifecycle'
  | 'runtime'
  | 'unknown'

/** 跨层统一错误。所有跨层抛出都以本类型为准。 */
export class HarnessError extends Error {
  readonly code: HarnessErrorCode

  constructor(code: HarnessErrorCode, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'HarnessError'
    this.code = code
  }
}

/**
 * 「这次失败已经播报给用户」的约定标记。
 *
 * 业务层发过失败卡片 / 失败播报（都在任务话题里，带任务与场景）之后，底层兜底
 * 若再发一条，就变成重复播报 —— 而那条恰恰无从定位是哪句话。底层见到标记只
 * 记日志与状态，不再对用户说话。
 */
interface UserNotifiedError {
  userNotified?: true
}

export function markUserNotified<T>(error: T): T {
  if (error && typeof error === 'object') {
    try {
      ;(error as UserNotifiedError).userNotified = true
    } catch {
      // 冻结对象等极端情况：标记失败只退化为多播一条，不因此抛错
    }
  }
  return error
}

export function isUserNotified(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as UserNotifiedError).userNotified)
}
