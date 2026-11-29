/**
 * 任务级串行（docs/orchestration.md §11.1）。
 *
 * 同一 `taskId` 同一时刻只有一轮；不同任务真并行。
 * 同会话互斥由 `SessionHandle` 内部兜底，这里不叠加锁对象。
 */

export class TaskDirector {
  private readonly tails = new Map<string, Promise<unknown>>()
  private readonly depth = new Map<string, number>()

  /** 把 `fn` 排到该任务队列尾部；返回它自己的结果（前序失败不影响后续） */
  run<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    this.depth.set(taskId, (this.depth.get(taskId) ?? 0) + 1)

    const previous = this.tails.get(taskId) ?? Promise.resolve()
    const current = previous.then(
      () => fn(),
      () => fn(),
    )

    const decrement = (): void => {
      const next = (this.depth.get(taskId) ?? 1) - 1
      if (next <= 0) {
        this.depth.delete(taskId)
      } else {
        this.depth.set(taskId, next)
      }
    }

    // 先注册清理再返回：调用方 `await` 的后续微任务排在它之后，此时 busy 已归零
    const tail: Promise<void> = current.then(
      () => {
        decrement()
      },
      () => {
        decrement()
      },
    )
    this.tails.set(taskId, tail)
    void tail.then(() => {
      if (this.tails.get(taskId) === tail) this.tails.delete(taskId)
    })

    return current
  }

  isBusy(taskId: string): boolean {
    return (this.depth.get(taskId) ?? 0) > 0
  }
}
