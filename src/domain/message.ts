/**
 * 三类消息模型（docs/architecture.md §3）。
 *
 * 边界：不负责解析原始事件（那是 lark/inbound.ts），不含 IO。
 */

/** 飞书群形态。topic = 话题群，一条话题就是一个任务 */
export type ChatMode = 'p2p' | 'group' | 'topic'

/**
 * 入口消息：用户在群里 @ 项目 bot。
 *
 * 前五个字段是 docs/framework.md §4.2 的契约；后面是通信层为了回投
 * （reply 需要 chatId + messageId）而附带的定位信息。
 */
export interface InboundMessage {
  projectId: string
  /** 话题 id（omt_…）；话题外的消息没有 */
  topicId?: string
  /** 已剥掉 @bot 前缀的正文 */
  text: string
  /** 发送者 open_id（ou_…） */
  userId: string
  /** 发送时间（毫秒时间戳） */
  at: number

  chatId: string
  messageId: string
  chatMode: ChatMode
  /** 命中的那条消息确实 @ 了本 bot */
  mentionedBot: boolean
  senderName?: string
}

/**
 * 工人产出：由 bot 之手转述，形态是
 * `[agent 名] 我完成了，交给 agent 名2。`（docs/architecture.md §3）
 *
 * 注意：展示句由 planner 的决策直接生成，不反向解析工人原始输出。
 */
export interface WorkerReport {
  agent: string
  nextAgent: string
  summary: string
}
