import type {
  ApiMessageItem,
  BotAddedEvent,
  BotIdentity,
  CardActionEvent,
  NormalizedMessage,
} from '@larksuite/channel'
import type { OutboundMessage } from '../../src/domain/message.js'
import type { DownloadedAttachmentData } from '../../src/lark/attachments.js'
import type { LarkBotClient, RecallMessageResult, ReplyInThreadResult } from '../../src/lark/client.js'
import { OPTIONAL_SCOPES, REQUIRED_SCOPES } from '../../src/lark/permissions.js'

export interface FakeLarkBotClientOptions {
  appId: string
  botOpenId: string
  botName?: string
  grantedScopes?: string[]
  failConnect?: Error | null
  failSendPredicate?: (msg: OutboundMessage, attempt: number) => Error | null
  /** 握手耗时（毫秒），用于模拟首发握手卡住 / 超时窗口内的重入 */
  connectDelayMs?: number
  /** 让指定 messageId 的撤回失败；`'*'` = 全部失败（模拟超出撤回时限） */
  recallFailMessageId?: string
}

/**
 * 内存 Fake 飞书客户端，用于全链路离线测试多 Bot 路由、卡片回调、附件下载、断连队列与状态事件。
 */
export class FakeLarkBotClient implements LarkBotClient {
  readonly appId: string
  readonly botIdentity: BotIdentity
  connected = false
  /** connect() 被调用的累计次数（用于断言自动重连行为） */
  connectCalls = 0
  grantedScopes: string[]
  failConnect: Error | null
  failSendPredicate?: (msg: OutboundMessage, attempt: number) => Error | null
  connectDelayMs: number
  recallFailMessageId?: string

  readonly sentMessages: OutboundMessage[] = []
  /** 成功撤回过的 messageId（按调用顺序） */
  readonly recalledMessageIds: string[] = []
  readonly resources = new Map<string, () => Promise<DownloadedAttachmentData>>()
  readonly driveFiles = new Map<string, () => Promise<DownloadedAttachmentData>>()
  readonly rawMessages = new Map<string, ApiMessageItem[]>()
  readonly messageThreads = new Map<string, string>()

  /** 建过的流式卡（按创建顺序），`cardId` / `messageId` 一一对应 */
  readonly streamingCards: Array<{ cardId: string; messageId: string }> = []
  /** 写进卡片的流式正文，按调用顺序 */
  readonly streamedContent: Array<{ cardId: string; elementId: string; content: string }> = []
  /** 追加到卡片上的组件（`addCardElements`），按调用顺序 */
  readonly addedElements: Array<{ cardId: string; targetElementId: string | undefined; elements: readonly object[] }> = []
  /** 卡片设置更新（`updateCardSettings`），按调用顺序 */
  readonly cardSettings: Array<{ cardId: string; settings: object }> = []
  /** 删除过的卡片组件（`deleteCardElement`） */
  readonly deletedElements: Array<{ cardId: string; elementId: string }> = []
  /** 置入其中的 cardId 一旦被推送正文 / 改设置，即抛飞书 300309（流式模式已关闭） */
  readonly closedCards = new Set<string>()

  private sendAttempts = 0
  private cardSeq = 0
  private msgHandlers = new Set<(msg: NormalizedMessage) => void | Promise<void>>()
  private cardHandlers = new Set<(evt: CardActionEvent) => void | Promise<void>>()
  private botAddedHandlers = new Set<(evt: BotAddedEvent) => void | Promise<void>>()
  private reconnectingHandlers = new Set<() => void>()
  private reconnectedHandlers = new Set<() => void>()
  private errorHandlers = new Set<(err: Error) => void>()

  constructor(opts: FakeLarkBotClientOptions) {
    this.appId = opts.appId
    this.botIdentity = {
      openId: opts.botOpenId,
      name: opts.botName ?? `Bot-${opts.appId}`,
    }
    this.grantedScopes = opts.grantedScopes ?? [
      ...REQUIRED_SCOPES.map((s) => s.scope),
      ...OPTIONAL_SCOPES.map((s) => s.scope),
    ]
    this.failConnect = opts.failConnect ?? null
    this.failSendPredicate = opts.failSendPredicate
    this.connectDelayMs = opts.connectDelayMs ?? 0
    this.recallFailMessageId = opts.recallFailMessageId
  }

  async connect(): Promise<void> {
    this.connectCalls += 1
    if (this.connectDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.connectDelayMs))
    }
    if (this.failConnect) {
      throw this.failConnect
    }
    this.connected = true
  }

  async disconnect(): Promise<void> {
    this.connected = false
  }

  getBotIdentity(): BotIdentity | undefined {
    return this.connected ? this.botIdentity : undefined
  }

  onMessage(handler: (msg: NormalizedMessage) => void | Promise<void>): () => void {
    this.msgHandlers.add(handler)
    return () => this.msgHandlers.delete(handler)
  }

  onCardAction(handler: (evt: CardActionEvent) => void | Promise<void>): () => void {
    this.cardHandlers.add(handler)
    return () => this.cardHandlers.delete(handler)
  }

  onBotAdded(handler: (evt: BotAddedEvent) => void | Promise<void>): () => void {
    this.botAddedHandlers.add(handler)
    return () => this.botAddedHandlers.delete(handler)
  }

  /** 测试钩子：模拟 bot 被拉进群 */
  async emitBotAdded(evt: BotAddedEvent): Promise<void> {
    for (const handler of [...this.botAddedHandlers]) {
      await handler(evt)
    }
  }

  onReconnecting(handler: () => void): () => void {
    this.reconnectingHandlers.add(handler)
    return () => this.reconnectingHandlers.delete(handler)
  }

  onReconnected(handler: () => void): () => void {
    this.reconnectedHandlers.add(handler)
    return () => this.reconnectedHandlers.delete(handler)
  }

  onError(handler: (err: Error) => void): () => void {
    this.errorHandlers.add(handler)
    return () => this.errorHandlers.delete(handler)
  }

  async sendMessage(message: OutboundMessage): Promise<{ messageId: string }> {
    this.sendAttempts += 1
    if (!this.connected) {
      throw new Error('Bot disconnected')
    }
    if (this.failSendPredicate) {
      const err = this.failSendPredicate(message, this.sendAttempts)
      if (err) throw err
    }
    this.sentMessages.push(message)
    return { messageId: `om_sent_${this.sentMessages.length}` }
  }

  async recallMessage(messageId: string): Promise<RecallMessageResult> {
    if (this.recallFailMessageId === '*') {
      return { ok: false, code: 230009, message: 'Message has expired when recall message.' }
    }
    if (this.recallFailMessageId === messageId) {
      return { ok: false, code: 230026, message: 'No permission to recall this message.' }
    }
    this.recalledMessageIds.push(messageId)
    return { ok: true }
  }

  async replyInThread(params: {
    replyToMessageId: string
    text?: string
    card?: object
  }): Promise<ReplyInThreadResult> {
    if (!this.connected) {
      throw new Error('Bot disconnected')
    }
    const threadId = this.messageThreads.get(params.replyToMessageId) ?? `omt_fake_${params.replyToMessageId}`
    const messageId = `om_thread_${this.sentMessages.length + 1}`
    this.messageThreads.set(params.replyToMessageId, threadId)
    this.messageThreads.set(messageId, threadId)
    this.sentMessages.push({
      projectId: this.appId,
      chatId: 'oc_fake',
      topicId: threadId,
      replyToMessageId: params.replyToMessageId,
      replyInThread: true,
      format: params.card ? 'card' : 'text',
      content: params.card ?? params.text ?? '',
    })
    return {
      messageId,
      threadId,
      rootId: params.replyToMessageId,
    }
  }

  async fetchGrantedScopes(): Promise<string[]> {
    return [...this.grantedScopes]
  }

  async downloadResource(
    messageId: string,
    fileKey: string,
    _type: 'image' | 'file',
  ): Promise<DownloadedAttachmentData> {
    const loader = this.resources.get(`${messageId}:${fileKey}`) ?? this.resources.get(fileKey)
    if (!loader) {
      throw new Error(`Resource not found: ${messageId}:${fileKey}`)
    }
    return loader()
  }

  async downloadDriveFile(fileToken: string): Promise<DownloadedAttachmentData> {
    const loader = this.driveFiles.get(fileToken)
    if (!loader) {
      throw new Error(`Drive file not found: ${fileToken}`)
    }
    return loader()
  }

  async fetchRawMessage(messageId: string): Promise<ApiMessageItem[]> {
    return this.rawMessages.get(messageId) ?? []
  }

  async lookupMessageThreadId(messageId: string): Promise<string | undefined> {
    return this.messageThreads.get(messageId)
  }

  // ---- CardKit 2.0 流式卡片 ----

  private assertStreamingOpen(cardId: string): void {
    if (this.closedCards.has(cardId)) {
      throw new Error(
        'cardElement.content failed: code=300309 msg=ErrMsg: streaming mode is closed; ',
      )
    }
  }

  async createAndSendStreamingCard(params: {
    chatId: string
    replyToMessageId?: string
    replyInThread?: boolean
    card: object
  }): Promise<{ cardId: string; messageId: string }> {
    if (!this.connected) {
      throw new Error('Bot disconnected')
    }
    this.cardSeq += 1
    const created = { cardId: `card_${this.cardSeq}`, messageId: `om_card_${this.cardSeq}` }
    this.streamingCards.push(created)
    this.sentMessages.push({
      projectId: this.appId,
      chatId: params.chatId,
      topicId: params.replyToMessageId ?? '',
      replyToMessageId: params.replyToMessageId ?? '',
      replyInThread: params.replyInThread ?? false,
      format: 'card',
      content: JSON.stringify(params.card),
    })
    return created
  }

  async streamCardElementContent(
    cardId: string,
    elementId: string,
    content: string,
    _sequence: number,
  ): Promise<void> {
    this.assertStreamingOpen(cardId)
    this.streamedContent.push({ cardId, elementId, content })
  }

  async patchCardElement(
    cardId: string,
    _elementId: string,
    _partialElement: object,
    _sequence: number,
  ): Promise<void> {
    this.assertStreamingOpen(cardId)
  }

  async updateCardSettings(cardId: string, settings: object, _sequence: number): Promise<void> {
    this.assertStreamingOpen(cardId)
    this.cardSettings.push({ cardId, settings })
  }

  async addCardElements(
    cardId: string,
    targetElementId: string | undefined,
    elements: readonly object[],
    _sequence: number,
  ): Promise<void> {
    this.assertStreamingOpen(cardId)
    this.addedElements.push({ cardId, targetElementId, elements })
  }

  async deleteCardElement(cardId: string, elementId: string, _sequence: number): Promise<void> {
    this.assertStreamingOpen(cardId)
    this.deletedElements.push({ cardId, elementId })
  }

  // ---- 测试注入辅助方法 ----

  async emitMessage(msg: NormalizedMessage): Promise<void> {
    for (const h of this.msgHandlers) {
      await h(msg)
    }
  }

  async emitCardAction(evt: CardActionEvent): Promise<void> {
    for (const h of this.cardHandlers) {
      await h(evt)
    }
  }

  emitReconnecting(): void {
    this.connected = false
    for (const h of this.reconnectingHandlers) h()
  }

  emitReconnected(): void {
    this.connected = true
    for (const h of this.reconnectedHandlers) h()
  }

  emitError(err: Error): void {
    this.connected = false
    for (const h of this.errorHandlers) h(err)
  }
}
