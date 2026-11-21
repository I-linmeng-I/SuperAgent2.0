/**
 * 原始事件 → InboundMessage（docs/framework.md §4.3）。
 *
 * 丢弃规则，与 docs/architecture.md §3 对齐：
 *   1. 私聊 → 丢（用户只在群里 @ 项目 bot）
 *   2. bot 自己发的消息 → 丢（工人的话由 bot 转述，不算入口）
 *   3. 没有 @ 本 bot、或剥掉 @ 后没有正文 → 丢
 *
 * 不做群白名单：消息来自哪个群都正常处理。
 *
 * 边界：不判定「新任务 / 旧任务」，那是 agents/router.ts 的事。
 */

import type { NormalizedMessage } from '@larksuite/channel'

import type { ChatMode, InboundMessage } from '../domain/message.js'

export interface InboundContext {
  projectId: string
  /** 项目 bot 的显示名，用来剥掉正文里的 `@名字`；未知时只剥占位符 */
  botName?: string
}

export type InboundDropReason =
  | 'direct-message'
  | 'from-bot'
  | 'not-mentioned'
  | 'empty'

export type InboundResult =
  | { ok: true; message: InboundMessage }
  | { ok: false; reason: InboundDropReason }

/** 归一化一条事件；不满足入口条件时返回丢弃原因，不抛错 */
export function normalizeInbound(msg: NormalizedMessage, ctx: InboundContext): InboundResult {
  const chatMode: ChatMode =
    msg.chatMode ?? (msg.chatType === 'p2p' ? 'p2p' : 'group')

  if (msg.chatType === 'p2p') return { ok: false, reason: 'direct-message' }
  if (msg.senderIsBot === true) return { ok: false, reason: 'from-bot' }
  if (!msg.mentionedBot) return { ok: false, reason: 'not-mentioned' }

  const text = stripMention(msg.content, ctx.botName)
  if (text.length === 0) return { ok: false, reason: 'empty' }

  return {
    ok: true,
    message: {
      projectId: ctx.projectId,
      topicId: msg.threadId,
      text,
      userId: msg.senderId,
      at: msg.createTime,
      chatId: msg.chatId,
      messageId: msg.messageId,
      chatMode,
      mentionedBot: msg.mentionedBot,
      senderName: msg.senderName,
    },
  }
}

const MENTION_PLACEHOLDER_RE = /@_user_\d+/g

/**
 * 剥掉正文里的 @ 提及。
 *
 * SDK 的归一化会把 `@_user_1` 占位符替换成 `@名字`，但两种形态都可能残留，
 * 所以两轮都处理。只剥名字与 bot 名一致的提及，避免吃掉正文里 @ 同事的内容。
 */
export function stripMention(content: string, botName?: string): string {
  let text = content.replace(MENTION_PLACEHOLDER_RE, ' ')
  if (botName !== undefined && botName.length > 0) {
    text = text.split(`@${botName}`).join(' ')
  }
  return text.replace(/\s+/g, ' ').trim()
}
