import type {
  ApiMessageItem,
  CardActionEvent,
  NormalizedMessage,
  ResourceDescriptor,
} from '@larksuite/channel'
import type {
  AttachmentBundleManifest,
  AttachmentFileRecord,
  CardActionPayload,
  ChatMode,
  DeliveryMode,
  InboundMessage,
  QuotedMessageRef,
} from '../domain/message.js'
import type { SessionDispatchPort } from '../domain/ports.js'
import { isRepeatableCardAction } from '../domain/service.js'
import {
  AttachmentService,
  BurstAttachmentBuffer,
  extractDriveFileTokens,
  type DownloadedAttachmentData,
  type PendingAttachmentInput,
} from './attachments.js'
import type { Dedup } from './dedup.js'
import type { Router } from './routing.js'

export interface InboundClientCapabilities {
  downloadResource(
    messageId: string,
    fileKey: string,
    type: 'image' | 'file',
  ): Promise<DownloadedAttachmentData>
  downloadDriveFile?(fileToken: string): Promise<DownloadedAttachmentData>
  fetchRawMessage?(messageId: string): Promise<ApiMessageItem[]>
  lookupMessageThreadId?(messageId: string): Promise<string | undefined>
}

export interface InboundHandlerOptions {
  projectId: string
  botOpenId?: string
  router: Router
  dedup: Dedup
  attachments: AttachmentService
  burstBuffer: BurstAttachmentBuffer
  dispatcher: SessionDispatchPort
}

interface ExtractedRawResource {
  /** 资源所属消息 ID（合并转发时为子消息自身的 ID，仅用于追踪） */
  messageId: string
  /**
   * 真正可用于下载的消息 ID。
   * 合并转发里的子消息资源 URL 是以「合并转发那条消息」为容器的，
   * 子消息自身的 file_key 是新拷贝的，用子消息 ID 下载会返回 234003 File not in msg。
   */
  downloadMessageId: string
  kind: 'image' | 'file' | 'audio' | 'video'
  fileKey: string
  fileName?: string
  isMergeForward: boolean
}

function tryParseJson(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

/**
 * 展开 CardKit 2.0 卡片内容（参考 lark-coding-agent-bridge/src/bot/interactive-card.ts）
 * 1. webhook 双发：`user_dsl` 优先于降级 `elements`
 * 2. API v2：`schema === '2.0'` 直接保留
 * 3. SDK 折叠占位符 `[interactive card]` 时回退原始 JSON
 */
export function expandInteractiveCard(
  flattenedContent: string,
  rawJsonContent: string | undefined,
): string {
  if (!rawJsonContent) return flattenedContent
  const parsed = tryParseJson(rawJsonContent)
  if (parsed && typeof parsed.user_dsl === 'string' && parsed.user_dsl.trim().length > 0) {
    return `<interactive_card>\n${parsed.user_dsl}\n</interactive_card>`
  }
  if (parsed && parsed.schema === '2.0') {
    return `<interactive_card>\n${rawJsonContent}\n</interactive_card>`
  }
  if (flattenedContent.trim() === '[interactive card]' || !flattenedContent.trim()) {
    return `<interactive_card>\n${rawJsonContent}\n</interactive_card>`
  }
  return flattenedContent
}

/** 剥离飞书文本中的 @_user_1 / @_user_2 等提及占位符 */
export function stripMentionPlaceholders(text: string): string {
  return text.replace(/@_user_\d+\s*/g, '').trim()
}

function isStandaloneMediaPlaceholder(text: string, rawContentType: string): boolean {
  const cleaned = stripMentionPlaceholders(text)
  if (!cleaned) return true
  if (
    (rawContentType === 'file' ||
      rawContentType === 'image' ||
      rawContentType === 'video' ||
      rawContentType === 'media' ||
      rawContentType === 'audio') &&
    /^\[(file|image|video|media|audio)(?::[^\]]*)?\]$/i.test(cleaned)
  ) {
    return true
  }
  return false
}

function toDownloadResourceType(kind: ResourceDescriptor['type']): 'image' | 'file' {
  return kind === 'image' ? 'image' : 'file'
}

function extractResourcesFromApiItems(items: ApiMessageItem[]): ExtractedRawResource[] {
  const results: ExtractedRawResource[] = []
  const isMergeForward = items.some((i) => i.msg_type === 'merge_forward') || items.length > 1
  // 容器消息 ID：合并转发时 items[0] 是那条 merge_forward 消息，子消息资源都用它下载
  const containerMessageId = items[0]?.message_id

  for (const item of items) {
    const messageId = item.message_id
    const downloadMessageId = containerMessageId ?? messageId
    const msgType = item.msg_type
    const body = tryParseJson(item.body?.content)
    if (!messageId || !downloadMessageId || !msgType || !body) continue

    if (msgType === 'image' && typeof body.image_key === 'string') {
      results.push({
        messageId,
        downloadMessageId,
        kind: 'image',
        fileKey: body.image_key,
        isMergeForward,
      })
    } else if (msgType === 'file' && typeof body.file_key === 'string') {
      results.push({
        messageId,
        downloadMessageId,
        kind: 'file',
        fileKey: body.file_key,
        fileName: typeof body.file_name === 'string' ? body.file_name : undefined,
        isMergeForward,
      })
    } else if ((msgType === 'media' || msgType === 'video') && typeof body.file_key === 'string') {
      results.push({
        messageId,
        downloadMessageId,
        kind: 'video',
        fileKey: body.file_key,
        fileName: typeof body.file_name === 'string' ? body.file_name : undefined,
        isMergeForward,
      })
    } else if (msgType === 'audio' && typeof body.file_key === 'string') {
      results.push({
        messageId,
        downloadMessageId,
        kind: 'audio',
        fileKey: body.file_key,
        fileName: typeof body.file_name === 'string' ? body.file_name : undefined,
        isMergeForward,
      })
    } else if (msgType === 'post') {
      const contentRows = extractPostRows(body)
      for (const row of contentRows) {
        for (const node of row) {
          if (node.tag === 'img' && typeof node.image_key === 'string') {
            results.push({
              messageId,
              downloadMessageId,
              kind: 'image',
              fileKey: node.image_key,
              isMergeForward,
            })
          }
        }
      }
    }
  }

  return results
}

function extractPostRows(body: Record<string, unknown>): Array<Array<Record<string, unknown>>> {
  if (Array.isArray(body.content)) {
    return body.content as Array<Array<Record<string, unknown>>>
  }
  for (const locale of ['zh_cn', 'en_us', 'ja_jp']) {
    const sub = body[locale]
    if (sub && typeof sub === 'object' && Array.isArray((sub as Record<string, unknown>).content)) {
      return (sub as Record<string, unknown>).content as Array<Array<Record<string, unknown>>>
    }
  }
  return []
}

function summarizeApiItems(items: ApiMessageItem[]): string {
  const parts: string[] = []
  for (const item of items) {
    if (item.msg_type === 'merge_forward') continue
    const raw = item.body?.content
    const parsed = tryParseJson(raw)
    if (item.msg_type === 'text' && typeof parsed?.text === 'string') {
      parts.push(parsed.text)
    } else if (item.msg_type === 'interactive') {
      parts.push(expandInteractiveCard('', raw))
    } else if (item.msg_type === 'file' && typeof parsed?.file_name === 'string') {
      parts.push(`[file: ${parsed.file_name}]`)
    } else if (item.msg_type === 'image') {
      parts.push('[image]')
    } else if (item.msg_type === 'media' || item.msg_type === 'video') {
      parts.push(`[video: ${typeof parsed?.file_name === 'string' ? parsed.file_name : 'video'}]`)
    } else if (raw) {
      parts.push(raw)
    }
  }
  return parts.join('\n').trim()
}

function extractRawContentJson(msg: NormalizedMessage): string | undefined {
  const raw = msg.raw as { message?: { content?: unknown } } | undefined
  return typeof raw?.message?.content === 'string' ? raw.message.content : undefined
}

/**
 * 消息事件的去重键。
 *
 * 只用 `messageId`，**不用** `event_id`：事件去重键必须能由
 * `InboundMessage` 自身重新算出来（收到即占位与 `markProcessed` 都要靠它）。
 * `messageId` 在同一条消息的重复送达中保持稳定，够用。
 */
export function messageDedupKey(projectId: string, messageId: string): string {
  return `${projectId}:msg:${messageId}`
}

/**
 * 交互卡片回调的去重键。
 *
 * 卡片回调用 `messageId + operator + action.value` 定位「同一个人的同一次点击」：
 * - 飞书重投同一次点击 → 同一个键，被拦掉；
 * - 不同人点同一张卡的同一个按钮 → 不同键，各自都要处理；
 * - 同一个人重复点同一个按钮 → 同一个键，只处理一次（合并审批天然幂等）。
 */
export function cardDedupKey(
  projectId: string,
  messageId: string,
  operatorId: string,
  value: unknown,
): string {
  const actionKey = JSON.stringify(value) ?? String(value)
  return `${projectId}:card:${messageId}:${operatorId}:${actionKey}`
}

const MAX_SENT_MESSAGE_IDS = 5_000

export class InboundHandler {
  private botOpenId?: string
  private readonly sentMessageIds = new Set<string>()

  constructor(private readonly opts: InboundHandlerOptions) {
    this.botOpenId = opts.botOpenId
  }

  setBotOpenId(openId: string): void {
    this.botOpenId = openId
  }

  /** 登记本进程发出的消息 ID（含 sendArtifact 上传的文件/图片），防止回推混入入站与 5 分钟连发缓冲 */
  recordSentMessageId(messageId: string): void {
    if (!messageId) return
    this.sentMessageIds.add(messageId)
    if (this.sentMessageIds.size > MAX_SENT_MESSAGE_IDS) {
      let dropped = 0
      for (const id of this.sentMessageIds) {
        this.sentMessageIds.delete(id)
        dropped += 1
        if (dropped >= 1_000) break
      }
    }
  }

  async handleMessage(
    msg: NormalizedMessage,
    client: InboundClientCapabilities,
  ): Promise<InboundMessage | null> {
    // 飞书机器人消息在事件/REST 中 senderType 可能为 'bot' 或 'app'，一律拦截防机器人互回循环
    if (msg.senderIsBot === true || msg.senderType === 'bot' || msg.senderType === 'app') return null
    if (msg.senderId?.startsWith('cli_')) return null
    if (this.botOpenId && this.opts.dedup.isSelfMessage(msg.senderId, this.botOpenId)) return null
    if (this.sentMessageIds.has(msg.messageId)) return null

    const dedupKey = messageDedupKey(this.opts.projectId, msg.messageId)
    /*
     * 收到即占位（2026-12-06 改）。
     *
     * 原先「业务成功才记账」：同一条消息在第一条还没处理完时被再送一次，两条都
     * 判「没见过」→ 并发进入业务层，工人被驱动两遍。
     * 现在查到未见就立刻记账：重复送达直接丢弃。
     *
     * **失败不撤销占位**：失败会发失败播报 / 失败卡片（带重试按钮），用户能知道
     * 发生了什么并主动重试；靠重复送达碰运气重试弊大于利（会把工人再叫起来跑一遍）。
     */
    if (this.opts.dedup.isSeen(dedupKey)) return null
    this.opts.dedup.markSeen(dedupKey)

    const downloadableResources = (msg.resources ?? []).filter(
      (r): r is ResourceDescriptor & { type: 'image' | 'file' | 'audio' | 'video' } =>
        r.type !== 'sticker',
    )

    // 独立文件/图片/视频连发缓冲：
    // 飞书群聊发文件无法附带文字和 @，当收到无文本、无 @bot 且带附件的消息时，
    // 仅当发送者是人类用户（非 bot/app/己方出站）才按 (chatId, threadId, senderId) 存入连发聚合区，
    // 等待紧随其后的文字指令一起打包下载。
    const hasMention = msg.mentionedBot || (msg.mentions?.length ?? 0) > 0
    const isHumanSender = !msg.senderType || msg.senderType === 'user'
    if (
      isHumanSender &&
      downloadableResources.length > 0 &&
      !hasMention &&
      !msg.replyToMessageId &&
      isStandaloneMediaPlaceholder(msg.content, msg.rawContentType)
    ) {
      this.opts.burstBuffer.push({
        messageId: msg.messageId,
        chatId: msg.chatId,
        threadId: msg.threadId,
        senderId: msg.senderId,
        createdAt: msg.createTime || Date.now(),
        resources: downloadableResources.map((r) => ({
          type: r.type,
          fileKey: r.fileKey,
          ...(r.fileName ? { fileName: r.fileName } : {}),
        })),
      })
      // 终端分支：消息已被缓冲消化，不返回给上层，就地记账防重投时重复入库
      this.opts.dedup.markSeen(dedupKey)
      return null
    }

    const chatMode: ChatMode = msg.chatMode ?? msg.chatType
    const route = await this.opts.router.route({
      receiverProjectId: this.opts.projectId,
      receiverBotOpenId: this.botOpenId,
      topicId: msg.threadId,
      mentions: msg.mentions ?? [],
      mentionedBot: msg.mentionedBot,
      chatMode,
    })
    if (process.env['SA2_DEBUG_LARK'] === '1') {
      // 临时诊断：区分「事件没到」与「路由判给别的 bot / 被判退」
      console.log(
        `[debug-inbound] project=${this.opts.projectId} chat=${msg.chatId} thread=${msg.threadId ?? '-'} ` +
          `mentionedBot=${String(msg.mentionedBot)} mentions=${(msg.mentions ?? []).length} ` +
          `route=${route ? `${route.projectId}${route.taskId ? `/${route.taskId}` : ''}` : 'null'}`,
      )
    }
    if (!route) {
      // 路由判给别人 / 被判退：本项目不会再产出任何副作用，就地记账
      this.opts.dedup.markSeen(dedupKey)
      return null
    }

    let text = msg.content ?? ''
    if (msg.rawContentType === 'interactive') {
      text = expandInteractiveCard(text, extractRawContentJson(msg))
    }
    text = stripMentionPlaceholders(text)

    // 收集所有待下载附件（下载屏障将在派发前全部等待完成并校验）
    const pendingItems: PendingAttachmentInput[] = []
    const seenResourceKeys = new Set<string>()

    // 1. 排空同一发送者近期连发的独立文件/图片/视频
    const bufferedItems = this.opts.burstBuffer.drain(
      msg.chatId,
      msg.threadId,
      msg.senderId,
      msg.createTime || Date.now(),
    )
    for (const buffered of bufferedItems) {
      for (const res of buffered.resources) {
        const key = `${buffered.messageId}:${res.fileKey}`
        if (seenResourceKeys.has(key)) continue
        seenResourceKeys.add(key)
        pendingItems.push({
          originalName: res.fileName,
          kind: res.type,
          source: 'burst',
          sourceMessageId: buffered.messageId,
          fileKey: res.fileKey,
          download: () =>
            client.downloadResource(buffered.messageId, res.fileKey, toDownloadResourceType(res.type)),
        })
      }
    }

    // 2. 当前消息自身携带的资源（如 post 富文本内嵌图片、带 @ 的媒体等）
    for (const res of downloadableResources) {
      const key = `${msg.messageId}:${res.fileKey}`
      if (seenResourceKeys.has(key)) continue
      seenResourceKeys.add(key)
      pendingItems.push({
        originalName: res.fileName,
        kind: res.type,
        source: 'direct',
        sourceMessageId: msg.messageId,
        fileKey: res.fileKey,
        download: () =>
          client.downloadResource(msg.messageId, res.fileKey, toDownloadResourceType(res.type)),
      })
    }

    // 3. 当前消息为 merge_forward 时，拉取子消息资源
    //    注意：子消息的 file_key 是合并转发时生成的新拷贝，必须用合并转发容器消息 ID 下载
    if (msg.rawContentType === 'merge_forward' && client.fetchRawMessage) {
      const items = await client.fetchRawMessage(msg.messageId)
      for (const extracted of extractResourcesFromApiItems(items)) {
        const key = `${extracted.downloadMessageId}:${extracted.fileKey}`
        if (seenResourceKeys.has(key)) continue
        seenResourceKeys.add(key)
        pendingItems.push({
          originalName: extracted.fileName,
          kind: extracted.kind,
          source: 'merge_forward',
          sourceMessageId: extracted.messageId,
          fileKey: extracted.fileKey,
          download: () =>
            client.downloadResource(
              extracted.downloadMessageId,
              extracted.fileKey,
              toDownloadResourceType(extracted.kind),
            ),
        })
      }
    }

    // 4. 引用回复（单文件消息或合并转发消息）
    let quoted: QuotedMessageRef | undefined
    if (msg.replyToMessageId && client.fetchRawMessage) {
      const items = await client.fetchRawMessage(msg.replyToMessageId)
      const parent = items[0]
      if (parent) {
        quoted = {
          messageId: parent.message_id ?? msg.replyToMessageId,
          senderId: parent.sender?.id,
          msgType: parent.msg_type,
          content: summarizeApiItems(items),
        }
        for (const extracted of extractResourcesFromApiItems(items)) {
          const key = `${extracted.downloadMessageId}:${extracted.fileKey}`
          if (seenResourceKeys.has(key)) continue
          seenResourceKeys.add(key)
          pendingItems.push({
            originalName: extracted.fileName,
            kind: extracted.kind,
            source: extracted.isMergeForward ? 'merge_forward' : 'reply',
            sourceMessageId: extracted.messageId,
            fileKey: extracted.fileKey,
            download: () =>
              client.downloadResource(
                extracted.downloadMessageId,
                extracted.fileKey,
                toDownloadResourceType(extracted.kind),
              ),
          })
        }
      }
    }

    // 5. 文本中的飞书云空间文件链接（drive:file:download）
    if (client.downloadDriveFile) {
      const driveTokens = extractDriveFileTokens(text)
      for (const token of driveTokens) {
        const key = `drive:${token}`
        if (seenResourceKeys.has(key)) continue
        seenResourceKeys.add(key)
        const dl = client.downloadDriveFile
        pendingItems.push({
          originalName: `${token}`,
          kind: 'file',
          source: 'drive',
          sourceMessageId: msg.messageId,
          fileKey: token,
          download: () => dl(token),
        })
      }
    }

    // 下载屏障：必须等待所有附件下载、校验并原子落盘后，才构造 InboundMessage
    let attachmentBundle: AttachmentBundleManifest | undefined
    let attachments: AttachmentFileRecord[] = []
    if (pendingItems.length > 0) {
      attachmentBundle = await this.opts.attachments.processAttachments({
        projectId: route.projectId,
        taskId: route.taskId,
        messageId: msg.messageId,
        items: pendingItems,
      })
      attachments = attachmentBundle.files
    }

    const deliveryMode = await this.resolveDeliveryMode(route.taskId)

    return {
      kind: 'message',
      projectId: route.projectId,
      ...(msg.threadId ? { topicId: msg.threadId } : {}),
      ...(route.taskId ? { taskId: route.taskId } : {}),
      isDefaultRoute: route.isDefaultRoute,
      text,
      attachments,
      ...(attachmentBundle ? { attachmentBundle } : {}),
      ...(quoted ? { quoted } : {}),
      userId: msg.senderId,
      at: msg.createTime || Date.now(),
      chatId: msg.chatId,
      messageId: msg.messageId,
      chatMode,
      mentionedBot: msg.mentionedBot,
      ...(msg.senderName ? { senderName: msg.senderName } : {}),
      rawContentType: msg.rawContentType,
      deliveryMode,
    }
  }

  async handleCardAction(
    evt: CardActionEvent,
    client: InboundClientCapabilities,
  ): Promise<InboundMessage | null> {
    if (this.botOpenId && this.opts.dedup.isSelfMessage(evt.operator.openId, this.botOpenId)) {
      return null
    }

    const raw = evt.raw as
      | {
          token?: string
          header?: { event_id?: string }
          action?: { form_value?: Record<string, unknown> }
        }
      | undefined
    const dedupKey = cardDedupKey(
      this.opts.projectId,
      evt.messageId,
      evt.operator.openId,
      evt.action.value,
    )
    // 「启动服务」= 重开，允许同一个人反复点同一张卡；其余卡片仍按「同一次点击」去重
    const repeatable = isRepeatableCardAction(evt.action.value)
    // 查与记分离，同 handleMessage：记账在业务处理成功之后（`markProcessed`）
    if (!repeatable && this.opts.dedup.isSeen(dedupKey)) return null

    // 反查卡片所在消息的 threadId（topicId）
    const topicId = client.lookupMessageThreadId
      ? await client.lookupMessageThreadId(evt.messageId)
      : undefined

    const route = await this.opts.router.route({
      receiverProjectId: this.opts.projectId,
      receiverBotOpenId: this.botOpenId,
      topicId,
      mentions: [],
      // 交互卡片回调必然由发出该卡片的 Bot 专属接收
      mentionedBot: true,
      chatMode: topicId ? 'topic' : 'group',
    })
    if (!route) {
      this.opts.dedup.markSeen(dedupKey)
      return null
    }

    const formValue = evt.action.formValue ?? raw?.action?.form_value
    const cardAction: CardActionPayload = {
      value: evt.action.value,
      ...(evt.action.tag ? { tag: evt.action.tag } : {}),
      ...(evt.action.name ? { name: evt.action.name } : {}),
      ...(evt.action.option ? { option: evt.action.option } : {}),
      ...(formValue ? { formValue } : {}),
    }

    const deliveryMode = await this.resolveDeliveryMode(route.taskId)

    return {
      kind: 'card_action',
      projectId: route.projectId,
      ...(topicId ? { topicId } : {}),
      ...(route.taskId ? { taskId: route.taskId } : {}),
      isDefaultRoute: route.isDefaultRoute,
      text: '',
      attachments: [],
      cardAction,
      userId: evt.operator.openId,
      at: Date.now(),
      chatId: evt.chatId,
      messageId: evt.messageId,
      chatMode: topicId ? 'topic' : 'group',
      mentionedBot: true,
      ...(evt.operator.name ? { senderName: evt.operator.name } : {}),
      rawContentType: 'card_action',
      deliveryMode,
    }
  }

  /**
   * 业务处理成功后的回执：把这条入站事件记为已处理。
   *
   * 入站**消息**已在 `handleMessage` 里「收到即占位」，这里对它只是幂等刷新；
   * **卡片回调**仍走「成功才记账」—— 卡片失败需要用户能再点一次，提前占位会把
   * 重试按钮自己锁死。
   *
   * **可重复点击的动作**（`start-service`）不记账：记账就等于让那张卡片的按钮
   * 只能生效一次，而它本来就设计成「随时重开」。
   */
  markProcessed(message: InboundMessage): void {
    if (message.kind === 'card_action' && isRepeatableCardAction(message.cardAction?.value)) {
      return
    }
    const key = this.dedupKeyOf(message)
    if (key) this.opts.dedup.markSeen(key)
  }

  /**
   * 由入站事件自身重新算出它的去重键。
   *
   * 键必须可重算，否则「处理成功后再记账」无从下手 —— 这也是去重键
   * 不能带 `event_id` 的原因（见 `messageDedupKey`）。
   */
  private dedupKeyOf(message: InboundMessage): string | null {
    if (message.kind === 'card_action') {
      return cardDedupKey(
        this.opts.projectId,
        message.messageId,
        message.userId,
        message.cardAction?.value,
      )
    }
    if (message.kind === 'message') {
      return messageDedupKey(this.opts.projectId, message.messageId)
    }
    return null
  }

  private async resolveDeliveryMode(taskId: string | undefined): Promise<DeliveryMode> {
    if (!taskId) return 'normal'
    const busy = await this.opts.dispatcher.isBusy(taskId)
    return busy ? 'steer' : 'normal'
  }
}

