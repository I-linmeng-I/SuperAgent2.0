/**
 * 飞书 SDK 薄封装（docs/framework.md §4.3）。
 *
 * 只做四件事：建连、收事件、发消息、拉话题历史。
 * 不做消息格式（outbound.ts）、不做路由（routing.ts）、不做业务判断。
 *
 * SDK：@larksuite/channel（长连接 WebSocket）。
 * 关键选项都有上游实现与 README 依据，不是猜的：
 * - `policy.requireMention: true` → 群消息必须 @bot 才派发
 * - `policy.dmMode: 'disabled'` → 本项目不用私聊，私聊一律拒收
 * - `resolveChatMode: true` → 每条消息带上 p2p / group / topic，省一次 chat.get
 * - `includeRawEvent: true` → 保留 `sender.sender_type`，用于识别 bot 自己
 */

import {
  createLarkChannel,
  type LarkChannel,
  type LarkChannelOptions,
  type NormalizedMessage,
} from '@larksuite/channel'

export type TenantBrand = 'feishu' | 'lark'

const ENDPOINTS: Record<TenantBrand, string> = {
  feishu: 'https://open.feishu.cn',
  lark: 'https://open.larksuite.com',
}

export interface LarkCredentials {
  appId: string
  appSecret: string
  /** 默认 feishu（国内） */
  tenant?: TenantBrand
}

export interface ValidationResult {
  ok: boolean
  reason?: string
  botName?: string
  botOpenId?: string
}

/** 话题历史里的一条消息，已展开正文 */
export interface TopicMessage {
  messageId: string
  senderId: string
  senderType?: string
  createTime: number
  content: string
  contentType: string
}

export interface LarkClientOptions {
  credentials: LarkCredentials
  /** 入口消息（已被 SDK 按 @bot 过滤） */
  onMessage: (message: NormalizedMessage) => void | Promise<void>
  /** SDK 策略层拒收的消息（未 @bot、私聊等） */
  onReject?: (event: { chatId: string; messageId: string; reason: string }) => void
  /** 连接与 API 错误 */
  onError?: (error: unknown) => void
}

export interface LarkClient {
  readonly channel: LarkChannel
  connect(): Promise<void>
  disconnect(): Promise<void>
  /** 话题 id 兜底：事件丢 `thread_id` 时从原始消息取回 */
  lookupThreadId(messageId: string): Promise<string | undefined>
  /** 拉话题历史（architecture.md §5：读通道下钻要用） */
  listThreadMessages(threadId: string, maxMessages?: number): Promise<TopicMessage[]>
  /** 用 app 凭据换 tenant_access_token，验证凭据同时取 bot 名 */
  validateCredentials(): Promise<ValidationResult>
  /** 连接成功后才有 */
  botOpenId(): string | undefined
}

/** 拼装 SDK 选项。单独导出便于单测断言这些策略开关。 */
export function buildChannelOptions(credentials: LarkCredentials): LarkChannelOptions {
  const tenant = credentials.tenant ?? 'feishu'
  return {
    appId: credentials.appId,
    appSecret: credentials.appSecret,
    domain: ENDPOINTS[tenant],
    source: 'superagent',
    policy: {
      dmMode: 'disabled',
      requireMention: true,
      respondToMentionAll: false,
    },
    // 串行化由 flows 自己控制，SDK 侧不排队
    safety: { chatQueue: { enabled: false } },
    includeRawEvent: true,
    resolveChatMode: true,
    outbound: { streamThrottleMs: 400 },
    wsConfig: { pingTimeout: 3 },
    handshakeTimeoutMs: 8_000,
    httpTimeoutMs: 30_000,
    respectProxyEnv: true,
  }
}

const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]+$/

export function isOpenId(value: string): boolean {
  return OPEN_ID_RE.test(value)
}

export function createLarkClient(options: LarkClientOptions): LarkClient {
  const { credentials } = options
  const channel = createLarkChannel(buildChannelOptions(credentials))

  channel.on({
    message: async (msg) => {
      await options.onMessage(msg)
    },
    reject: (evt) => {
      options.onReject?.({ chatId: evt.chatId, messageId: evt.messageId, reason: evt.reason })
    },
    error: (err) => {
      options.onError?.(err)
    },
    // 断线重连由 SDK 自己处理；这里只上报，不接管、不重试
    reconnecting: () => {
      options.onError?.(new Error('lark websocket reconnecting'))
    },
    reconnected: () => undefined,
  })

  return {
    channel,
    connect: () => channel.connect(),
    disconnect: () => channel.disconnect(),

    async lookupThreadId(messageId: string): Promise<string | undefined> {
      try {
        const [parent] = await channel.fetchRawMessage(messageId)
        // SDK 的类型漏了 thread_id，但 API 实际返回它
        return (parent as { thread_id?: string } | undefined)?.thread_id
      } catch (err) {
        options.onError?.(err)
        return undefined
      }
    },

    async listThreadMessages(threadId: string, maxMessages = 200): Promise<TopicMessage[]> {
      const collected: TopicMessage[] = []
      let pageToken: string | undefined

      do {
        const res = (await channel.rawClient.im.v1.message.list({
          params: {
            container_id_type: 'thread',
            container_id: threadId,
            sort_type: 'ByCreateTimeAsc',
            page_size: 50,
            ...(pageToken !== undefined ? { page_token: pageToken } : {}),
          },
        })) as {
          data?: { items?: unknown[]; has_more?: boolean; page_token?: string }
        }

        const items = res.data?.items ?? []
        for (const item of items) {
          const message = toTopicMessage(item)
          if (message !== undefined) collected.push(message)
        }
        pageToken = res.data?.has_more === true ? res.data.page_token : undefined
      } while (pageToken !== undefined && collected.length < maxMessages)

      return collected.slice(0, maxMessages)
    },

    async validateCredentials(): Promise<ValidationResult> {
      return validateAppCredentials(credentials.appId, credentials.appSecret, credentials.tenant ?? 'feishu')
    },

    botOpenId(): string | undefined {
      return channel.botIdentity?.openId
    },
  }
}

/** 原始 items[] → TopicMessage；不认识的形状跳过，不猜 */
function toTopicMessage(item: unknown): TopicMessage | undefined {
  if (typeof item !== 'object' || item === null) return undefined
  const raw = item as {
    message_id?: string
    msg_type?: string
    create_time?: string
    sender?: { id?: string; sender_type?: string }
    body?: { content?: string }
  }
  if (typeof raw.message_id !== 'string') return undefined

  const createTime = Number(raw.create_time ?? 0)
  return {
    messageId: raw.message_id,
    senderId: raw.sender?.id ?? '',
    senderType: raw.sender?.sender_type,
    createTime: Number.isFinite(createTime) ? createTime : 0,
    content: extractBodyText(raw.msg_type ?? '', raw.body?.content),
    contentType: raw.msg_type ?? '',
  }
}

/** body.content 是 JSON 字符串；text/post 抽出纯文本，其余原样保留 */
function extractBodyText(msgType: string, content: string | undefined): string {
  if (content === undefined) return ''
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return content
  }
  if (typeof parsed === 'string') return parsed
  if (typeof parsed !== 'object' || parsed === null) return content

  const record = parsed as { text?: unknown }
  if (typeof record.text === 'string') return record.text
  return content
}

/**
 * 用 app 凭据换 tenant_access_token，顺带取 bot 显示名（失败不报错）。
 * 抄自上游 `src/utils/feishu-auth.ts`，仅去掉对上游配置类型的依赖。
 */
export async function validateAppCredentials(
  appId: string,
  appSecret: string,
  tenant: TenantBrand,
): Promise<ValidationResult> {
  const base = ENDPOINTS[tenant]

  let resp: Response
  try {
    resp = await fetch(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    })
  } catch (err) {
    return { ok: false, reason: `网络错误：${err instanceof Error ? err.message : String(err)}` }
  }
  if (!resp.ok) return { ok: false, reason: `HTTP ${resp.status}` }

  let data: { code?: number; msg?: string; tenant_access_token?: string }
  try {
    data = (await resp.json()) as typeof data
  } catch {
    return { ok: false, reason: '响应不是合法 JSON' }
  }
  if (data.code !== 0 || data.tenant_access_token === undefined) {
    return { ok: false, reason: `code=${data.code ?? '?'} msg=${data.msg ?? '<no msg>'}` }
  }

  const info = await fetchBotInfo(base, data.tenant_access_token).catch(() => undefined)
  return { ok: true, botName: info?.bot?.app_name, botOpenId: info?.bot?.open_id }
}

async function fetchBotInfo(
  base: string,
  token: string,
): Promise<{ bot?: { app_name?: string; open_id?: string } } | undefined> {
  const resp = await fetch(`${base}/open-apis/bot/v3/info`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!resp.ok) return undefined
  return (await resp.json()) as { bot?: { app_name?: string; open_id?: string } }
}
