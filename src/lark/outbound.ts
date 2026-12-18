import type { Outbox } from './outbox.js'
import type {
  AskUserInput,
  MergeCardButton,
  MergeCardInput,
  ReplyTarget,
  SendToTaskInput,
  TopicBindingPort,
  WorkerReportInput,
} from '../domain/ports.js'
import type { OutboundMessage } from '../domain/message.js'
import { buildFailureCard, type FailureCardInput } from './failure-card.js'
import { buildServiceCard, type ServiceCardInput } from './service-card.js'

/**
 * 缺省按钮组：批准 / 打回。
 *
 * **不放「删除」**：删除会清理 worktree 与临时工作区、让任务彻底结束，且飞书卡片
 * 不方便做二次确认。这类不可反悔操作只认用户在话题里手打的 `/delete`（打字本身即确认）。
 */
const DEFAULT_BUTTONS: readonly MergeCardButton[] = [
  { action: 'approve', label: '批准合并', type: 'primary' },
  { action: 'rework', label: '打回返工', type: 'danger' },
]

function decisionButton(
  input: MergeCardInput,
  button: MergeCardButton,
): Record<string, unknown> {
  return {
    tag: 'column',
    width: 'auto',
    elements: [
      {
        tag: 'button',
        text: { tag: 'plain_text', content: button.label },
        type: button.type,
        behaviors: [
          {
            type: 'callback',
            value: {
              ...(input.payload ?? {}),
              action: button.action,
              ...(input.taskId ? { taskId: input.taskId } : {}),
              projectId: input.projectId,
            },
          },
        ],
      },
    ],
  }
}

/**
 * 构造 CardKit 2.0 卡片（合并审批 / 基线待处理 / 权限重试共用）。
 *
 * 正文**整块由 `flows/render-card.ts` 渲染好再传进来**：`lark/` 不认识
 * 「本轮修改」「门禁」这类业务概念，只负责套 header 与按钮。
 * 标题只出现在 header 一处 —— 正文再抄一遍就是同一句话说两次。
 *
 * `title` 缺省即不出 header（播报卡要的正是无标题栏的样子）；
 * `buttons` 给空数组即不出按钮区。
 */
export function buildMergeCard(input: MergeCardInput): Record<string, unknown> {
  const buttons = input.buttons ?? DEFAULT_BUTTONS
  const elements: Record<string, unknown>[] = [
    ...(input.elements ?? [{ tag: 'markdown', content: input.body ?? '' }]),
  ]
  if (buttons.length > 0) {
    elements.push(
      { tag: 'hr' },
      {
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: 'small',
        columns: buttons.map((button) => decisionButton(input, button)),
      },
    )
  }

  const card: Record<string, unknown> = {
    schema: '2.0',
    config: {
      update_multi: true,
      ...(input.title ? { summary: { content: input.title } } : {}),
    },
    body: {
      direction: 'vertical',
      padding: '12px 12px 12px 12px',
      elements,
    },
  }
  if (input.title) {
    card.header = {
      title: { tag: 'plain_text', content: input.title },
      template: input.tone === 'warning' ? 'orange' : 'blue',
      padding: '12px 12px 12px 12px',
    }
  }
  return card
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
      ...(input.sourceId ? { sourceId: input.sourceId } : {}),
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
      ...(input.sourceId ? { sourceId: input.sourceId } : {}),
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
      ...(input.sourceId ? { sourceId: input.sourceId } : {}),
    })
  }

  /** 「一键启动本地服务」卡片：卡片构造在 `service-card.ts`，这里只管投递 */
  async sendServiceCard(input: ServiceCardInput): Promise<void> {
    const card = buildServiceCard(input)
    const target = await this.resolveReplyTarget(input.projectId, input.taskId, undefined)
    await this.send({
      projectId: input.projectId,
      taskId: input.taskId,
      chatId: target.chatId,
      ...(target.threadId ? { topicId: target.threadId } : {}),
      replyToMessageId: target.messageId,
      replyInThread: Boolean(target.threadId),
      format: 'card',
      content: card,
      ...(input.sourceId ? { sourceId: input.sourceId } : {}),
    })
  }

  /** 失败卡片（带「重试 / 放弃」按钮）：卡片构造在 `failure-card.ts`，这里只管投递 */
  async sendFailureCard(input: {
    projectId: string
    taskId: string
    title: string
    kind: string
    reason: string
    attemptNo: number
    at: number
    role?: string
  }): Promise<void> {
    const card = buildFailureCard({
      kind: input.kind as FailureCardInput['kind'],
      title: input.title,
      taskId: input.taskId,
      projectId: input.projectId,
      reason: input.reason,
      attemptNo: input.attemptNo,
      at: input.at,
      ...(input.role ? { role: input.role } : {}),
    })
    const target = await this.resolveReplyTarget(input.projectId, input.taskId, undefined)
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
