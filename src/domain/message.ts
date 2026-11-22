/**
 * 通信层消息模型与附件清单（docs/architecture.md §3、docs/framework.md §4.2）。
 *
 * 边界：纯类型，不负责解析原始事件（那是 lark/inbound.ts），不含 IO。
 */

/** 飞书群形态。topic = 话题群，一条话题就是一个任务 */
export type ChatMode = 'p2p' | 'group' | 'topic'

/**
 * 投递模式：
 * - normal: 目标任务空闲或新任务，正常投递
 * - steer: 检测到目标任务繁忙（DSH 运行中），标记自动插话投递
 */
export type DeliveryMode = 'normal' | 'steer'

/** 入站事件种类 */
export type InboundKind = 'message' | 'card_action'

/** 附件来源渠道 */
export type AttachmentSource =
  | 'direct'
  | 'burst'
  | 'reply'
  | 'merge_forward'
  | 'drive'

/** 单个已落盘并完成完整性校验的附件记录 */
export interface AttachmentFileRecord {
  originalName: string
  safeName: string
  /** 相对于 attachfile/<hash>/ 的路径 */
  relativePath: string
  /** 落盘绝对路径 */
  absolutePath: string
  size: number
  mimeType: string
  sha256: string
  kind: 'image' | 'file' | 'audio' | 'video'
  source: AttachmentSource
  sourceMessageId?: string
  /** 仅压缩包存在：extracted = 已安全解压，fallback_raw = 解压失败/加密/越界回退保留原 .zip */
  archiveStatus?: 'extracted' | 'fallback_raw'
  extractedFiles?: string[]
  fallbackReason?: string
}

/** 写入 attachfile/<hash>/manifest.json 的原子清单 */
export interface AttachmentBundleManifest {
  /** sha256(platformMessageId).slice(0, 12) */
  hash: string
  messageId: string
  projectId: string
  taskId?: string
  /** true 表示当前暂存于 _staging/attachfile/<hash>/，待 promoteAttachmentsToTask 迁入 */
  staged: boolean
  dirPath: string
  status: 'ready'
  createdAt: number
  files: AttachmentFileRecord[]
}

/** 交互卡片回调负载（含按钮 value 与 CardKit 2.0 表单 form_value） */
export interface CardActionPayload {
  value: unknown
  tag?: string
  name?: string
  option?: string
  formValue?: Record<string, unknown>
}

/** 被引用消息的摘要上下文 */
export interface QuotedMessageRef {
  messageId: string
  senderId?: string
  msgType?: string
  content: string
}

/**
 * 归一化后的入站消息：支持普通文本、富文本、卡片展开、合并转发、交互卡片点击与完整附件清单。
 */
export interface InboundMessage {
  kind: InboundKind
  projectId: string
  /** 话题 id（omt_…）；话题外的消息没有 */
  topicId?: string
  /** 命中 L1 active-tasks.md 绑定时的任务 id；未绑定时为 undefined */
  taskId?: string
  /** 非 @ 消息走全局 defaultProjectId 兜底时为 true */
  isDefaultRoute: boolean
  /** 已剥离 @bot 占位符的正文 */
  text: string
  /** 已完成下载屏障与校验的全部附件记录 */
  attachments: AttachmentFileRecord[]
  /** 本条回复的附件目录清单（有附件时存在） */
  attachmentBundle?: AttachmentBundleManifest
  /** 交互卡片回调负载（kind === 'card_action' 时存在） */
  cardAction?: CardActionPayload
  /** 引用回复的父消息上下文 */
  quoted?: QuotedMessageRef
  /** 发送者 / 点击者 open_id（ou_…） */
  userId: string
  /** 发送时间（毫秒时间戳） */
  at: number
  chatId: string
  messageId: string
  chatMode: ChatMode
  mentionedBot: boolean
  senderName?: string
  rawContentType?: string
  /** 是否需要插话投递 */
  deliveryMode: DeliveryMode
}

/** 出站文件负载（可 JSON 序列化，供 outbox.jsonl 断连持久化） */
export interface OutboundFileContent {
  /** 本地文件绝对路径（发送时读取为 Buffer 上传） */
  filePath?: string
  /** Base64 编码的文件字节（无本地路径时使用） */
  base64?: string
  /** 发送到飞书的文件名 */
  fileName: string
}

/** 出站图片负载（可 JSON 序列化，供 outbox.jsonl 断连持久化） */
export interface OutboundImageContent {
  /** 本地图片绝对路径（发送时读取为 Buffer 上传） */
  filePath?: string
  /** Base64 编码的图片字节（无本地路径时使用） */
  base64?: string
}

export type OutboundFormat = 'text' | 'markdown' | 'card' | 'file' | 'image'

/** 出站标准消息（经 outbox 持久化保序投递） */
export interface OutboundMessage {
  projectId: string
  /** 目标任务 ID；传入时出站层自动解析绑定话题并强制在话题内回复 */
  taskId?: string
  chatId: string
  /** 目标话题 ID（omt_…），便于审计与排错 */
  topicId?: string
  replyToMessageId?: string
  replyInThread?: boolean
  format: OutboundFormat
  content: string | object | OutboundFileContent | OutboundImageContent
  /** 若填写则对已有卡片消息原地更新，而非新发消息 */
  updateMessageId?: string
}

/**
 * 工人产出：由 bot 之手转述，形态是
 * `[agent 名] 我完成了，交给 agent 名2。`（docs/architecture.md §3）
 */
export interface WorkerReport {
  agent: string
  nextAgent: string
  summary: string
}
