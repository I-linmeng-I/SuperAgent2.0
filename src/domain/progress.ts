/**
 * 任务级进度快照的纯类型与机械上限（零 IO）。
 *
 * **为什么需要跨轮累积**：`status.json` 是工人在 worktree 里写的**每轮快照** ——
 * 工人每轮整体重写 `done` / `todos`，上一轮做完的事下一轮就没了。于是用户看到
 * 的卡片永远只有「这一轮还剩什么」，永远看不到「这个任务已经完成了什么」，
 * 也就没法判断任务是不是该结单了。
 *
 * 所以由代码把每轮的 `done` 累积到**任务级**的 `progress.json`（在
 * `data/projects/<pid>/<tid>/` 里，**worktree 之外**）：
 * - 不进 git ⇒ 不会被 `git add -A` 带进任务分支，也就不用登记进
 *   `ORCHESTRATION_FILE_NAMES`；
 * - 活到任务结束，结单时由 `settle` 删除。
 *
 * 累积条数超过 `mergeTrigger` 时，用一次**裸 HTTP**（OpenAI 兼容
 * `/chat/completions`，不走 agent / 会话 / 工具面）把旧的已完成条目合并同类项，
 * 压到 `mergedMax` 条以内。这只是「把几条中文压一压」，所以：
 * - 模型取 `project.json` 的**默认角色**（`models.router`）那一套 provider + model；
 * - **不传 reasoning / temperature** —— 纯格式化任务，开思考只会更贵更慢，
 *   还更容易把 JSON 写歪；
 * - 提示词**由我们自己写两句**，不借用任何角色（更不是 memory）的提示词。
 */

/** 任务级进度文件名（位于 `data/projects/<pid>/<tid>/`，不在 worktree 里） */
export const PROGRESS_FILE_NAME = 'progress.json'

export interface ProgressSnapshot {
  /** 已完成条目（跨轮累积；超限时已被合并压缩过） */
  done: string[]
  /** 仍未完成条目（取自最近一轮 `status.json` 的 `todos`） */
  todos: string[]
}

export const PROGRESS_LIMITS = {
  /** 累积已完成条目超过这个数就触发一次合并 */
  mergeTrigger: 20,
  /** 合并后保留的条数上限 */
  mergedMax: 5,
  /** 合并请求的超时（毫秒）；超时按失败处理，直接降级截断 */
  mergeTimeoutMs: 20_000,
} as const

/** 进度快照的初始值 */
export function emptyProgress(): ProgressSnapshot {
  return { done: [], todos: [] }
}
