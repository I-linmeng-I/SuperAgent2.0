/**
 * 端口定义（docs/framework.md §5）。
 *
 * 边界：只写契约，不写实现。lark/ 实现 LarkPort，测试时换 fake。
 */

import type { InboundMessage, WorkerReport } from './message.js'

/** 合并审批卡片的三个出口（docs/framework.md §8） */
export type MergeAction = 'approve' | 'reject' | 'rework'

/** 回投目标：有 messageId 就回复它，没有就新发一条 */
export interface ReplyTarget {
  chatId: string
  messageId?: string
  /** 有话题时回复留在话题内 */
  threadId?: string
}

export interface WorkerReportInput {
  target: ReplyTarget
  report: WorkerReport
}

export interface AskUserInput {
  target: ReplyTarget
  /** 被 @ 的用户 open_id（ou_…） */
  userId: string
  userName?: string
  text: string
}

export interface MergeCardInput {
  target: ReplyTarget
  taskId: string
  title: string
  summary?: string
  /** 预演冲突时的文件清单；干净合并时为空 */
  conflictFiles?: string[]
}

export interface LarkPort {
  /** 订阅入口消息；连接建立后开始派发 */
  start(handler: (message: InboundMessage) => Promise<void>): Promise<void>
  stop(): Promise<void>
  sendWorkerReport(input: WorkerReportInput): Promise<void>
  askUser(input: AskUserInput): Promise<void>
  sendMergeCard(input: MergeCardInput): Promise<void>
}
