import type { ChatMode } from '../domain/message.js'
import type { TopicBindingPort } from '../domain/ports.js'

export interface RouteInput {
  /** 当前收到该事件的 Bot 所属项目 ID */
  receiverProjectId: string
  /** 当前收到该事件的 Bot 的 open_id（若已知） */
  receiverBotOpenId?: string
  /** 飞书 thread_id（omt_…） */
  topicId?: string
  /** 事件中的 @ 列表（飞书 open_id 按应用隔离，跨 Bot 需同时结合 name 识别） */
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
 * 通信层路由判定器（docs/framework.md §4.3）：
 * 1. 话题内且命中 L1 绑定（topicId -> (projectId, taskId)）：
 *    无论是否 @bot，仅绑定项目对应的 Bot 接管；同群其他 Bot 忽略。
 * 2. 显式 @ 了已注册项目 Bot（包括话题外或未绑定话题）：
 *    - 本 App 视角可通过 open_id / mentionedBot 命中自身；
 *    - 跨 App 视角因飞书 open_id 按应用隔离，通过已注册 Bot 名称（botNameToProjectId）识别其他已注册 Bot。
 *    仅被 @ 的目标 Bot 接管；同群其他 Bot（含默认仓库 Bot）忽略。
 * 3. 非 @ 消息（群主消息流、未绑定话题、单聊）：
 *    仅默认仓库（defaultProjectId）绑定的 Bot 接管；同群其他 Bot 忽略。
 */
export class Router {
  private readonly botNameToProjectId = new Map<string, string>()

  constructor(
    private readonly defaultProjectId: string,
    private readonly botOpenIdToProjectId: Map<string, string>,
    private readonly bindings: TopicBindingPort,
  ) {}

  registerBotOpenId(botOpenId: string, projectId: string): void {
    this.botOpenIdToProjectId.set(botOpenId, projectId)
  }

  registerBotIdentity(projectId: string, identity: { openId?: string; name?: string }): void {
    if (identity.openId) {
      this.botOpenIdToProjectId.set(identity.openId, projectId)
    }
    const normalizedName = identity.name?.trim()
    if (normalizedName) {
      this.botNameToProjectId.set(normalizedName, projectId)
    }
  }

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

    const mentionedProjectIds = new Set<string>()
    for (const mention of input.mentions) {
      if (mention.openId) {
        const mappedByOpenId = this.botOpenIdToProjectId.get(mention.openId)
        if (mappedByOpenId) {
          mentionedProjectIds.add(mappedByOpenId)
          continue
        }
      }
      const normalizedName = mention.name?.trim()
      if (normalizedName) {
        const mappedByName = this.botNameToProjectId.get(normalizedName)
        if (mappedByName) {
          mentionedProjectIds.add(mappedByName)
        }
      }
    }

    if (input.mentionedBot) {
      mentionedProjectIds.add(input.receiverProjectId)
    }

    if (mentionedProjectIds.size > 0) {
      if (mentionedProjectIds.has(input.receiverProjectId)) {
        return {
          projectId: input.receiverProjectId,
          isDefaultRoute: false,
        }
      }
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
