import type { Outbox } from './outbox.js'
import type {
  AskUserInput,
  MergeCardInput,
  ReplyTarget,
  SendToTaskInput,
  TopicBindingPort,
  WorkerReportInput,
} from '../domain/ports.js'
import type { OutboundMessage } from '../domain/message.js'

/**
 * 构造 CardKit 2.0 合并审批卡片（批准 / 打回 / 驳回，附冲突文件清单）。
 */
export function buildMergeCard(input: MergeCardInput): Record<string, unknown> {
  const elements: Record<string, unknown>[] = [
    {
      tag: 'markdown',
      content: `**任务完成审核**\n任务 \`${input.taskId}\` 已完成，请审核合并。\n\n**标题**：${input.title}`,
    },
  ]

  if (input.summary) {
    elements.push({
      tag: 'markdown',
      content: `**摘要**：\n${input.summary}`,
    })
  }

  if (input.conflictFiles && input.conflictFiles.length > 0) {
    elements.push({
      tag: 'markdown',
      content: `**⚠️ 存在冲突（需在 worktree 内解决）**：\n${input.conflictFiles.map((f) => `- \`${f}\``).join('\n')}`,
    })
  }

  // 工人自述的冲突处理说明：用户要靠它判断工人是不是为了能提交而乱改
  if (input.conflictNotes && input.conflictNotes.trim()) {
    elements.push({
      tag: 'markdown',
      content: `**为了能提交，做了这些修改**：\n${input.conflictNotes.trim()}`,
    })
  }

  elements.push({ tag: 'hr' })

  elements.push({
    tag: 'column_set',
    flex_mode: 'none',
    horizontal_spacing: 'small',
    columns: [
      {
        tag: 'column',
        width: 'auto',
        elements: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '批准合并' },
            type: 'primary',
            behaviors: [
              {
                type: 'callback',
                value: {
                  action: 'approve',
                  taskId: input.taskId,
                  projectId: input.projectId,
                },
              },
            ],
          },
        ],
      },
      {
        tag: 'column',
        width: 'auto',
        elements: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '打回返工' },
            type: 'default',
            behaviors: [
              {
                type: 'callback',
                value: {
                  action: 'rework',
                  taskId: input.taskId,
                  projectId: input.projectId,
                },
              },
            ],
          },
        ],
      },
      {
        tag: 'column',
        width: 'auto',
        elements: [
          {
            tag: 'button',
            text: { tag: 'plain_text', content: '直接驳回' },
            type: 'danger',
            behaviors: [
              {
                type: 'callback',
                value: {
                  action: 'reject',
                  taskId: input.taskId,
                  projectId: input.projectId,
                },
              },
            ],
          },
        ],
      },
    ],
  })

  return {
    schema: '2.0',
    config: {
      summary: { content: `任务 ${input.taskId} 待合并` },
    },
    header: {
      title: { tag: 'plain_text', content: `任务 ${input.taskId} 待合并` },
      template: input.conflictFiles?.length ? 'orange' : 'blue',
    },
    body: { elements },
  }
}

export class OutboundHandler {
  constructor(
    private readonly getOutbox: (projectId: string) => Outbox,
    private readonly bindings?: TopicBindingPort,
  ) {}

  async send(message: OutboundMessage): Promise<void> {
    let resolved = message
    if (message.taskId && (!message.replyToMessageId || !message.chatId || !message.topicId)) {
      const binding = await this.bindings?.getBindingByTask(message.projectId, message.taskId)
      if (binding && binding.chatId && binding.rootMessageId) {
        resolved = {
          ...message,
          chatId: message.chatId || binding.chatId,
          topicId: message.topicId ?? binding.topicId,
          replyToMessageId: message.replyToMessageId ?? binding.rootMessageId,
          replyInThread: true,
        }
      }
    }
    const outbox = this.getOutbox(resolved.projectId)
    await outbox.enqueue(resolved)
  }

  async sendToTask(input: SendToTaskInput): Promise<void> {
    const binding = await this.bindings?.getBindingByTask(input.projectId, input.taskId)
    if (!binding || !binding.chatId || !binding.rootMessageId) {
      throw new Error(
        `Cannot send to task (${input.projectId}/${input.taskId}): topic binding with chatId and rootMessageId not found`,
      )
    }
    await this.send({
      projectId: input.projectId,
      taskId: input.taskId,
      chatId: binding.chatId,
      topicId: binding.topicId,
      replyToMessageId: binding.rootMessageId,
      replyInThread: true,
      format: input.format,
      content: input.content,
      ...(input.updateMessageId ? { updateMessageId: input.updateMessageId } : {}),
    })
  }

  async sendWorkerReport(input: WorkerReportInput): Promise<void> {
    const text = `[${input.report.agent}] ${input.report.summary}，交给 ${input.report.nextAgent}。`
    const target = await this.resolveReplyTarget(input.projectId, input.taskId, input.target)
    await this.send({
      projectId: input.projectId,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      chatId: target.chatId,
      ...(target.threadId ? { topicId: target.threadId } : {}),
      replyToMessageId: target.messageId,
      replyInThread: Boolean(target.threadId),
      format: 'text',
      content: text,
    })
  }

  async askUser(input: AskUserInput): Promise<void> {
    const mention = `<at user_id="${input.userId}">${input.userName ?? ''}</at>`
    const text = `${mention} ${input.text}`
    const target = await this.resolveReplyTarget(input.projectId, input.taskId, input.target)
    await this.send({
      projectId: input.projectId,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      chatId: target.chatId,
      ...(target.threadId ? { topicId: target.threadId } : {}),
      replyToMessageId: target.messageId,
      replyInThread: Boolean(target.threadId),
      // `markdown` 走飞书富文本（post + md 元素）；`text` 会把粗体 / 列表原样显示成符号
      format: input.format ?? 'text',
      content: text,
    })
  }

  async sendMergeCard(input: MergeCardInput): Promise<void> {
    const card = buildMergeCard(input)
    const target = await this.resolveReplyTarget(input.projectId, input.taskId, input.target)
    await this.send({
      projectId: input.projectId,
      taskId: input.taskId,
      chatId: target.chatId,
      ...(target.threadId ? { topicId: target.threadId } : {}),
      replyToMessageId: target.messageId,
      replyInThread: Boolean(target.threadId),
      format: 'card',
      content: card,
    })
  }

  private async resolveReplyTarget(
    projectId: string,
    taskId: string | undefined,
    explicitTarget: ReplyTarget | undefined,
  ): Promise<ReplyTarget> {
    if (taskId && this.bindings) {
      const binding = await this.bindings.getBindingByTask(projectId, taskId)
      if (binding && binding.chatId && binding.rootMessageId) {
        return {
          chatId: explicitTarget?.chatId || binding.chatId,
          messageId: explicitTarget?.messageId ?? binding.rootMessageId,
          threadId: explicitTarget?.threadId ?? binding.topicId,
        }
      }
    }
    if (explicitTarget) {
      return explicitTarget
    }
    throw new Error(
      `Missing reply target for project "${projectId}"${taskId ? ` / task "${taskId}"` : ''}: neither target nor topic binding found`,
    )
  }
}
