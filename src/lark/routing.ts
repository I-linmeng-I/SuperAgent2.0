import type { ChatMode } from '../domain/message.js'
import type { TopicBindingPort } from '../domain/ports.js'

export interface RouteInput {
  /** 当前收到该事件的 Bot 所属项目 ID */
  receiverProjectId: string
  /** 当前收到该事件的 Bot 的 open_id（若已知） */
  receiverBotOpenId?: string
  /** 飞书 thread_id（omt_…） */
  topicId?: string
  /** 事件中的 @ 列表 */
  mentions: Array<{ openId?: string; name?: string; isBot?: boolean }>
  /** SDK 判定的当前 Bot 是否被 @ */
  mentionedBot: boolean
  chatMode: ChatMode
}

export interface RouteDecision {
  projectId: string
  taskId?: string
  isDefaultRoute: boolean
}

/**
 * 通信层路由判定器（docs/framework.md §4.3），三条规则按顺序短路：
 * 1. 已绑定话题优先：topicId 命中 L1 绑定时，无论是否 @ 他人，仅绑定项目的 Bot 接管并带 taskId，其余 Bot 忽略。
 * 2. @ 谁就是谁：消息带 @（mentionedBot 或 mentions 非空）时，仅被 @ 的 Bot 自身接管；
 *    其余 Bot（含默认项目 Bot）一律忽略，不跨项目猜测、不兜底抢答。
 * 3. 无 @ 且未命中绑定：仅默认项目（defaultProjectId）的 Bot 接管。
 */
export class Router {
  constructor(
    private readonly defaultProjectId: string,
    private readonly bindings: TopicBindingPort,
  ) {}

  async route(input: RouteInput): Promise<RouteDecision | null> {
    if (input.topicId) {
      const binding = await this.bindings.getBinding(input.topicId)
      if (binding) {
        if (input.receiverProjectId === binding.projectId) {
          return {
            projectId: binding.projectId,
            taskId: binding.taskId,
            isDefaultRoute: false,
          }
        }
        return null
      }
    }

    const isSelfMentioned =
      input.mentionedBot ||
      (input.receiverBotOpenId !== undefined &&
        input.mentions.some((m) => m.openId !== undefined && m.openId === input.receiverBotOpenId))

    if (isSelfMentioned) {
      return {
        projectId: input.receiverProjectId,
        isDefaultRoute: false,
      }
    }

    if (input.mentions.length > 0) {
      return null
    }

    if (input.receiverProjectId === this.defaultProjectId) {
      return {
        projectId: this.defaultProjectId,
        isDefaultRoute: true,
      }
    }

    return null
  }
}
