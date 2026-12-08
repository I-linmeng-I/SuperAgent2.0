import type { CardActionEvent, NormalizedMessage } from '@larksuite/channel'
import type { ProjectConfig } from '../config/project.js'
import type {
  BotWsState,
  ChannelStateSnapshot,
  ChannelStatusEvent,
  PermissionCheckResult,
  ProjectChannelStatus,
} from '../domain/channel-status.js'
import type {
  AttachmentBundleManifest,
  InboundMessage,
  OutboundMessage,
} from '../domain/message.js'
import type {
  AskUserInput,
  LarkPort,
  MergeCardInput,
  OpenTaskTopicInput,
  OpenTaskTopicResult,
  RelayUserMessageToTaskInput,
  SendToTaskInput,
  SessionDispatchPort,
  TopicBinding,
  TopicBindingPort,
  WorkerReportInput,
} from '../domain/ports.js'
import { AttachmentService, BurstAttachmentBuffer } from './attachments.js'
import { RealLarkBotClient, type LarkBotClient } from './client.js'
import { Dedup } from './dedup.js'
import { InboundHandler } from './inbound.js'
import { Outbox } from './outbox.js'
import { OutboundHandler } from './outbound.js'
import { PermissionInspector } from './permissions.js'
import { Router } from './routing.js'
import { StatusHub } from './status-hub.js'
import { TopicBindingFilePort } from './topic-binding-file.js'

export interface ReconnectPolicy {
  /** 是否开启自动重连，默认 true */
  enabled?: boolean
  /** 首次重试延迟（毫秒），默认 1000 */
  baseDelayMs?: number
  /** 重试延迟上限（毫秒），默认 30000 */
  maxDelayMs?: number
  /** reconnecting 状态下多久没有恢复就主动断开重连（毫秒），默认 60000；0 关闭 */
  staleTimeoutMs?: number
  /** SDK keepalive 探活间隔（毫秒），默认 15000 */
  keepaliveIntervalMs?: number
}

export interface LarkCommLayerOptions {
  projects: ProjectConfig[]
  defaultProjectId: string
  dataDir?: string
  topicBindings?: TopicBindingPort
  dispatcher?: SessionDispatchPort
  statusHub?: StatusHub
  clientFactory?: (project: ProjectConfig) => LarkBotClient
  dedupTtlMs?: number
  burstWindowMs?: number
  /** 为 true 时，首个连接失败直接抛错；默认 false（记录 error 状态并进入自动重连） */
  failFastOnConnect?: boolean
  /** 自动重连与 SDK keepalive 策略 */
  reconnect?: ReconnectPolicy
  onPermissionAlert?: (result: PermissionCheckResult) => void
}

interface ProjectRuntime {
  project: ProjectConfig
  client: LarkBotClient
  outbox: Outbox
  burstBuffer: BurstAttachmentBuffer
  inbound: InboundHandler
  unsubscribers: Array<() => void>
  /** stop() 后不再调度任何重连 */
  stopRequested: boolean
  /** 当前连续重连尝试次数 */
  reconnectAttempts: number
  /** 计划中的重连定时器 */
  reconnectTimer?: NodeJS.Timeout
  /** reconnecting 状态的看门狗 */
  staleTimer?: NodeJS.Timeout
  /** 防止 connect() 并发重入 */
  connecting: boolean
}

export function formatPermissionAlert(result: PermissionCheckResult): string {
  if (result.error) {
    return `[${result.projectId}] 飞书权限检查失败（${result.appId}）：${result.error}`
  }
  if (result.ok) {
    return `[${result.projectId}] 飞书权限检查通过（${result.appId}）。`
  }
  const missingList = result.missingRequired
    .map((s) => `- ${s.scope}（${s.description}）`)
    .join('\n')
  return `[${result.projectId}] 飞书应用 ${result.appId} 缺少必要权限，请在飞书开放平台开通并发布版本：\n${missingList}`
}

/**
 * 通信层总装配：管理多项目 Bot 连接、权限预检、L1 话题路由、附件下载屏障、
 * 繁忙自动插话检测、持久化 FIFO 离线出站队列与状态事件中心。
 */
export class LarkCommLayer implements LarkPort {
  private readonly dataDir: string
  private readonly projects: ProjectConfig[]
  private readonly defaultProjectId: string
  private readonly statusHub: StatusHub
  private readonly topicBindings: TopicBindingPort
  private readonly dispatcher: SessionDispatchPort
  private readonly attachments: AttachmentService
  private readonly dedup: Dedup
  private readonly router: Router
  private readonly outbound: OutboundHandler
  private readonly runtimes = new Map<string, ProjectRuntime>()
  private readonly failFastOnConnect: boolean
  private readonly onPermissionAlert?: (result: PermissionCheckResult) => void
  private readonly clientFactory: (project: ProjectConfig) => LarkBotClient
  private readonly reconnectEnabled: boolean
  private readonly reconnectBaseDelayMs: number
  private readonly reconnectMaxDelayMs: number
  private readonly staleTimeoutMs: number
  private readonly keepaliveIntervalMs: number
  private readonly permissionsChecked = new Set<string>()
  private messageHandler?: (message: InboundMessage) => Promise<void>
  private started = false

  constructor(opts: LarkCommLayerOptions) {
    if (!opts.projects.some((p) => p.id === opts.defaultProjectId)) {
      throw new Error(`defaultProjectId "${opts.defaultProjectId}" is not in projects list`)
    }
    this.dataDir = opts.dataDir ?? 'data'
    this.projects = opts.projects
    this.defaultProjectId = opts.defaultProjectId
    this.statusHub = opts.statusHub ?? new StatusHub()
    this.topicBindings = opts.topicBindings ?? new TopicBindingFilePort(this.dataDir)
    this.dispatcher = opts.dispatcher ?? { isBusy: async () => false }
    this.attachments = new AttachmentService(this.dataDir)
    this.dedup = new Dedup(opts.dedupTtlMs)
    this.router = new Router(this.defaultProjectId, this.topicBindings)
    this.failFastOnConnect = opts.failFastOnConnect ?? false
    this.onPermissionAlert = opts.onPermissionAlert
    this.reconnectEnabled = opts.reconnect?.enabled ?? true
    this.reconnectBaseDelayMs = opts.reconnect?.baseDelayMs ?? 1000
    this.reconnectMaxDelayMs = opts.reconnect?.maxDelayMs ?? 30000
    this.staleTimeoutMs = opts.reconnect?.staleTimeoutMs ?? 60000
    this.keepaliveIntervalMs = opts.reconnect?.keepaliveIntervalMs ?? 15000

    this.clientFactory =
      opts.clientFactory ??
      ((project: ProjectConfig) =>
        new RealLarkBotClient({
          appId: project.appId,
          appSecret: project.appSecret,
          keepalive: {
            enabled: true,
            intervalMs: this.keepaliveIntervalMs,
            onUnrecoverable: (err) => {
              const rt = this.runtimes.get(project.id)
              if (rt) {
                this.handleConnectionFailure(
                  rt,
                  err instanceof Error ? err : new Error(String(err)),
                )
              }
            },
          },
        }))

    for (const project of this.projects) {
      const client = this.clientFactory(project)
      const outbox = new Outbox(
        project.id,
        this.statusHub,
        async (msg) => {
          const rt = this.runtimes.get(project.id)
          if (!rt) {
            throw new Error(`Unknown projectId "${project.id}"`)
          }
          await rt.client.sendMessage(msg)
        },
        this.dataDir,
      )
      const burstBuffer = new BurstAttachmentBuffer(opts.burstWindowMs)
      const inbound = new InboundHandler({
        projectId: project.id,
        router: this.router,
        dedup: this.dedup,
        attachments: this.attachments,
        burstBuffer,
        dispatcher: this.dispatcher,
      })

      this.statusHub.updateStatus(project.id, {
        appId: project.appId,
        status: 'disconnected',
        pendingOutboxCount: 0,
        reconnectAttempts: 0,
        nextReconnectAt: null,
      })

      this.runtimes.set(project.id, {
        project,
        client,
        outbox,
        burstBuffer,
        inbound,
        unsubscribers: [],
        stopRequested: false,
        reconnectAttempts: 0,
        connecting: false,
      })
    }

    this.outbound = new OutboundHandler((projectId) => {
      const rt = this.runtimes.get(projectId)
      if (!rt) {
        throw new Error(`Unknown projectId "${projectId}"`)
      }
      return rt.outbox
    }, this.topicBindings)
  }

  async start(handler: (message: InboundMessage) => Promise<void>): Promise<void> {
    if (this.started) return
    this.messageHandler = handler
    this.started = true

    const connectedRuntimes: ProjectRuntime[] = []

    // 建立各项目 Bot 连接，记录自身 openId（用于拦自身消息）
    for (const rt of this.runtimes.values()) {
      rt.stopRequested = false
      await rt.outbox.init()
      rt.outbox.pause()
      this.bindClientEvents(rt)

      const ok = await this.connectRuntime(rt, true)
      if (ok) {
        connectedRuntimes.push(rt)
      } else if (this.failFastOnConnect) {
        throw new Error(`Bot connect failed for project "${rt.project.id}"`)
      }
    }

    // 首次连接成功后做权限预检（重连不重复做）
    for (const rt of connectedRuntimes) {
      if (!this.permissionsChecked.has(rt.project.id)) {
        this.permissionsChecked.add(rt.project.id)
        await this.checkPermissions(rt.project.id)
      }
    }
  }

  async stop(): Promise<void> {
    this.started = false
    for (const rt of this.runtimes.values()) {
      rt.stopRequested = true
      this.clearReconnectTimers(rt)
      rt.outbox.pause()
      for (const unsub of rt.unsubscribers) {
        unsub()
      }
      rt.unsubscribers = []
      await rt.client.disconnect().catch(() => {})
      this.statusHub.updateStatus(rt.project.id, {
        status: 'disconnected',
        reconnectAttempts: 0,
        nextReconnectAt: null,
      })
    }
  }

  /**
   * 连接监督器核心：尝试建立连接，成功则复位重试计数并恢复离线队列；失败则按指数退避安排重连。
   * @param initial 首次启动连接（用于区分 starting / reconnecting 状态）
   */
  private async connectRuntime(rt: ProjectRuntime, initial = false): Promise<boolean> {
    if (rt.stopRequested || rt.connecting) return false
    rt.connecting = true
    const retrying = !initial && rt.reconnectAttempts > 0
    this.statusHub.updateStatus(rt.project.id, {
      appId: rt.project.appId,
      status: retrying ? 'reconnecting' : 'starting',
      reconnectAttempts: rt.reconnectAttempts,
      nextReconnectAt: null,
    })

    try {
      await rt.client.connect()
      const identity = rt.client.getBotIdentity()
      if (identity?.openId) {
        rt.inbound.setBotOpenId(identity.openId)
      }
      rt.reconnectAttempts = 0
      this.statusHub.updateStatus(rt.project.id, {
        appId: rt.project.appId,
        status: 'connected',
        lastConnectedAt: Date.now(),
        reconnectAttempts: 0,
        nextReconnectAt: null,
      })
      this.applyWsSnapshot(rt)
      await rt.outbox.resume()
      return true
    } catch (err) {
      rt.outbox.pause()
      this.handleConnectionFailure(rt, err instanceof Error ? err : new Error(String(err)))
      return false
    } finally {
      rt.connecting = false
    }
  }

  /** 记录错误并按指数退避安排下一次重连（幂等：已有定时器时不重复安排） */
  private handleConnectionFailure(rt: ProjectRuntime, err: Error): void {
    if (rt.stopRequested) return
    rt.outbox.pause()
    this.statusHub.updateStatus(rt.project.id, {
      appId: rt.project.appId,
      status: 'error',
      lastError: { message: err.message, at: Date.now() },
      reconnectAttempts: rt.reconnectAttempts,
    })
    this.scheduleReconnect(rt)
  }

  private scheduleReconnect(rt: ProjectRuntime): void {
    if (rt.stopRequested || !this.reconnectEnabled || rt.reconnectTimer) return
    rt.reconnectAttempts += 1
    const exponent = Math.min(rt.reconnectAttempts - 1, 10)
    const delay = Math.min(
      this.reconnectMaxDelayMs,
      this.reconnectBaseDelayMs * 2 ** exponent,
    )
    const nextReconnectAt = Date.now() + delay
    this.statusHub.updateStatus(rt.project.id, {
      reconnectAttempts: rt.reconnectAttempts,
      nextReconnectAt,
    })
    rt.reconnectTimer = setTimeout(() => {
      rt.reconnectTimer = undefined
      void this.recoverRuntime(rt)
    }, delay)
    rt.reconnectTimer.unref?.()
  }

  /** 断开旧连接后重新建立（用于 keepalive 不可恢复、reconnecting 超时与手动重连） */
  private async recoverRuntime(rt: ProjectRuntime): Promise<void> {
    if (rt.stopRequested) return
    this.clearReconnectTimers(rt)
    try {
      await rt.client.disconnect()
    } catch {
      // 旧连接断开失败不阻塞重连
    }
    await this.connectRuntime(rt)
  }

  private clearReconnectTimers(rt: ProjectRuntime): void {
    if (rt.reconnectTimer) {
      clearTimeout(rt.reconnectTimer)
      rt.reconnectTimer = undefined
    }
    if (rt.staleTimer) {
      clearTimeout(rt.staleTimer)
      rt.staleTimer = undefined
    }
  }

  /** reconnecting 看门狗：超过 staleTimeoutMs 未恢复则主动断开重连 */
  private armStaleWatchdog(rt: ProjectRuntime): void {
    if (this.staleTimeoutMs <= 0 || rt.stopRequested || rt.staleTimer) return
    rt.staleTimer = setTimeout(() => {
      rt.staleTimer = undefined
      if (rt.stopRequested) return
      void this.recoverRuntime(rt)
    }, this.staleTimeoutMs)
    rt.staleTimer.unref?.()
  }

  /** 手动重连入口（供 Web 面板「重连」按钮与运维脚本使用） */
  async reconnectProject(projectId: string): Promise<void> {
    const rt = this.runtimes.get(projectId)
    if (!rt) {
      throw new Error(`Unknown projectId "${projectId}"`)
    }
    await this.recoverRuntime(rt)
  }

  private applyWsSnapshot(rt: ProjectRuntime): void {
    const snap = rt.client.getConnectionStatus?.()
    if (!snap) return
    this.statusHub.updateStatus(rt.project.id, {
      wsState: snap.state as BotWsState,
      nextReconnectAt: snap.nextConnectTime ?? null,
      reconnectAttempts: snap.reconnectAttempts ?? rt.reconnectAttempts,
    })
  }

  /** 供 Web 面板拉取：所有项目 Bot 的连接状态 + 派生健康度 */
  getChannelStates(): ChannelStateSnapshot[] {
    return this.statusHub.getAllStatuses().map((s) => ({
      ...s,
      health: s.status === 'connected' ? 'ok' : s.status === 'error' || s.status === 'disconnected' ? 'down' : 'degraded',
    }))
  }

  /** 供 Web 面板实时订阅（同 onStatusChange，语义化别名） */
  onChannelStateChange(listener: (event: ChannelStatusEvent) => void): () => void {
    return this.statusHub.onStatusChange(listener)
  }

  async openTaskTopic(input: OpenTaskTopicInput): Promise<OpenTaskTopicResult> {
    const rt = this.runtimes.get(input.projectId)
    if (!rt) {
      throw new Error(`Unknown projectId "${input.projectId}"`)
    }
    const replyRes = await rt.client.replyInThread({
      replyToMessageId: input.triggerMessageId,
      text: input.initialText,
    })
    const topicId =
      replyRes.threadId ??
      (await rt.client.lookupMessageThreadId?.(replyRes.messageId)) ??
      `omt_${input.triggerMessageId}`
    const rootMessageId = replyRes.rootId ?? input.triggerMessageId
    const binding: TopicBinding = {
      projectId: input.projectId,
      taskId: input.taskId,
      topicId,
      chatId: input.chatId,
      rootMessageId,
      ...(input.title ? { title: input.title } : {}),
    }
    await this.topicBindings.saveBinding(binding)
    if (input.stagingAttachmentHash) {
      await this.attachments.promoteAttachmentsToTask(
        input.projectId,
        input.taskId,
        input.stagingAttachmentHash,
      )
    }
    return {
      binding,
      replyMessageId: replyRes.messageId,
    }
  }

  async relayUserMessageToTask(input: RelayUserMessageToTaskInput): Promise<void> {
    await this.outbound.sendToTask({
      projectId: input.projectId,
      taskId: input.taskId,
      format: 'text',
      content: `[user] ${input.text}`,
    })
    if (input.stagingAttachmentHash) {
      await this.attachments.promoteAttachmentsToTask(
        input.projectId,
        input.taskId,
        input.stagingAttachmentHash,
      )
    }
  }

  async sendToTask(input: SendToTaskInput): Promise<void> {
    await this.outbound.sendToTask(input)
  }

  async send(message: OutboundMessage): Promise<void> {
    await this.outbound.send(message)
  }

  async sendWorkerReport(input: WorkerReportInput): Promise<void> {
    await this.outbound.sendWorkerReport(input)
  }

  async askUser(input: AskUserInput): Promise<void> {
    await this.outbound.askUser(input)
  }

  async sendMergeCard(input: MergeCardInput): Promise<void> {
    await this.outbound.sendMergeCard(input)
  }

  async promoteAttachmentsToTask(
    projectId: string,
    taskId: string,
    hash: string,
  ): Promise<AttachmentBundleManifest | undefined> {
    return this.attachments.promoteAttachmentsToTask(projectId, taskId, hash)
  }

  async saveTopicBinding(binding: TopicBinding): Promise<void> {
    await this.topicBindings.saveBinding(binding)
  }

  async getTopicBinding(topicId: string): Promise<TopicBinding | undefined> {
    return this.topicBindings.getBinding(topicId)
  }

  async getTopicBindingByTask(projectId: string, taskId: string): Promise<TopicBinding | undefined> {
    return this.topicBindings.getBindingByTask(projectId, taskId)
  }

  getStatus(projectId: string): ProjectChannelStatus | undefined {
    return this.statusHub.getStatus(projectId)
  }

  getAllStatuses(): ProjectChannelStatus[] {
    return this.statusHub.getAllStatuses()
  }

  onStatusChange(listener: (event: ChannelStatusEvent) => void): () => void {
    return this.statusHub.onStatusChange(listener)
  }

  updateStatus(projectId: string, patch: Partial<ProjectChannelStatus>): void {
    this.statusHub.updateStatus(projectId, patch)
  }

  async checkPermissions(projectId: string): Promise<PermissionCheckResult> {
    const rt = this.runtimes.get(projectId)
    if (!rt) {
      throw new Error(`Unknown projectId "${projectId}"`)
    }
    const inspector = new PermissionInspector({
      fetchScopes: async () => rt.client.fetchGrantedScopes(),
    })
    const result = await inspector.check(rt.project.id, rt.project.appId, rt.project.appSecret)
    this.statusHub.updateStatus(rt.project.id, { permissions: result })
    if (!result.ok) {
      this.onPermissionAlert?.(result)
    }
    return result
  }

  async checkAllPermissions(): Promise<PermissionCheckResult[]> {
    const results: PermissionCheckResult[] = []
    for (const projectId of this.runtimes.keys()) {
      results.push(await this.checkPermissions(projectId))
    }
    return results
  }

  /** 手动触发某个项目的队列恢复排空（如人工修复凭据或网络后） */
  async resumeOutbox(projectId: string): Promise<void> {
    const rt = this.runtimes.get(projectId)
    if (!rt) {
      throw new Error(`Unknown projectId "${projectId}"`)
    }
    await rt.outbox.resume()
  }

  getOutbox(projectId: string): Outbox {
    const rt = this.runtimes.get(projectId)
    if (!rt) {
      throw new Error(`Unknown projectId "${projectId}"`)
    }
    return rt.outbox
  }

  private bindClientEvents(rt: ProjectRuntime): void {
    if (rt.unsubscribers.length > 0) return

    const unsubMsg = rt.client.onMessage(async (msg: NormalizedMessage) => {
      this.statusHub.updateStatus(rt.project.id, { lastInboundAt: Date.now() })
      const inbound = await rt.inbound.handleMessage(msg, rt.client)
      if (!inbound) return
      this.clearConsumedBurstAttachments(inbound)
      await this.dispatchInbound(inbound)
    })

    const unsubCard = rt.client.onCardAction(async (evt: CardActionEvent) => {
      this.statusHub.updateStatus(rt.project.id, { lastInboundAt: Date.now() })
      const inbound = await rt.inbound.handleCardAction(evt, rt.client)
      if (!inbound) return
      await this.dispatchInbound(inbound)
    })

    const unsubReconnecting = rt.client.onReconnecting(() => {
      rt.outbox.pause()
      this.statusHub.updateStatus(rt.project.id, {
        status: 'reconnecting',
      })
      this.applyWsSnapshot(rt)
      this.armStaleWatchdog(rt)
    })

    const unsubReconnected = rt.client.onReconnected(() => {
      this.clearReconnectTimers(rt)
      rt.reconnectAttempts = 0
      this.statusHub.updateStatus(rt.project.id, {
        status: 'connected',
        lastConnectedAt: Date.now(),
        reconnectAttempts: 0,
        nextReconnectAt: null,
      })
      this.applyWsSnapshot(rt)
      void rt.outbox.resume()
    })

    const unsubError = rt.client.onError((err: Error) => {
      this.handleConnectionFailure(rt, err)
      this.applyWsSnapshot(rt)
    })

    rt.unsubscribers.push(unsubMsg, unsubCard, unsubReconnecting, unsubReconnected, unsubError)
  }

  private clearConsumedBurstAttachments(inbound: InboundMessage): void {
    const consumedIds = inbound.attachments
      .filter((a) => a.source === 'burst' && a.sourceMessageId)
      .map((a) => a.sourceMessageId!)
    if (consumedIds.length === 0) return
    for (const rt of this.runtimes.values()) {
      if (rt.project.id === inbound.projectId) continue
      rt.burstBuffer.removeByMessageIds(consumedIds)
    }
  }

  private async dispatchInbound(inbound: InboundMessage): Promise<void> {
    // 单一投递出口：一条入站消息只投递一次。
    // 业务入口（start 注册的 handler）是默认出口——它负责逐字落盘与语义判断，
    // 并依据 inbound.deliveryMode（normal / steer）自行决定是否插话执行层会话。
    // 只有在没有注册业务入口时，才直接投给执行层，避免投递丢失。
    if (this.messageHandler) {
      await this.messageHandler(inbound)
      return
    }
    if (this.dispatcher.dispatch) {
      await this.dispatcher.dispatch(inbound, { mode: inbound.deliveryMode })
    }
  }
}

export * from './attachments.js'
export * from './client.js'
export * from './dedup.js'
export * from './inbound.js'
export * from './outbox.js'
export * from './outbound.js'
export * from './permissions.js'
export * from './routing.js'
export * from './status-hub.js'
export * from './topic-binding-file.js'
