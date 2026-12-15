import { promises as fs } from 'node:fs'
import {
  createLarkChannel,
  type ApiMessageItem,
  type BotAddedEvent,
  type BotIdentity,
  type CardActionEvent,
  type CardActionResponse,
  type LarkChannel,
  type NormalizedMessage,
  type SendOptions,
  type WSConnectionStatus,
} from '@larksuite/channel'
import type {
  OutboundFileContent,
  OutboundImageContent,
  OutboundMessage,
} from '../domain/message.js'
import type { DownloadedAttachmentData } from './attachments.js'
import { cardToPlainText } from './card-text.js'
import type { InboundClientCapabilities } from './inbound.js'
import { PermissionInspector, type AppSubscriptions } from './permissions.js'
import type { PermissionCheckResult } from '../domain/channel-status.js'

/**
 * 从 raw event payload 里取出撤回信息。
 *
 * `onRawEvent` 交出来的就是飞书原始事件体（`{ schema, event: {...} }`），不同版本
 * 偶尔会少一层 `event`，所以两种形状都试一遍。取不到 `message_id` 就当没发生。
 */
function extractRecalled(payload: unknown): MessageRecalledEvent | undefined {
  if (!payload || typeof payload !== 'object') return undefined
  const outer = payload as Record<string, unknown>
  const inner = outer['event']
  const raw = inner && typeof inner === 'object' ? (inner as Record<string, unknown>) : outer
  const messageId = typeof raw['message_id'] === 'string' ? raw['message_id'] : undefined
  if (!messageId) return undefined
  const chatId = typeof raw['chat_id'] === 'string' ? raw['chat_id'] : ''
  const recallType = typeof raw['recall_type'] === 'string' ? raw['recall_type'] : undefined
  return { messageId, chatId, ...(recallType ? { recallType } : {}) }
}

export interface LarkBotClientEvents {
  onMessage(handler: (msg: NormalizedMessage) => void | Promise<void>): () => void
  /**
   * 卡片按钮回调。飞书要求 3 秒内回包，handler 的返回值会原样作为回执
   * （toast / 卡片更新）发回飞书；返回 `undefined` 表示不回执。
   */
  onCardAction(
    handler: (evt: CardActionEvent) => void | CardActionResponse | Promise<void | CardActionResponse>,
  ): () => void
  /** bot 被拉进群（`im.chat.member.bot.added_v1`），用于项目↔群的一次性绑定 */
  onBotAdded(handler: (evt: BotAddedEvent) => void | Promise<void>): () => void
  /**
   * 用户撤回消息（`im.message.recalled_v1`）。SDK 未封装此事件，靠 raw event 通道订阅。
   * 只保证把「哪条消息被撤回」交出来，业务语义（回滚 / 忽略）由调用方决定。
   * Fake 客户端可不实现。
   */
  onMessageRecalled?(handler: (evt: MessageRecalledEvent) => void | Promise<void>): () => void
  onReconnecting(handler: () => void): () => void
  onReconnected(handler: () => void): () => void
  onError(handler: (err: Error) => void): () => void
}

export interface ReplyInThreadResult {
  messageId: string
  threadId?: string
  rootId?: string
}

/** 撤回事件里我们真正用得上的字段（payload 本身不带话题、不带操作者） */
export interface MessageRecalledEvent {
  messageId: string
  chatId: string
  /** `message_owner` / `group_owner` / …，仅用于日志 */
  recallType?: string
}

/** 单条消息撤回结果。`ok` 含「已被撤回」—— 对本次操作而言目标已达成。 */
export type RecallMessageResult =
  | { ok: true }
  | { ok: false; code?: number; message: string }

/** 卡片发送失败后重试前的等待：DNS 瞬断这类错误需要一点恢复时间，紧挨着重试命中率低 */
export const CARD_RETRY_DELAY_MS = 1_000

export function waitCardRetryDelay(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, CARD_RETRY_DELAY_MS))
}

/**
 * 这条发送失败是否因为「回复的那条消息已被撤回」。
 *
 * 飞书对此回 400 + `{code: 230011, msg: 'The message was withdrawn.'}`。SDK 的
 * `inferCode` 只把 230020/230017 认成 `target_revoked`，230011 落到 `format_error`，
 * 上层拿不到可用的语义，只能自己从响应体里认。
 *
 * 命中即代表这个任务的话题根已不存在 —— 再发一万次都是同一个 400。
 */
export function isReplyAnchorGone(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const data = (err as { response?: { data?: unknown } }).response?.data
  if (data && typeof data === 'object' && (data as { code?: unknown }).code === 230011) {
    return true
  }
  let body = ''
  try {
    body = typeof data === 'string' ? data : JSON.stringify(data ?? '')
  } catch {
    body = ''
  }
  const text = `${(err as { message?: unknown }).message ?? ''} ${body}`
  return /230011|message was withdrawn/i.test(text)
}

/**
 * 单项目 Bot 的通道客户端抽象（真实环境为 RealLarkBotClient，单测时换 Fake）。
 */
export interface LarkBotClient extends InboundClientCapabilities, LarkBotClientEvents {
  readonly appId: string
  connect(): Promise<void>
  disconnect(): Promise<void>
  /** 底层 WS 生命周期快照；Fake 客户端可不实现 */
  getConnectionStatus?(): WSConnectionStatus | undefined
  getBotIdentity(): BotIdentity | undefined
  sendMessage(message: OutboundMessage): Promise<{ messageId: string }>
  /** 撤回机器人自己发出的一条消息（飞书 `im.v1.message.delete`） */
  recallMessage(messageId: string): Promise<RecallMessageResult>
  /**
   * 对指定消息以话题模式回复（reply_in_thread: true），用于开新任务建话题并获取真实 thread_id。
   *
   * `card` 优先于 `text`：开场消息要带按钮（如「打开工作目录」），但建话题与拿
   * thread_id 只能走 `im.v1.message.reply`，而 `sendMessage` 的 `{card}` 走的是 create。
   */
  replyInThread(params: {
    replyToMessageId: string
    text?: string
    card?: object
  }): Promise<ReplyInThreadResult>
  fetchGrantedScopes(): Promise<string[]>
  /** 已订阅事件 / 卡片回调；拿不到的维度用 checked=false 标未知（Fake 客户端可不实现） */
  fetchSubscriptions?(): Promise<AppSubscriptions>
  /** 创建并发送 CardKit 2.0 流式卡片（返回 `cardId` 供后续局部流式更新） */
  createAndSendStreamingCard?(params: {
    chatId: string
    replyToMessageId?: string
    replyInThread?: boolean
    card: object
  }): Promise<{ cardId: string; messageId: string }>
  /** 流式更新指定富文本元素内容（`cardkit.v1.cardElement.content`） */
  streamCardElementContent?(
    cardId: string,
    elementId: string,
    content: string,
    sequence: number,
  ): Promise<void>
  /** 局部更新组件属性（如折叠 `collapsible_panel`：`cardkit.v1.cardElement.patch`） */
  patchCardElement?(
    cardId: string,
    elementId: string,
    partialElement: object,
    sequence: number,
  ): Promise<void>
  /** 更新卡片全局设置（如开关 `streaming_mode`：`cardkit.v1.card.settings`） */
  updateCardSettings?(cardId: string, settings: object, sequence: number): Promise<void>
  /** 在卡片（或容器组件）末尾追加组件（`cardkit.v1.cardElement.create`） */
  addCardElements?(
    cardId: string,
    targetElementId: string | undefined,
    elements: readonly object[],
    sequence: number,
  ): Promise<void>
  /** 删除指定组件（`cardkit.v1.cardElement.delete`，容器类组件连同内嵌组件一并删除） */
  deleteCardElement?(cardId: string, elementId: string, sequence: number): Promise<void>
}

function pickStrings(values: Array<string | undefined> | undefined): string[] {
  if (!values) return []
  return values.filter((value): value is string => typeof value === 'string' && value.length > 0)
}

/**
 * 事件订阅取并集：飞书返回的 `events` 是中文显示名（如「接收消息」），
 * 机器标识只在 `event_infos[].event_type` 里 —— 只看 `events` 会把已订阅判成缺失。
 */
export function pickEvents(
  labeled: string[] | undefined,
  infos: Array<{ event_type?: string }> | undefined,
): string[] {
  return pickStrings([...(infos ?? []).map((info) => info.event_type), ...(labeled ?? [])])
}

interface ManagedCardEntry {
  kind: 'card-id' | 'raw-card'
  cardId?: string
  sequence: number
}

async function resolveMediaBuffer(filePath?: string, base64?: string): Promise<Buffer> {
  if (base64) {
    return Buffer.from(base64, 'base64')
  }
  if (filePath) {
    return fs.readFile(filePath)
  }
  throw new Error('Outbound media requires either filePath or base64')
}

// ---------------------------------------------------------------------------
// 凭据级权限查询（不依赖长连接）
//
// 引导第二步要在「刚填完 App ID / Secret、服务还没重启」时就检测权限，此时 Bot
// 通道还没起来。这里把三个纯 HTTP 调用抽到模块级，`RealLarkBotClient` 与
// `inspectCredentialsPermissions()` 共用同一份实现，避免两套逻辑慢慢走偏。
// ---------------------------------------------------------------------------

export interface LarkCredentialOptions {
  appId: string
  appSecret: string
  /** 飞书域名，缺省 `https://open.feishu.cn` */
  domain?: string
}

function credentialsBaseUrl(domain?: string): string {
  return (domain ?? 'https://open.feishu.cn').replace(/\/$/, '')
}

async function fetchTenantAccessTokenHttp(
  baseUrl: string,
  appId: string,
  appSecret: string,
): Promise<string> {
  const resp = await fetch(`${baseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  })
  if (!resp.ok) {
    throw new Error(`Feishu tenant_access_token failed: HTTP ${resp.status}`)
  }
  const data = (await resp.json()) as {
    code?: number
    msg?: string
    tenant_access_token?: string
  }
  if (data.code !== 0 || !data.tenant_access_token) {
    throw new Error(`Feishu tenant_access_token failed: code=${data.code} msg=${data.msg ?? ''}`)
  }
  return data.tenant_access_token
}

async function fetchAppInfoScopesHttp(
  baseUrl: string,
  appId: string,
  token: string,
): Promise<string[]> {
  const resp = await fetch(
    `${baseUrl}/open-apis/application/v6/applications/${encodeURIComponent(appId)}?lang=zh_cn`,
    { headers: { Authorization: `Bearer ${token}` } },
  )
  if (!resp.ok) {
    throw new Error(`Feishu application.get failed: HTTP ${resp.status}`)
  }
  const data = (await resp.json()) as {
    code?: number
    msg?: string
    data?: { app?: { scopes?: Array<{ scope?: string }> } }
  }
  if (data.code !== 0) {
    throw new Error(`Feishu application.get failed: code=${data.code} msg=${data.msg ?? ''}`)
  }
  const scopes = data.data?.app?.scopes ?? []
  return scopes.map((s) => s.scope).filter((s): s is string => typeof s === 'string' && s.length > 0)
}

interface AppVersionItemHttp {
  status?: number
  events?: string[]
  event_infos?: Array<{ event_type?: string }>
  callbacks?: string[]
  callback?: { subscribed_callbacks?: string[] }
  callback_info?: { subscribed_callbacks?: string[] }
  scopes?: Array<{ scope?: string }>
}

interface AppVersionInfoHttp {
  events: string[]
  eventsChecked: boolean
  callbacks: string[]
  callbacksChecked: boolean
  scopes: string[]
}

/**
 * 版本列表里的订阅与权限。
 *
 * 「应用信息」接口返回的 `scopes` 有时滞后（刚开通 / 刚发布的权限不一定立刻出现），
 * 而版本接口带着每个版本的 `scopes`、事件（`event_infos`）和部分场景下的回调配置。
 * 权限取**所有版本**的并集（刚开的权限可能还在草稿版本里），事件与回调取最新版本。
 */
async function fetchAppVersionInfoHttp(
  baseUrl: string,
  appId: string,
  token: string,
): Promise<AppVersionInfoHttp> {
  const resp = await fetch(
    `${baseUrl}/open-apis/application/v6/applications/${encodeURIComponent(
      appId,
    )}/app_versions?lang=zh_cn&page_size=20&order=0`,
    { headers: { Authorization: `Bearer ${token}` } },
  )
  if (!resp.ok) throw new Error(`Feishu app_versions failed: HTTP ${resp.status}`)
  const data = (await resp.json()) as {
    code?: number
    msg?: string
    data?: { items?: AppVersionItemHttp[] }
  }
  if (data.code !== 0) {
    throw new Error(`Feishu app_versions failed: code=${data.code} msg=${data.msg ?? ''}`)
  }
  const items = data.data?.items ?? []
  // 只认审核通过（status=1）的版本；没有则退回列表首个（与开发者后台看到的顺序一致）
  const latest = items.find((item) => item.status === 1) ?? items[0]
  const scopes = pickStrings(
    items.flatMap((item) => (item.scopes ?? []).map((scope) => scope.scope)),
  )
  if (!latest) {
    return { events: [], eventsChecked: false, callbacks: [], callbacksChecked: false, scopes }
  }
  const callbacks = pickStrings(
    latest.callbacks ?? latest.callback?.subscribed_callbacks ?? latest.callback_info?.subscribed_callbacks,
  )
  return {
    events: pickEvents(latest.events, latest.event_infos),
    eventsChecked: latest.events !== undefined || latest.event_infos !== undefined,
    callbacks,
    callbacksChecked:
      latest.callbacks !== undefined ||
      latest.callback !== undefined ||
      latest.callback_info !== undefined,
    scopes,
  }
}

async function fetchGrantedScopesHttp(
  baseUrl: string,
  appId: string,
  token: string,
): Promise<string[]> {
  let appScopes: string[] | undefined
  let versionScopes: string[] = []
  let firstError: unknown
  try {
    appScopes = await fetchAppInfoScopesHttp(baseUrl, appId, token)
  } catch (error) {
    firstError = error
  }
  try {
    versionScopes = (await fetchAppVersionInfoHttp(baseUrl, appId, token)).scopes
  } catch (error) {
    firstError ??= error
  }
  if (appScopes === undefined && versionScopes.length === 0) {
    throw firstError ?? new Error('Feishu 应用权限查询失败')
  }
  return pickStrings([...(appScopes ?? []), ...versionScopes])
}

async function fetchInstalledAppSubscriptionHttp(
  baseUrl: string,
  appId: string,
  token: string,
): Promise<AppSubscriptions | undefined> {
  const resp = await fetch(
    `${baseUrl}/open-apis/application/v6/applications?lang=zh_cn&page_size=50`,
    { headers: { Authorization: `Bearer ${token}` } },
  )
  if (!resp.ok) return undefined
  const data = (await resp.json()) as {
    code?: number
    msg?: string
    data?: {
      app_list?: Array<{
        app_id?: string
        event?: { subscribed_events?: string[] }
        callback?: { subscribed_callbacks?: string[] }
        callback_info?: { subscribed_callbacks?: string[] }
        event_infos?: Array<{ event_type?: string }>
      }>
      items?: Array<{
        app_id?: string
        event?: { subscribed_events?: string[] }
        callback?: { subscribed_callbacks?: string[] }
        callback_info?: { subscribed_callbacks?: string[] }
        event_infos?: Array<{ event_type?: string }>
      }>
    }
  }
  if (data.code !== 0) return undefined
  const apps = data.data?.app_list ?? data.data?.items ?? []
  const app = apps.find((item) => item.app_id === appId)
  // 企业安装列表里通常只有应用基础信息，没有订阅字段 —— 没有就老老实实标「未知」，
  // 否则会把「没这个字段」当成「一条都没订」，全判成缺失。
  if (!app) return undefined
  const hasEventInfo = app.event !== undefined || app.event_infos !== undefined
  const hasCallbackInfo = app.callback !== undefined || app.callback_info !== undefined
  if (!hasEventInfo && !hasCallbackInfo) return undefined
  return {
    events: pickEvents(app.event?.subscribed_events, app.event_infos),
    callbacks: pickStrings(
      app.callback?.subscribed_callbacks ?? app.callback_info?.subscribed_callbacks,
    ),
    eventsChecked: hasEventInfo,
    callbacksChecked: hasCallbackInfo,
  }
}

async function fetchAppSubscriptionsHttp(
  baseUrl: string,
  appId: string,
  token: string,
): Promise<AppSubscriptions> {
  const installed = await fetchInstalledAppSubscriptionHttp(baseUrl, appId, token).catch(
    () => undefined,
  )
  const version = await fetchAppVersionInfoHttp(baseUrl, appId, token).catch(() => undefined)
  if (!installed && !version) {
    return { events: [], callbacks: [], eventsChecked: false, callbacksChecked: false }
  }
  const events = pickStrings([...(installed?.events ?? []), ...(version?.events ?? [])])
  const callbacks = pickStrings([
    ...(installed?.callbacks ?? []),
    ...(version?.callbacks ?? []),
    // 有些返回把卡片回调也混在事件清单里；看到它就说明回调订阅过
    ...events.filter((event) => event === 'card.action.trigger'),
  ])
  return {
    events,
    callbacks,
    eventsChecked: installed?.eventsChecked === true || version?.eventsChecked === true,
    callbacksChecked:
      installed?.callbacksChecked === true ||
      version?.callbacksChecked === true ||
      callbacks.length > 0,
  }
}

/**
 * 用一组 App ID / Secret 直接预检权限，**不依赖已连接的 Bot 通道**。
 *
 * 供新手引导第二步使用：项目刚建好、服务还没重启时，用填进来的凭据打一次飞书
 * 三个只读接口，就能知道「哪些权限 / 事件还缺」，从而只让用户补缺的那几项。
 * 失败（凭据错 / 网络不通）不抛，交给 `PermissionInspector` 归一成 `ok:false` + 原因。
 */
export async function inspectCredentialsPermissions(
  opts: LarkCredentialOptions,
): Promise<PermissionCheckResult> {
  const baseUrl = credentialsBaseUrl(opts.domain)
  let tokenPromise: Promise<string> | undefined
  const token = (): Promise<string> =>
    (tokenPromise ??= fetchTenantAccessTokenHttp(baseUrl, opts.appId, opts.appSecret))
  const inspector = new PermissionInspector({
    fetchScopes: async () => fetchGrantedScopesHttp(baseUrl, opts.appId, await token()),
    fetchSubscriptions: async () => fetchAppSubscriptionsHttp(baseUrl, opts.appId, await token()),
  })
  return inspector.check('', opts.appId, opts.appSecret)
}

export interface BotCredentialInfo {
  appId: string
  /** 机器人（应用）名称；拿不到时为空串 */
  name: string
}

/** `bot/v3/info` 与 `application.get` 都认的字段：拿到名字优先用前者 */
async function fetchBotNameHttp(baseUrl: string, token: string): Promise<string | undefined> {
  try {
    const resp = await fetch(`${baseUrl}/open-apis/bot/v3/info`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    if (!resp.ok) return undefined
    const data = (await resp.json()) as {
      code?: number
      bot?: { app_name?: string }
      data?: { bot?: { app_name?: string } }
    }
    const name = data.bot?.app_name ?? data.data?.bot?.app_name
    return typeof name === 'string' && name.trim() ? name.trim() : undefined
  } catch {
    return undefined
  }
}

async function fetchAppNameHttp(
  baseUrl: string,
  appId: string,
  token: string,
): Promise<string | undefined> {
  try {
    const resp = await fetch(
      `${baseUrl}/open-apis/application/v6/applications/${encodeURIComponent(appId)}?lang=zh_cn`,
      { headers: { Authorization: `Bearer ${token}` } },
    )
    if (!resp.ok) return undefined
    const data = (await resp.json()) as { code?: number; data?: { app?: { app_name?: string } } }
    const name = data.data?.app?.app_name
    return typeof name === 'string' && name.trim() ? name.trim() : undefined
  } catch {
    return undefined
  }
}

/**
 * 用一组凭据探一次「机器人信息」，只回报应用名 —— 兼作凭据校验。
 *
 * 飞书专门给「机器人信息」的接口是 `bot/v3/info`（返回 `app_name`）；应用没开机器人能力
 * 而拿不到时，退回 `application.get` 的 `app_name`。两者都取不到名字也不算失败（凭据本身
 * 已被 token 校验过），只是名字留空。凭据错 / 网络不通会抛，由调用方归一成 `ok:false`。
 */
export async function checkBotCredentials(opts: LarkCredentialOptions): Promise<BotCredentialInfo> {
  const baseUrl = credentialsBaseUrl(opts.domain)
  const token = await fetchTenantAccessTokenHttp(baseUrl, opts.appId, opts.appSecret)
  const name = (await fetchBotNameHttp(baseUrl, token)) ?? (await fetchAppNameHttp(baseUrl, opts.appId, token)) ?? ''
  return { appId: opts.appId, name }
}

export interface RealLarkBotClientOptions {
  appId: string
  appSecret: string
  domain?: string
  connectTimeoutMs?: number
  httpTimeoutMs?: number
  /**
   * SDK 内置 keepalive 看门狗：独立定时器探测长连接，卡死时强制重连。
   * 默认开启（15s 探测一次）；`onUnrecoverable` 在强制重连也失败时触发。
   */
  keepalive?: {
    enabled?: boolean
    intervalMs?: number
    onUnrecoverable?: (err: unknown) => void
  }
}

export interface IsolatedLarkCache {
  get(key: string | Symbol, options?: { namespace?: string }): Promise<any>
  set(
    key: string | Symbol,
    value: any,
    expire?: number,
    options?: { namespace?: string },
  ): Promise<boolean>
}

/**
 * 为每个 Bot 构造独立的内存缓存实例：
 * `@larksuite/channel` 未传入 `cache` 时会共用 `@larksuiteoapi/node-sdk` 的进程级全局 `internalCache`，
 * 且 `SeenCache` 固定使用 `namespace: "channel:seen"`。同进程多 Bot 同群场景下，
 * 先收到但路由忽略的 Bot 会抢先把 `messageId` 写入全局去重表，导致后到的目标 Bot 被 SDK 静默丢弃。
 */
export function createIsolatedMemoryCache(): IsolatedLarkCache {
  const store = new Map<string | Symbol, { value: unknown; expire?: number }>()
  const toKey = (key: string | Symbol, namespace?: string): string | Symbol =>
    namespace ? `${namespace}/${String(key)}` : key

  return {
    async get(key, options) {
      const k = toKey(key, options?.namespace)
      const entry = store.get(k)
      if (!entry) return undefined
      if (entry.expire !== undefined && entry.expire <= Date.now()) {
        store.delete(k)
        return undefined
      }
      return entry.value
    },
    async set(key, value, expire, options) {
      const k = toKey(key, options?.namespace)
      store.set(k, { value, ...(expire !== undefined ? { expire } : {}) })
      return true
    },
  }
}

/**
 * 基于 @larksuite/channel 的真实飞书客户端薄封装：
 * - 为每个 Bot 注入独立 cache，避免多 Bot 同进程在 SDK 全局 internalCache 上发生 SeenCache 串扰
 * - 关闭 safety.chatQueue，确保目标会话繁忙时入站不阻塞（支持自动插话）
 * - 开启 includeRawEvent 与 resolveChatMode，完整读取 CardKit 2.0 表单与话题模式
 * - 支持 text / markdown / CardKit 2.0 卡片发送（createCard + cardId 失败降级 raw card）与原地更新
 * - 支持消息资源下载、云空间文件下载、threadId 反查与应用权限查询
 */
export class RealLarkBotClient implements LarkBotClient {
  readonly appId: string
  private readonly appSecret: string
  private readonly baseUrl: string
  private readonly channel: LarkChannel
  private readonly managedCards = new Map<string, ManagedCardEntry>()
  private readonly threadIdCache = new Map<string, string>()

  constructor(opts: RealLarkBotClientOptions) {
    this.appId = opts.appId
    this.appSecret = opts.appSecret
    this.baseUrl = (opts.domain ?? 'https://open.feishu.cn').replace(/\/$/, '')
    this.channel = createLarkChannel({
      appId: opts.appId,
      appSecret: opts.appSecret,
      source: 'superagent-2.0',
      cache: createIsolatedMemoryCache(),
      policy: {
        dmMode: 'open',
        requireMention: false,
        respondToMentionAll: false,
      },
      safety: {
        chatQueue: { enabled: false },
      },
      includeRawEvent: true,
      resolveChatMode: true,
      keepalive: {
        enabled: opts.keepalive?.enabled ?? true,
        ...(opts.keepalive?.intervalMs !== undefined
          ? { intervalMs: opts.keepalive.intervalMs }
          : {}),
        ...(opts.keepalive?.onUnrecoverable
          ? { onUnrecoverable: opts.keepalive.onUnrecoverable }
          : {}),
      },
      ...(opts.connectTimeoutMs !== undefined ? { connectTimeoutMs: opts.connectTimeoutMs } : {}),
      ...(opts.httpTimeoutMs !== undefined ? { httpTimeoutMs: opts.httpTimeoutMs } : {}),
    })
  }

  get rawChannel(): LarkChannel {
    return this.channel
  }

  async connect(): Promise<void> {
    await this.channel.connect()
  }

  async disconnect(): Promise<void> {
    await this.channel.disconnect()
  }

  getBotIdentity(): BotIdentity | undefined {
    try {
      return this.channel.getBotIdentity()
    } catch {
      return this.channel.botIdentity
    }
  }

  getConnectionStatus(): WSConnectionStatus | undefined {
    try {
      return this.channel.getConnectionStatus()
    } catch {
      return undefined
    }
  }

  onMessage(handler: (msg: NormalizedMessage) => void | Promise<void>): () => void {
    return this.channel.on('message', handler)
  }

  onCardAction(
    handler: (evt: CardActionEvent) => void | CardActionResponse | Promise<void | CardActionResponse>,
  ): () => void {
    return this.channel.on('cardAction', handler)
  }

  onBotAdded(handler: (evt: BotAddedEvent) => void | Promise<void>): () => void {
    return this.channel.on('botAdded', async (evt) => {
      await handler(evt)
    })
  }

  onMessageRecalled(handler: (evt: MessageRecalledEvent) => void | Promise<void>): () => void {
    return this.channel.onRawEvent('im.message.recalled_v1', (payload) => {
      const evt = extractRecalled(payload)
      if (!evt) return
      return handler(evt)
    })
  }

  onReconnecting(handler: () => void): () => void {
    return this.channel.on('reconnecting', handler)
  }

  onReconnected(handler: () => void): () => void {
    return this.channel.on('reconnected', handler)
  }

  onError(handler: (err: Error) => void): () => void {
    return this.channel.on('error', (err) => handler(err))
  }

  async sendMessage(message: OutboundMessage): Promise<{ messageId: string }> {
    const sendOpts: SendOptions | undefined = message.replyToMessageId
      ? {
          replyTo: message.replyToMessageId,
          ...(message.replyInThread ? { replyInThread: true } : {}),
        }
      : undefined

    if (message.format === 'card') {
      // 卡片内容不是合法 JSON 时不得抛出：解析失败降级为文本发送，避免整条消息丢失
      // （原先解析在 try 之外，SyntaxError 会直接上抛，createCard / raw-card 两条兜底都不可达）。
      let cardObj: object
      try {
        cardObj =
          typeof message.content === 'string'
            ? (JSON.parse(message.content) as object)
            : message.content
      } catch {
        const res = await this.channel.send(
          message.chatId,
          {
            text:
              typeof message.content === 'string'
                ? message.content
                : JSON.stringify(message.content),
          },
          sendOpts,
        )
        return { messageId: res.messageId }
      }

      if (message.updateMessageId) {
        const entry = this.managedCards.get(message.updateMessageId)
        if (entry && entry.kind === 'card-id' && entry.cardId) {
          entry.sequence += 1
          await this.channel.updateCardById(entry.cardId, cardObj, entry.sequence)
        } else {
          await this.channel.updateCard(message.updateMessageId, cardObj)
        }
        return { messageId: message.updateMessageId }
      }

      // 连试两次（间隔 CARD_RETRY_DELAY_MS）：DNS 瞬断这类错误重试一次通常就能发出去，
      // 两次都失败才降级纯文本，避免一次抖动就把卡片踢成文本
      const sendCardOnce = async (): Promise<{ messageId: string }> => {
        const { cardId } = await this.channel.createCard(cardObj)
        try {
          const res = await this.channel.send(message.chatId, { cardId }, sendOpts)
          this.managedCards.set(res.messageId, { kind: 'card-id', cardId, sequence: 0 })
          return { messageId: res.messageId }
        } catch {
          const res = await this.channel.send(message.chatId, { card: cardObj }, sendOpts)
          this.managedCards.set(res.messageId, { kind: 'raw-card', cardId, sequence: 0 })
          return { messageId: res.messageId }
        }
      }
      let lastCardError: unknown
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          return await sendCardOnce()
        } catch (error) {
          lastCardError = error
          if (attempt === 1) {
            console.warn(
              `[lark] 卡片发送失败，${CARD_RETRY_DELAY_MS}ms 后重试一次：`,
              error instanceof Error ? error.message : error,
            )
            await waitCardRetryDelay()
          }
        }
      }
      // 卡片连续两次都发不出去（含被飞书拒收）：降级为纯文本，内容不变只去 markdown 标记
      const text = cardToPlainText(cardObj)
      if (text === '') throw lastCardError
      console.warn(
        '[lark] 卡片发送失败（已重试一次），降级为纯文本：',
        lastCardError instanceof Error ? lastCardError.message : lastCardError,
      )
      const res = await this.channel.send(message.chatId, { text }, sendOpts)
      return { messageId: res.messageId }
    }

    if (message.format === 'file') {
      const filePayload = message.content as OutboundFileContent
      const source = await resolveMediaBuffer(filePayload.filePath, filePayload.base64)
      const res = await this.channel.send(
        message.chatId,
        { file: { source, fileName: filePayload.fileName } },
        sendOpts,
      )
      return { messageId: res.messageId }
    }

    if (message.format === 'image') {
      const imagePayload = message.content as OutboundImageContent
      const source = await resolveMediaBuffer(imagePayload.filePath, imagePayload.base64)
      const res = await this.channel.send(message.chatId, { image: { source } }, sendOpts)
      return { messageId: res.messageId }
    }

    const bodyText =
      typeof message.content === 'string' ? message.content : JSON.stringify(message.content)

    if (message.format === 'markdown') {
      const res = await this.channel.send(message.chatId, { markdown: bodyText }, sendOpts)
      return { messageId: res.messageId }
    }

    const res = await this.channel.send(message.chatId, { text: bodyText }, sendOpts)
    return { messageId: res.messageId }
  }

  async createAndSendStreamingCard(params: {
    chatId: string
    replyToMessageId?: string
    replyInThread?: boolean
    card: object
  }): Promise<{ cardId: string; messageId: string }> {
    const sendOpts: SendOptions | undefined = params.replyToMessageId
      ? {
          replyTo: params.replyToMessageId,
          ...(params.replyInThread ? { replyInThread: true } : {}),
        }
      : undefined
    let lastError: unknown
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const { cardId } = await this.channel.createCard(params.card)
        const res = await this.channel.send(params.chatId, { cardId }, sendOpts)
        this.managedCards.set(res.messageId, { kind: 'card-id', cardId, sequence: 0 })
        return { cardId, messageId: res.messageId }
      } catch (error) {
        lastError = error
        if (attempt === 1) {
          console.warn(
            `[lark] 流式卡片创建/发送失败，${CARD_RETRY_DELAY_MS}ms 后重试一次：`,
            error instanceof Error ? error.message : error,
          )
          await waitCardRetryDelay()
        }
      }
    }
    throw lastError
  }

  async streamCardElementContent(
    cardId: string,
    elementId: string,
    content: string,
    sequence: number,
  ): Promise<void> {
    const resp = await this.channel.rawClient.cardkit.v1.cardElement.content({
      path: { card_id: cardId, element_id: elementId },
      data: { content, sequence },
    })
    if (resp?.code !== undefined && resp.code !== 0) {
      throw new Error(`cardElement.content failed: code=${resp.code} msg=${resp.msg ?? ''}`)
    }
  }

  async patchCardElement(
    cardId: string,
    elementId: string,
    partialElement: object,
    sequence: number,
  ): Promise<void> {
    const resp = await this.channel.rawClient.cardkit.v1.cardElement.patch({
      path: { card_id: cardId, element_id: elementId },
      data: { partial_element: JSON.stringify(partialElement), sequence },
    })
    if (resp?.code !== undefined && resp.code !== 0) {
      throw new Error(`cardElement.patch failed: code=${resp.code} msg=${resp.msg ?? ''}`)
    }
  }

  async updateCardSettings(cardId: string, settings: object, sequence: number): Promise<void> {
    const resp = await this.channel.rawClient.cardkit.v1.card.settings({
      path: { card_id: cardId },
      data: { settings: JSON.stringify(settings), sequence },
    })
    if (resp?.code !== undefined && resp.code !== 0) {
      throw new Error(`card.settings failed: code=${resp.code} msg=${resp.msg ?? ''}`)
    }
  }

  /** 在卡片（或 `targetElementId` 指定的容器组件）末尾追加组件 */
  async addCardElements(
    cardId: string,
    targetElementId: string | undefined,
    elements: readonly object[],
    sequence: number,
  ): Promise<void> {
    const resp = await this.channel.rawClient.cardkit.v1.cardElement.create({
      path: { card_id: cardId },
      data: {
        type: 'append',
        ...(targetElementId === undefined ? {} : { target_element_id: targetElementId }),
        sequence,
        elements: JSON.stringify(elements),
      },
    })
    if (resp?.code !== undefined && resp.code !== 0) {
      throw new Error(`cardElement.create failed: code=${resp.code} msg=${resp.msg ?? ''}`)
    }
  }

  /** 从卡片删除指定组件（容器类组件连同内嵌组件一并删除） */
  async deleteCardElement(cardId: string, elementId: string, sequence: number): Promise<void> {
    const resp = await this.channel.rawClient.cardkit.v1.cardElement.delete({
      path: { card_id: cardId, element_id: elementId },
      data: { sequence },
    })
    if (resp?.code !== undefined && resp.code !== 0) {
      throw new Error(`cardElement.delete failed: code=${resp.code} msg=${resp.msg ?? ''}`)
    }
  }

  async recallMessage(messageId: string): Promise<RecallMessageResult> {
    try {
      const resp = await this.channel.rawClient.im.v1.message.delete({
        path: { message_id: messageId },
      })
      const code = resp?.code
      // 230110 = 消息已被删除：对「撤回本轮」而言等价于成功
      if (code === undefined || code === 0 || code === 230110) return { ok: true }
      return {
        ok: false,
        ...(code === undefined ? {} : { code }),
        message: resp?.msg ?? '未知错误',
      }
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async replyInThread(params: {
    replyToMessageId: string
    text?: string
    card?: object
  }): Promise<ReplyInThreadResult> {
    const resp = await this.channel.rawClient.im.v1.message.reply({
      path: { message_id: params.replyToMessageId },
      data: params.card
        ? {
            msg_type: 'interactive',
            content: JSON.stringify(params.card),
            reply_in_thread: true,
          }
        : {
            msg_type: 'text',
            content: JSON.stringify({ text: params.text ?? '' }),
            reply_in_thread: true,
          },
    })
    if (resp.code !== undefined && resp.code !== 0) {
      throw new Error(`Feishu im.v1.message.reply failed: code=${resp.code} msg=${resp.msg ?? ''}`)
    }
    const messageId = resp.data?.message_id
    if (!messageId) {
      throw new Error('Feishu im.v1.message.reply returned no message_id')
    }
    const threadId = resp.data?.thread_id
    const rootId = resp.data?.root_id
    if (threadId) {
      this.threadIdCache.set(messageId, threadId)
      if (rootId) {
        this.threadIdCache.set(rootId, threadId)
      }
    }
    return {
      messageId,
      ...(threadId ? { threadId } : {}),
      ...(rootId ? { rootId } : {}),
    }
  }

  async downloadResource(
    messageId: string,
    fileKey: string,
    type: 'image' | 'file',
  ): Promise<DownloadedAttachmentData> {
    const res = await this.channel.downloadResourceWithMeta(messageId, fileKey, type)
    return {
      buffer: res.buffer,
      ...(res.contentType ? { contentType: res.contentType } : {}),
    }
  }

  async downloadDriveFile(fileToken: string): Promise<DownloadedAttachmentData> {
    const token = await this.fetchTenantAccessToken()
    const resp = await fetch(
      `${this.baseUrl}/open-apis/drive/v1/files/${encodeURIComponent(fileToken)}/download`,
      {
        headers: { Authorization: `Bearer ${token}` },
      },
    )
    if (!resp.ok) {
      throw new Error(`Feishu drive file download failed: HTTP ${resp.status}`)
    }
    const contentType = resp.headers.get('content-type')?.split(';')[0]?.trim()
    const contentLengthHeader = resp.headers.get('content-length')
    const expectedSize = contentLengthHeader ? Number(contentLengthHeader) : undefined
    const disposition = resp.headers.get('content-disposition') ?? ''
    const fileNameMatch =
      disposition.match(/filename\*=UTF-8''([^;\r\n]+)/i) ??
      disposition.match(/filename="?([^";\r\n]+)"?/i)
    const fileName = fileNameMatch?.[1] ? decodeURIComponent(fileNameMatch[1]) : undefined
    const arrayBuf = await resp.arrayBuffer()
    return {
      buffer: Buffer.from(arrayBuf),
      ...(contentType ? { contentType } : {}),
      ...(expectedSize !== undefined && Number.isFinite(expectedSize) ? { expectedSize } : {}),
      ...(fileName ? { fileName } : {}),
    }
  }

  async fetchRawMessage(messageId: string): Promise<ApiMessageItem[]> {
    return this.channel.fetchRawMessage(messageId, { cardContentType: 'user_card_content' })
  }

  async lookupMessageThreadId(messageId: string): Promise<string | undefined> {
    const cached = this.threadIdCache.get(messageId)
    if (cached) return cached
    try {
      const items = await this.channel.fetchRawMessage(messageId, { cardContentType: null })
      const first = items[0] as (ApiMessageItem & { thread_id?: string }) | undefined
      if (first?.thread_id) {
        this.threadIdCache.set(messageId, first.thread_id)
        return first.thread_id
      }
      return undefined
    } catch {
      return undefined
    }
  }

  async fetchGrantedScopes(): Promise<string[]> {
    const token = await this.fetchTenantAccessToken()
    return fetchGrantedScopesHttp(this.baseUrl, this.appId, token)
  }

  /**
   * 查已订阅的事件与卡片回调。
   *
   * 飞书没有「查本应用订阅配置」的统一接口，按可用的权限分两条路：
   * 1. `GET /application/v6/applications`（企业安装列表）同时带 `event` 与 `callback`，
   *    需要高级权限 `admin:app.info:readonly`；
   * 2. 退到 `GET /application/v6/applications/:app_id/app_versions`，只有 `events`，
   *    需要 `application:application:self_manage` 或 `application:application.app_version:readonly`。
   * 两条都不通就都标 checked=false —— 调用方据此提示「未确认」，不误判成缺失。
   */
  async fetchSubscriptions(): Promise<AppSubscriptions> {
    const token = await this.fetchTenantAccessToken()
    return fetchAppSubscriptionsHttp(this.baseUrl, this.appId, token)
  }

  private async fetchTenantAccessToken(): Promise<string> {
    return fetchTenantAccessTokenHttp(this.baseUrl, this.appId, this.appSecret)
  }
}
