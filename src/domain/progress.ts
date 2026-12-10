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

export const PROGRESS_INJECT_LIMITS = {
  /** 每个任务注入的已完成条数（`progress.json` 常态已被压到 `mergedMax` 条内） */
  donePerTask: 5,
  /** 每个任务注入的待办条数 */
  todosPerTask: 6,
  /** 单个任务块的字数上限 */
  perTask: 300,
} as const

export interface TaskProgressForRouter {
  taskId: string
  title: string
  done: readonly string[]
  todos: readonly string[]
}

/**
 * 归属判定的进度段：任务清单 + 每个任务「已经干到哪了」。
 *
 * `router` 要判「这句话是不是在延续某个任务」，看标题是看不出来的 —— 真正能区分
 * 的只有各任务的已完成 / 待办。清单本身在记忆段的 `active-tasks` 里已有，这里
 * 补的是进展，顺带带上 `task_id` 让模型能把两者对上。
 *
 * 返回空串表示没有可注入内容（调用方据此整段不输出）。
 */
export function renderProgressForRouter(tasks: readonly TaskProgressForRouter[]): string {
  const lines: string[] = []
  for (const task of tasks) {
    // `done` 是跨轮累积，最近做的在末尾 —— 取尾部才是「现在在干什么」
    const done = task.done.slice(-PROGRESS_INJECT_LIMITS.donePerTask)
    const todos = task.todos.slice(0, PROGRESS_INJECT_LIMITS.todosPerTask)
    const block = [`- ${task.taskId} | ${task.title}`]
    if (done.length > 0) block.push(`  已完成：${done.join(' · ')}`)
    if (todos.length > 0) block.push(`  待办：${todos.join(' · ')}`)
    if (done.length === 0 && todos.length === 0) block.push('  （无进度记录）')
    const text = block.join('\n')
    const chars = [...text]
    lines.push(
      chars.length > PROGRESS_INJECT_LIMITS.perTask
        ? `${chars.slice(0, PROGRESS_INJECT_LIMITS.perTask).join('')}…`
        : text,
    )
  }
  return lines.join('\n')
}
