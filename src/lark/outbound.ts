/**
 * 代发三类消息（docs/framework.md §4.3）。
 *
 * 形态固定（docs/architecture.md §3）：
 *   - 工人产出：`[agentX] 我完成了，交给 agentY。`
 *   - 人工介入：话题内 @ 用户 + 文本
 *   - 合并审批：批准 / 驳回 / 打回 三按钮卡片
 *
 * 边界：不做聚合、不做限流、不重试。回复位置由 ReplyTarget 决定：
 * 有 messageId 就回复它（自然留在原话题），否则新发一条。
 */

import type { LarkChannel } from '@larksuite/channel'

import type { MergeAction, ReplyTarget } from '../domain/ports.js'
import type { WorkerReport } from '../domain/message.js'

/** 卡片按钮回传值；flows 用它区分审批结果 */
export interface MergeDecisionValue {
  cmd: 'merge.decision'
  taskId: string
  action: MergeAction
}

const MERGE_CMD = 'merge.decision' as const

/** 只发这两种形态，比 SDK 的 SendInput 收得更紧 */
type OutboundBody = { markdown: string } | { card: object }

/** 回复选项：从 SDK 签名取，避免手抄类型漂移 */
type ReplyOptions = NonNullable<Parameters<LarkChannel['reply']>[2]>

/**
 * 工人产出的展示句。格式是契约，别改标点：
 * `[agent 名] 我完成了，交给 agent 名2。`
 */
export function formatWorkerReport(report: WorkerReport): string {
  const line = `[${report.agent}] 我完成了，交给 ${report.nextAgent}。`
  const summary = report.summary.trim()
  return summary.length > 0 ? `${line}\n\n${summary}` : line
}

/** 统一投递：能回复就回复（保话题），否则新发 */
export async function deliver(
  channel: LarkChannel,
  target: ReplyTarget,
  body: OutboundBody,
  options?: ReplyOptions,
): Promise<string> {
  if (target.messageId !== undefined) {
    const result = await channel.reply(
      { chatId: target.chatId, messageId: target.messageId, threadId: target.threadId },
      body,
      options,
    )
    return result.messageId
  }
  const result = await channel.send(target.chatId, body, options)
  return result.messageId
}

export async function sendWorkerReport(
  channel: LarkChannel,
  target: ReplyTarget,
  report: WorkerReport,
): Promise<string> {
  return deliver(channel, target, { markdown: formatWorkerReport(report) })
}

/**
 * 人工介入：在话题内 @ 用户。
 *
 * 走 `mentions` 而不是手写 `<at>`：SDK 会把 mention 拼到正文最前面并渲染成真提及，
 * 名字未知时只按 open_id 渲染，不会吞掉正文。
 */
export async function askUser(
  channel: LarkChannel,
  target: ReplyTarget,
  user: { userId: string; userName?: string },
  text: string,
): Promise<string> {
  return deliver(
    channel,
    target,
    { markdown: text },
    { mentions: [{ key: user.userId, openId: user.userId, name: user.userName }] },
  )
}

export interface MergeCardOptions {
  taskId: string
  title: string
  summary?: string
  /** 预演冲突时的文件清单；干净合并时为空 */
  conflictFiles?: string[]
}

/** 合并审批卡片：批准 / 驳回 / 打回 */
export function buildMergeCard(options: MergeCardOptions): object {
  const elements: object[] = []

  const summary = options.summary?.trim()
  if (summary !== undefined && summary.length > 0) {
    elements.push(divMd(summary))
  }

  const conflicts = options.conflictFiles ?? []
  if (conflicts.length > 0) {
    const list = conflicts.map((file) => `- \`${file}\``).join('\n')
    elements.push({ tag: 'hr' })
    elements.push(divMd(`**预演失败，以下文件冲突**\n${list}`))
  }

  elements.push({
    tag: 'action',
    actions: [
      mergeButton(options.taskId, 'approve', '批准', 'primary'),
      mergeButton(options.taskId, 'reject', '驳回', 'danger'),
      mergeButton(options.taskId, 'rework', '打回', 'default'),
    ],
  })

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: { title: { tag: 'plain_text', content: `合并审批 · ${options.title}` } },
    elements,
  }
}

export async function sendMergeCard(
  channel: LarkChannel,
  target: ReplyTarget,
  options: MergeCardOptions,
): Promise<string> {
  return deliver(channel, target, { card: buildMergeCard(options) })
}

function mergeButton(
  taskId: string,
  action: MergeAction,
  text: string,
  style: 'primary' | 'danger' | 'default',
): object {
  const value: MergeDecisionValue = { cmd: MERGE_CMD, taskId, action }
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: text },
    type: style,
    value,
  }
}

function divMd(content: string): object {
  return { tag: 'div', text: { tag: 'lark_md', content } }
}
