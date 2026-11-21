/**
 * (bot, chatId, topicId?) → Coordinates（docs/framework.md §4.3）。
 *
 * 边界：不读记忆、不建任务、不调 LLM。
 * 话题 → 任务的映射由 flows 在新建任务时登记，这里只做查表。
 *
 * 不做群白名单：bot 在哪个群被 @，就在哪个群干活。chatId 只是投递地址。
 */

import type { Coordinates, Project, Task } from '../domain/coordinates.js'

/** 话题 → 任务的内存索引。flows 新建任务时 register，任务收口时 remove。 */
export class TopicRegistry {
  private readonly byTopic = new Map<string, Task>()

  register(task: Task): void {
    this.byTopic.set(task.topicId, task)
  }

  remove(topicId: string): boolean {
    return this.byTopic.delete(topicId)
  }

  find(topicId: string): Task | undefined {
    return this.byTopic.get(topicId)
  }

  ofProject(projectId: string): Task[] {
    const out: Task[] = []
    for (const task of this.byTopic.values()) {
      if (task.projectId === projectId) out.push(task)
    }
    return out
  }

  clear(): void {
    this.byTopic.clear()
  }
}

export interface ResolveInput {
  project: Project
  chatId: string
  /** 话题 id（omt_…）；话题外的消息没有 */
  topicId?: string
}

/**
 * 解析坐标。
 *
 * 话题没登记时返回项目坐标（`task` 缺省），由项目包工头判定
 * 「开新任务」还是「并入已有任务」。来自哪个群不影响判定。
 */
export function resolveCoordinates(input: ResolveInput, registry: TopicRegistry): Coordinates {
  const task = input.topicId !== undefined ? registry.find(input.topicId) : undefined
  return task !== undefined
    ? { project: input.project, task }
    : { project: input.project }
}

/** 话题内 @ 用户时不需要坐标，只需要回投目标；这里给出一层收口 */
export function replyTargetOf(input: { chatId: string; messageId?: string; topicId?: string }): {
  chatId: string
  messageId?: string
  threadId?: string
} {
  return {
    chatId: input.chatId,
    messageId: input.messageId,
    threadId: input.topicId,
  }
}
