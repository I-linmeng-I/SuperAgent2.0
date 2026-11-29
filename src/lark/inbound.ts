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

function extractEventId(raw: unknown): string | undefined {
  const obj = raw as { header?: { event_id?: unknown }; event_id?: unknown } | undefined
  if (typeof obj?.header?.event_id === 'string') return obj.header.event_id
  if (typeof obj?.event_id === 'string') return obj.event_id
  return undefined
}

export class InboundHandler {
  private botOpenId?: string

  constructor(private readonly opts: InboundHandlerOptions) {
    this.botOpenId = opts.botOpenId
  }

  setBotOpenId(openId: string): void {
    this.botOpenId = openId
  }

  async handleMessage(
    msg: NormalizedMessage,
    client: InboundClientCapabilities,
  ): Promise<InboundMessage | null> {
    // 飞书机器人消息在事件/REST 中 senderType 可能为 'bot' 或 'app'，一律拦截防机器人互回循环
    if (msg.senderIsBot === true || msg.senderType === 'bot' || msg.senderType === 'app') return null
    if (msg.senderId?.startsWith('cli_')) return null
    if (this.botOpenId && this.opts.dedup.isSelfMessage(msg.senderId, this.botOpenId)) return null

    const eventId = extractEventId(msg.raw)
    const dedupKey = `${this.opts.projectId}:msg:${eventId ?? msg.messageId}`
    if (this.opts.dedup.isDuplicate(dedupKey)) return null

    const downloadableResources = (msg.resources ?? []).filter(
      (r): r is ResourceDescriptor & { type: 'image' | 'file' | 'audio' | 'video' } =>
        r.type !== 'sticker',
    )

    // 独立文件/图片/视频连发缓冲：
    // 飞书群聊发文件无法附带文字和 @，当收到无文本、无 @bot 且带附件的消息时，
    // 先按 (chatId, threadId, senderId) 存入连发聚合区，等待紧随其后的文字指令一起打包下载。
    const hasMention = msg.mentionedBot || (msg.mentions?.length ?? 0) > 0
    if (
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
    if (!route) return null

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
    const eventToken = raw?.header?.event_id ?? raw?.token
    if (eventToken) {
      const dedupKey = `${this.opts.projectId}:card:${eventToken}`
      if (this.opts.dedup.isDuplicate(dedupKey)) return null
    }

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
    if (!route) return null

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

  private async resolveDeliveryMode(taskId: string | undefined): Promise<DeliveryMode> {
    if (!taskId) return 'normal'
    const busy = await this.opts.dispatcher.isBusy(taskId)
    return busy ? 'steer' : 'normal'
  }
}

