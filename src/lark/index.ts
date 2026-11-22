import type { CardActionEvent, NormalizedMessage } from '@larksuite/channel'
import type { ProjectConfig } from '../config/project.js'
import type {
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
  /**
   * 跨 Bot 兜底仲裁窗口（ms）：当进程内存在多个项目 Bot 且默认仓库 Bot 准备按 isDefaultRoute 兜底派发时，
   * 等待极短窗口，若同群其他 Bot 认领了同一 messageId（显式 @ 或话题绑定），则立即取消默认兜底，彻底防双回复。
   * 单 Bot 场景或设为 0 时不等待。默认 300ms。
   */
  defaultRouteArbitrationMs?: number
  /** 为 true 时，若有 Bot 启动连接失败则直接抛错；默认 false（记录 error 状态，不影响其他项目 Bot） */
  failFastOnConnect?: boolean
  onPermissionAlert?: (result: PermissionCheckResult) => void
}

interface ProjectRuntime {
  project: ProjectConfig
  client: LarkBotClient
  outbox: Outbox
  burstBuffer: BurstAttachmentBuffer
  inbound: InboundHandler
  unsubscribers: Array<() => void>
}

interface PendingDefaultDispatch {
  timer: ReturnType<typeof setTimeout>
  cancel: () => void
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
  private readonly botOpenIdToProjectId = new Map<string, string>()
  private readonly defaultRouteArbitrationMs: number
  private readonly claimedMessageIds = new Map<string, number>()
  private readonly pendingDefaults = new Map<string, PendingDefaultDispatch>()
  private readonly failFastOnConnect: boolean
  private readonly onPermissionAlert?: (result: PermissionCheckResult) => void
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
    this.router = new Router(this.defaultProjectId, this.botOpenIdToProjectId, this.topicBindings)
    this.defaultRouteArbitrationMs =
      opts.defaultRouteArbitrationMs ?? (opts.projects.length > 1 ? 300 : 0)
    this.failFastOnConnect = opts.failFastOnConnect ?? false
    this.onPermissionAlert = opts.onPermissionAlert

    const clientFactory =
      opts.clientFactory ??
      ((project: ProjectConfig) =>
        new RealLarkBotClient({
          appId: project.appId,
          appSecret: project.appSecret,
        }))

    for (const project of this.projects) {
      const client = clientFactory(project)
      const outbox = new Outbox(
        project.id,
        this.statusHub,
        async (msg) => {
          await client.sendMessage(msg)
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
      })

      this.runtimes.set(project.id, {
        project,
        client,
        outbox,
        burstBuffer,
        inbound,
        unsubscribers: [],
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

    // Phase 1: 先建立全部 Bot 连接并注册所有 Bot 的 openId + name，避免跨 App @ 漏识别
    for (const rt of this.runtimes.values()) {
      await rt.outbox.init()
      rt.outbox.pause()
      this.statusHub.updateStatus(rt.project.id, {
        appId: rt.project.appId,
        status: 'starting',
      })

      try {
        await rt.client.connect()
        const identity = rt.client.getBotIdentity()
        if (identity) {
          this.router.registerBotIdentity(rt.project.id, {
            openId: identity.openId,
            name: identity.name,
          })
          if (identity.openId) {
            rt.inbound.setBotOpenId(identity.openId)
          }
        }

        const now = Date.now()
        this.statusHub.updateStatus(rt.project.id, {
          appId: rt.project.appId,
          status: 'connected',
          lastConnectedAt: now,
        })

        connectedRuntimes.push(rt)
      } catch (err) {
        rt.outbox.pause()
        this.statusHub.updateStatus(rt.project.id, {
          appId: rt.project.appId,
          status: 'error',
          lastError: {
            message: err instanceof Error ? err.message : String(err),
            at: Date.now(),
          },
        })
        if (this.failFastOnConnect) {
          throw err
        }
      }
    }

    // Phase 2: 全部身份注册完毕后再绑定事件、做权限预检并排空离线队列
    for (const rt of connectedRuntimes) {
      this.bindClientEvents(rt)
      await this.checkPermissions(rt.project.id)
      await rt.outbox.resume()
    }
  }

  async stop(): Promise<void> {
    this.started = false
    for (const pending of this.pendingDefaults.values()) {
      pending.cancel()
    }
    this.pendingDefaults.clear()
    for (const rt of this.runtimes.values()) {
      rt.outbox.pause()
      for (const unsub of rt.unsubscribers) {
        unsub()
      }
      rt.unsubscribers = []
      await rt.client.disconnect().catch(() => {})
      this.statusHub.updateStatus(rt.project.id, {
        status: 'disconnected',
      })
    }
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
    const unsubMsg = rt.client.onMessage(async (msg: NormalizedMessage) => {
      const inbound = await rt.inbound.handleMessage(msg, rt.client)
      if (!inbound) return
      await this.routeWithArbitration(inbound)
    })

    const unsubCard = rt.client.onCardAction(async (evt: CardActionEvent) => {
      const inbound = await rt.inbound.handleCardAction(evt, rt.client)
      if (!inbound) return
      await this.dispatchInbound(inbound)
    })

    const unsubReconnecting = rt.client.onReconnecting(() => {
      rt.outbox.pause()
      this.statusHub.updateStatus(rt.project.id, {
        status: 'reconnecting',
      })
    })

    const unsubReconnected = rt.client.onReconnected(() => {
      this.statusHub.updateStatus(rt.project.id, {
        status: 'connected',
        lastConnectedAt: Date.now(),
      })
      void rt.outbox.resume()
    })

    const unsubError = rt.client.onError((err: Error) => {
      rt.outbox.pause()
      this.statusHub.updateStatus(rt.project.id, {
        status: 'error',
        lastError: {
          message: err.message,
          at: Date.now(),
        },
      })
    })

    rt.unsubscribers.push(unsubMsg, unsubCard, unsubReconnecting, unsubReconnected, unsubError)
  }

  /**
   * 跨 Bot 仲裁防双回复：
   * - 飞书同群消息在所有 Bot 上共享同一个 messageId（om_...）。
   * - 显式 @ 或已绑定话题命中（isDefaultRoute === false）立即认领 messageId，
   *   取消同 messageId 上挂起的默认兜底派发，并清理其他 Bot 缓冲中已消费的连发附件。
   * - 默认兜底（isDefaultRoute === true）在多 Bot 模式下等待极短窗口（defaultRouteArbitrationMs），
   *   确认无其他 Bot 认领该 messageId 后再派发，兜底防护 Bot 改名或并发到达时序差。
   */
  private async routeWithArbitration(inbound: InboundMessage): Promise<void> {
    const messageId = inbound.messageId
    this.sweepClaimedMessageIds()

    if (!inbound.isDefaultRoute) {
      this.claimedMessageIds.set(messageId, Date.now())
      const pending = this.pendingDefaults.get(messageId)
      if (pending) {
        pending.cancel()
        this.pendingDefaults.delete(messageId)
      }
      this.clearConsumedBurstAttachments(inbound)
      await this.dispatchInbound(inbound)
      return
    }

    if (this.claimedMessageIds.has(messageId)) {
      return
    }

    if (this.defaultRouteArbitrationMs <= 0 || this.runtimes.size <= 1) {
      this.claimedMessageIds.set(messageId, Date.now())
      this.clearConsumedBurstAttachments(inbound)
      await this.dispatchInbound(inbound)
      return
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false
      const finish = (fn?: () => void) => {
        if (settled) return
        settled = true
        this.pendingDefaults.delete(messageId)
        fn?.()
        resolve()
      }

      const timer = setTimeout(() => {
        if (settled) return
        if (this.claimedMessageIds.has(messageId)) {
          finish()
          return
        }
        this.claimedMessageIds.set(messageId, Date.now())
        this.clearConsumedBurstAttachments(inbound)
        this.pendingDefaults.delete(messageId)
        settled = true
        this.dispatchInbound(inbound).then(resolve, reject)
      }, this.defaultRouteArbitrationMs)

      this.pendingDefaults.set(messageId, {
        timer,
        cancel: () => {
          clearTimeout(timer)
          finish()
        },
      })
    })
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

  private sweepClaimedMessageIds(): void {
    const cutoff = Date.now() - 5 * 60 * 1000
    for (const [id, ts] of this.claimedMessageIds.entries()) {
      if (ts < cutoff) {
        this.claimedMessageIds.delete(id)
      }
    }
  }

  private async dispatchInbound(inbound: InboundMessage): Promise<void> {
    if (this.dispatcher.dispatch) {
      await this.dispatcher.dispatch(inbound, { mode: inbound.deliveryMode })
    }
    if (this.messageHandler) {
      await this.messageHandler(inbound)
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
