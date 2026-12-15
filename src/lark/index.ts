import type { CardActionEvent, NormalizedMessage } from '@larksuite/channel'
import path from 'node:path'
import { saveProjectLarkChatId, type ProjectConfig } from '../config/project.js'
import type {
  BotWsState,
  ChannelStateSnapshot,
  ChannelStatusEvent,
  ChannelStatusPatch,
  PermissionCheckResult,
  ProjectChannelStatus,
} from '../domain/channel-status.js'
import { isUserNotified } from '../domain/errors.js'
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
  RecallTaskMessagesInput,
  RecallTaskMessagesResult,
  RelayUserMessageToTaskInput,
  SendToTaskInput,
  SessionDispatchPort,
  TopicBinding,
  TopicBindingPort,
  WorkerReportInput,
} from '../domain/ports.js'
import { AttachmentService, BurstAttachmentBuffer } from './attachments.js'
import {
  CARD_RETRY_DELAY_MS,
  isReplyAnchorGone,
  RealLarkBotClient,
  type LarkBotClient,
  type MessageRecalledEvent,
  type ReplyInThreadResult,
  waitCardRetryDelay,
} from './client.js'
import { RecallIndex, type RecalledUserMessage } from './recall-index.js'
import { DEFAULT_LARK_CONFIG } from '../config/defaults.js'
import { Dedup } from './dedup.js'
import { InboundHandler } from './inbound.js'
import { Outbox } from './outbox.js'
import { OutboundHandler, buildMergeCard } from './outbound.js'
import { PermissionInspector } from './permissions.js'
import { Router } from './routing.js'
import { SentMessageLog } from './sent-log.js'
import type { ServiceCardInput } from './service-card.js'
import { StatusHub } from './status-hub.js'
import {
  THINKING_CANCEL_ELEMENT_ID,
  THINKING_PANEL_ID,
  buildCollapseThinkingPatch,
  buildThinkingCard,
  buildThinkingSegment,
  buildTitleThinkingPatch,
  thinkingSegmentIds,
} from './thinking-card.js'
import { TopicBindingFilePort } from './topic-binding-file.js'
import type {
  ThinkingSegmentHandle,
  ThinkingSegmentKind,
  ThinkingStreamHandle,
} from '../domain/ports.js'

/**
 * 思考卡段落快照。
 *
 * 飞书流式模式一旦关闭就不可恢复（`300309 streaming mode is closed`），只能换一张新卡。
 * 这里记下每段的标题与正文，重建时据此把已经显示过的思考链搬过去。
 */
interface ThinkingSegmentSnapshot {
  seq: number
  kind: ThinkingSegmentKind
  /** 最新标题（`close` / `retitle` 会覆盖） */
  title: string
  /** 最新正文 */
  content: string
  closed: boolean
  removed: boolean
}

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

/**
 * 通信层诊断事件。
 *
 * 只在「入站处理失败」与「出站队列坏行被隔离」时上报 —— 这两类若静默，
 * 表现就是「用户发了消息但机器人没反应」，极难查。
 */
export type LarkDiagnosticEvent =
  | {
      kind: 'inbound-error'
      projectId: string
      inboundKind: 'message' | 'card_action' | 'bot_added'
      messageId?: string
      chatId?: string
      error: Error
    }
  | {
      kind: 'outbox-corrupt'
      projectId: string
      count: number
      filePath: string
    }

/** `botAdded` 事件归一化后的业务视图（已剥离飞书原始结构） */
export interface BotAddedContext {
  projectId: string
  /** 本次被拉进的群 `chat_id`（`oc_…`） */
  chatId: string
  /** true 表示本次事件刚把 chatId 写入 `project.json`（首次绑定） */
  isNewBinding: boolean
  operatorOpenId?: string
  botName?: string
}

export type BotAddedHandler = (context: BotAddedContext) => void | Promise<void>

/**
 * 「用户撤回了话题内最后一条用户消息」的回调。
 *
 * lark/ 只负责判定与定位任务，回滚本身由编排层做（它才知道 worktree、
 * 轮次与记忆）。任务还没建好时不会调到这里 —— 那种情况下什么都不该发生。
 */
export type RecalledUserMessageHandler = (input: {
  projectId: string
  taskId: string
  messageId: string
  userId?: string
  senderName?: string
}) => void | Promise<void>

/**
 * 「任务的话题根消息没了」的回调 —— 用户彻底不要这个任务了，业务侧直接驳回作废。
 *
 * 两个入口都会走到这里：撤回事件（`im.message.recalled_v1`）先到就提前废弃；
 * 事件没到（后台未订阅 / 进程重启丢了索引）则等发送时吃到 `230011` 再废弃。
 * 同一任务只会触发一次。
 */
export type ReplyAnchorGoneHandler = (input: {
  projectId: string
  taskId: string
}) => void | Promise<void>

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
  /** 诊断事件回调（入站失败 / 出站坏行）。不传时降级为写入 statusHub.lastError。 */
  onDiagnostic?: (event: LarkDiagnosticEvent) => void
  /** 附件并发下载数，默认 4 */
  attachmentConcurrency?: number
  /** 单附件下载超时（毫秒），默认 60000 */
  attachmentTimeoutMs?: number
  /** 去重表存储参数（缺省取 `lark.json` 的 `dedup`） */
  dedupOptions?: {
    maxEntries?: number
    sweepIntervalMs?: number
    compactThreshold?: number
  }
  /** 去重表是否落盘（重启后仍能拦重复事件）。默认 true。 */
  persistDedup?: boolean
  /**
   * bot 被拉进群后的业务入口（建立初始化任务等）。
   *
   * lark 层只负责确定性部分：首次绑定写入 `project.json`、多群拒绕。
   * 开场消息与初始化任务由业务侧实现；未注册时降级为一条固定开场提示。
   */
  onBotAdded?: BotAddedHandler
  /** 话题根被撤回 / 回复锚点已失效时废弃任务（业务侧驳回）。缺省只丢弃播报。 */
  onReplyAnchorGone?: ReplyAnchorGoneHandler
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
  /** 正在进行的握手；`connecting` 为真时非空，供后来的调用等待同一轮结果 */
  connectPromise?: Promise<boolean>
  /** 正在执行的恢复流程（disconnect + connect 全段），用于防重入 */
  recovering?: Promise<void>
}

/**
 * 把入站处理异常整理成飞书提示：
 * 上半段用大白话说清「怎么了 + 现在该干什么」（消除不知所措），
 * 下半段保留原始报错摘要（用户不用看懂，截图转给管理员时一眼能定位）。
 */
export function formatInboundErrorForUser(err: Error, triggerText?: string): string {
  const raw = (err.message || String(err)).trim()
  const detail = raw.length > 240 ? `${raw.slice(0, 240)}…` : raw
  // 触发消息摘要放在详情之前：即使提示落在群顶层，也能对上「是哪句」
  const techLine = summarizeTrigger(triggerText) + (detail ? `\n错误详情（反馈排查用）：${detail}` : '')

  if (/is not valid JSON|Unexpected token|JSON/i.test(raw)) {
    return (
      '⚠️ 刚才 AI 回复格式出了点小岔子，你这条消息处理失败、没有被执行（原有内容不受影响）。\n' +
      '👉 建议操作：把刚才那句话原样再发一遍就行；如果连发两次还这样，请把这条消息完整拿去问问怎么解决。' +
      techLine
    )
  }
  if (/timeout|timed out|ETIMEDOUT|ECONNRESET|fetch failed|network|socket/i.test(raw)) {
    return (
      '⚠️ 刚才网络或 AI 响应超时，你这条消息处理失败、没有被执行。\n' +
      '👉 建议操作：稍等几秒，把刚才那句话原样再发一遍就行；反复超时请把这条消息完整拿去问问怎么解决。' +
      techLine
    )
  }
  if (/auth|401|403|apiKey|model-not-found|permission/i.test(raw)) {
    return (
      '⚠️ 后台的模型或权限配置出了问题，你这条消息处理失败、没有被执行。\n' +
      '👉 建议操作：重发一般解决不了，请直接把这条消息完整拿去问问怎么解决。' +
      techLine
    )
  }
  return (
    '⚠️ 系统刚才临时出了点故障，你这条消息处理失败、没有被执行（原有内容不受影响）。\n' +
    '👉 建议操作：可以先试着把刚才那句话原样再发一遍；如果还是不行，请把这条消息完整拿去问问怎么解决。' +
    techLine
  )
}

/** 把触发消息压成一行短摘要（空白折叠、超长截断），没有就不加这一行。 */
function summarizeTrigger(text: string | undefined): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim()
  if (!flat) return ''
  return `\n触发消息：${flat.length > 60 ? `${flat.slice(0, 60)}…` : flat}`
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
  private readonly sentLog: SentMessageLog
  /** 「用户消息 → 撤回语义」的进程内索引（撤回事件不带话题，只能入站时登记） */
  private readonly recallIndex = new RecallIndex()
  /**
   * 话题根已作废的任务（`projectId|taskId`）。
   *
   * 一旦进来就永不删除：飞书对已撤回的锚点只会一直回 230011，留着才能让这个任务
   * 队列里残留的播报全部静默出队，而不是每条都打一趟 API 再报一次错。
   * `taskId` 全局唯一不复用，所以不存在「旧 key 误伤新任务」。
   */
  private readonly anchorGoneTasks = new Set<string>()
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
  private readonly onDiagnostic?: (event: LarkDiagnosticEvent) => void
  private messageHandler?: (message: InboundMessage) => Promise<void>
  private botAddedHandler?: BotAddedHandler
  private recalledMessageHandler?: RecalledUserMessageHandler
  private replyAnchorGoneHandler?: ReplyAnchorGoneHandler
  private started = false

  constructor(opts: LarkCommLayerOptions) {
    if (!opts.projects.some((p) => p.id === opts.defaultProjectId)) {
      throw new Error(`defaultProjectId "${opts.defaultProjectId}" is not in projects list`)
    }
    this.dataDir = opts.dataDir ?? 'data'
    this.sentLog = new SentMessageLog(this.dataDir)
    this.projects = opts.projects
    this.defaultProjectId = opts.defaultProjectId
    this.statusHub = opts.statusHub ?? new StatusHub()
    this.topicBindings = opts.topicBindings ?? new TopicBindingFilePort(this.dataDir)
    this.dispatcher = opts.dispatcher ?? { isBusy: async () => false }
    this.attachments = new AttachmentService(this.dataDir, {
      downloadConcurrency: opts.attachmentConcurrency,
      downloadTimeoutMs: opts.attachmentTimeoutMs,
    })
    this.dedup = new Dedup(
      opts.dedupTtlMs,
      opts.persistDedup === false
        ? { ...opts.dedupOptions }
        : { filePath: path.join(this.dataDir, 'dedup.jsonl'), ...opts.dedupOptions },
    )
    this.router = new Router(this.defaultProjectId, this.topicBindings)
    this.failFastOnConnect = opts.failFastOnConnect ?? false
    this.onPermissionAlert = opts.onPermissionAlert
    this.onDiagnostic = opts.onDiagnostic
    this.botAddedHandler = opts.onBotAdded
    this.reconnectEnabled = opts.reconnect?.enabled ?? true
    this.reconnectBaseDelayMs = opts.reconnect?.baseDelayMs ?? DEFAULT_LARK_CONFIG.reconnect.baseDelayMs
    this.reconnectMaxDelayMs = opts.reconnect?.maxDelayMs ?? DEFAULT_LARK_CONFIG.reconnect.maxDelayMs
    this.staleTimeoutMs = opts.reconnect?.staleTimeoutMs ?? DEFAULT_LARK_CONFIG.reconnect.staleTimeoutMs
    this.keepaliveIntervalMs = opts.reconnect?.keepaliveIntervalMs ?? DEFAULT_LARK_CONFIG.reconnect.keepaliveIntervalMs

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
          // 这个任务的话题根已经没了：剩下的播报一律丢弃，不再打 API
          if (msg.taskId && this.anchorGoneTasks.has(`${project.id}|${msg.taskId}`)) {
            return
          }
          // 回复锚点已被撤回：飞书必然拒收（230011）。用户撤回就是不要了，静默丢弃，
          // 不降级改发顶层、不重试 —— 免得把一条没人要的消息变成一串打扰。
          if (msg.replyToMessageId && this.recallIndex.isRecalled(msg.replyToMessageId)) {
            console.warn(
              `[lark] 回复锚点已撤回，丢弃出站消息 project=${project.id} task=${
                msg.taskId ?? '-'
              } source=${msg.sourceId ?? '-'}`,
            )
            return
          }
          let sent: { messageId: string } | undefined
          try {
            sent = await rt.client.sendMessage(msg)
          } catch (error) {
            /*
             * 撤回事件可能压根没到（后台未订阅 / 进程重启丢了索引），那就只能等发送
             * 时飞书回 230011 才知道锚点没了。这一条连同该任务后续所有播报都丢弃，
             * 交回业务侧把任务驳回作废 —— 对 outbox 而言算成功，正常出队。
             */
            if (!isReplyAnchorGone(error)) throw error
            console.warn(
              `[lark] 回复锚点已撤回（230011），丢弃出站消息并作废任务 project=${
                project.id
              } task=${msg.taskId ?? '-'} source=${msg.sourceId ?? '-'}`,
            )
            if (msg.taskId) void this.abandonTask(project.id, msg.taskId)
            return
          }
          if (sent?.messageId) {
            rt.inbound.recordSentMessageId(sent.messageId)
            // 卡片原地更新沿用同一个 messageId，重复记会让撤回把同一条数两次
            if (msg.taskId && !msg.updateMessageId) {
              await this.sentLog
                .record(project.id, {
                  messageId: sent.messageId,
                  at: Date.now(),
                  taskId: msg.taskId,
                  ...(msg.topicId ? { topicId: msg.topicId } : {}),
                  ...(msg.sourceId ? { sourceId: msg.sourceId } : {}),
                  format: msg.format,
                })
                .catch((error) => {
                  // 记账失败不能把一条已经发出去的消息判成发送失败（会重发）
                  console.warn(
                    `[lark] 发送台账写入失败（不影响已发送消息） project=${project.id} task=${msg.taskId}: ${
                      error instanceof Error ? error.message : String(error)
                    }`,
                  )
                })
            }
          }
        },
        this.dataDir,
        {
          onCorrupt: ({ corrupt }) => {
            this.onDiagnostic?.({
              kind: 'outbox-corrupt',
              projectId: project.id,
              count: corrupt.length,
              filePath: path.join(this.dataDir, 'projects', project.id, 'outbox.jsonl'),
            })
          },
        },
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

  async start(
    handler: (message: InboundMessage) => Promise<void>,
    options: {
      onBotAdded?: BotAddedHandler
      onMessageRecalled?: RecalledUserMessageHandler
      onReplyAnchorGone?: ReplyAnchorGoneHandler
    } = {},
  ): Promise<void> {
    if (this.started) return
    this.messageHandler = handler
    if (options.onBotAdded) this.botAddedHandler = options.onBotAdded
    if (options.onMessageRecalled) this.recalledMessageHandler = options.onMessageRecalled
    if (options.onReplyAnchorGone) this.replyAnchorGoneHandler = options.onReplyAnchorGone
    this.started = true

    // 先把已见事件表载入内存，再去连 WS：否则重连后首批事件会重复处理。
    await this.dedup.init()
    // 清理超 24h 未迁入的 _staging/attachments/ 孤儿目录（失败只告警，不阻塞启动）
    await this.attachments.sweepStaleStaging().catch((err) => {
      console.warn(
        `[lark] 清理过期暂存附件失败：${err instanceof Error ? err.message : String(err)}`,
      )
    })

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
    await this.dedup.flush()
  }

  /**
   * 连接监督器核心：尝试建立连接，成功则复位重试计数并恢复离线队列；失败则按指数退避安排重连。
   *
   * 同一时刻只允许一轮握手。握手进行中再进来的调用**等待那一轮的结果**，而不是静默
   * 返回 false —— 否则面板「重连」按钮在 15s 握手窗口内点了毫无反应。
   *
   * @param initial 首次启动连接（用于区分 starting / reconnecting 状态）
   */
  private connectRuntime(
    rt: ProjectRuntime,
    initial = false,
    internal = false,
  ): Promise<boolean> {
    if (rt.stopRequested) return Promise.resolve(false)
    if (rt.connecting) return rt.connectPromise ?? Promise.resolve(false)
    // 外部调用（重连定时器 / 看门狗 / 手动）与正在进行的恢复互斥；恢复流程自己可以继续。
    if (!internal && rt.recovering) return Promise.resolve(false)

    rt.connecting = true
    const run = this.runConnect(rt, initial)
    rt.connectPromise = run
    const clear = (): void => {
      rt.connecting = false
      if (rt.connectPromise === run) rt.connectPromise = undefined
    }
    return run.then(
      (ok) => {
        clear()
        return ok
      },
      (err: unknown) => {
        clear()
        throw err
      },
    )
  }

  /** `connectRuntime` 的单轮实现（并发守卫由调用方负责） */
  private async runConnect(rt: ProjectRuntime, initial: boolean): Promise<boolean> {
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
        botName: identity?.name,
        status: 'connected',
        lastConnectedAt: Date.now(),
        reconnectAttempts: 0,
        nextReconnectAt: null,
        // 连接已恢复：清掉上次握手失败留下的红字，否则面板会永久显示它
        lastError: null,
      })
      this.applyWsSnapshot(rt)
      await rt.outbox.resume()
      return true
    } catch (err) {
      rt.outbox.pause()
      this.handleConnectionFailure(rt, err instanceof Error ? err : new Error(String(err)))
      return false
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
  private recoverRuntime(rt: ProjectRuntime): Promise<void> {
    if (rt.stopRequested) return Promise.resolve()
    // 重入直接复用同一轮：否则第二个调用会在第一轮 connect 成功后抢着 disconnect，
    // 表现就是「重连成功后立刻又掉线」。
    if (rt.recovering) return rt.recovering
    // 首轮握手还在进行（例如启动时正等 SDK 的 15s 兜底）：等它自己收敛，
    // 不叠一轮 disconnect+connect，也不静默返回 —— 手动重连必须拿得到结果。
    if (rt.connecting) {
      const inFlight = rt.connectPromise ?? Promise.resolve(false)
      return inFlight.then(
        () => undefined,
        () => undefined,
      )
    }

    const run = (async () => {
      this.clearReconnectTimers(rt)
      try {
        await rt.client.disconnect()
      } catch {
        // 旧连接断开失败不阻塞重连
      }
      await this.connectRuntime(rt, false, true)
    })()

    rt.recovering = run
    const clear = (): void => {
      if (rt.recovering === run) rt.recovering = undefined
    }
    void run.then(clear, clear)
    return run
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

  /** 手动清除上一次连接 / 入站错误（面板「清除」按钮）；状态不存在时无操作 */
  clearChannelError(projectId: string): void {
    if (!this.statusHub.getStatus(projectId)) return
    this.statusHub.updateStatus(projectId, { lastError: null })
  }

  /** 手动重连入口（供 Web 面板「重连」按钮与运维脚本使用） */
  async reconnectProject(projectId: string): Promise<void> {
    const rt = this.runtimes.get(projectId)
    if (!rt) {
      throw new Error(`Unknown projectId "${projectId}"`)
    }
    await this.recoverRuntime(rt)
    await this.recheckPermissionsAfterReconnect(rt)
  }

  /**
   * 重连成功后重查权限。
   *
   * 用户点「重连」十有八九是刚去开放平台补完权限，若还复用旧结果就得重启进程才更新，
   * 所以这里丢掉缓存重查一次。连不上就不查，省一次飞书 API。
   */
  private async recheckPermissionsAfterReconnect(rt: ProjectRuntime): Promise<void> {
    if (this.statusHub.getStatus(rt.project.id)?.status !== 'connected') return
    this.invalidatePermissionCache(rt.project.id)
    try {
      await this.checkPermissions(rt.project.id)
    } catch (error: unknown) {
      console.warn(
        `[lark] 项目 ${rt.project.id} 重连后权限复查失败：`,
        error instanceof Error ? error.message : String(error),
      )
    }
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
    let replyRes: ReplyInThreadResult
    if (!input.initialCard) {
      replyRes = await rt.client.replyInThread({
        replyToMessageId: input.triggerMessageId,
        text: input.initialText,
      })
    } else {
      // 建话题是任务的地基：卡片被飞书拒（格式 / 卡片权限）不该让任务建不起来。
      // 偶尔的 DNS 瞬断先重试一次，连续两次失败才降级纯文本。
      const card = buildMergeCard(input.initialCard)
      try {
        replyRes = await rt.client.replyInThread({
          replyToMessageId: input.triggerMessageId,
          card,
        })
      } catch (firstError) {
        console.warn(
          `[lark] 开场卡片发送失败，${CARD_RETRY_DELAY_MS}ms 后重试一次 project=${input.projectId} task=${input.taskId}: ${
            firstError instanceof Error ? firstError.message : String(firstError)
          }`,
        )
        await waitCardRetryDelay()
        try {
          replyRes = await rt.client.replyInThread({
            replyToMessageId: input.triggerMessageId,
            card,
          })
        } catch (cardError) {
          console.warn(
            `[lark] 开场卡片发送失败（已重试一次），降级为纯文本 project=${input.projectId} task=${input.taskId}: ${
              cardError instanceof Error ? cardError.message : String(cardError)
            }`,
          )
          replyRes = await rt.client.replyInThread({
            replyToMessageId: input.triggerMessageId,
            text: input.initialText,
          })
        }
      }
    }
    if (replyRes.messageId) {
      rt.inbound.recordSentMessageId(replyRes.messageId)
    }
    const threadId =
      replyRes.threadId ?? (await rt.client.lookupMessageThreadId?.(replyRes.messageId))
    if (threadId === undefined || threadId.trim() === '') {
      // 宁可直接失败，也不要写入伪造的 omt_ id：
      // 伪造值永远不会命中真实事件的 threadId，话题路由会整体失效且无从发现。
      throw new Error(
        `openTaskTopic(${input.projectId}/${input.taskId}) 拿不到真实 thread_id：` +
          'replyInThread 未返回 threadId，且客户端不支持反查',
      )
    }
    const topicId = threadId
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

  async recallTaskMessages(input: RecallTaskMessagesInput): Promise<RecallTaskMessagesResult> {
    const rt = this.runtimes.get(input.projectId)
    if (!rt) throw new Error(`Unknown projectId "${input.projectId}"`)
    const since = Date.parse(input.since)
    if (!Number.isFinite(since)) {
      throw new Error(`撤回窗口起点不是合法时间：${input.since}`)
    }
    const exclude = new Set(input.excludeSourceIds ?? [])
    // 按 messageId 去重：同一张卡被原地更新过也只撤一次
    const records = [
      ...new Map(
        (await this.sentLog.list(input.projectId, input.taskId))
          .filter((record) => record.at >= since)
          .filter(
            (record) =>
              record.sourceId === undefined || !exclude.has(record.sourceId),
          )
          .map((record) => [record.messageId, record]),
      ).values(),
    ]

    const recalled = new Set<string>()
    const failures: RecallTaskMessagesResult['failures'] = []
    for (const record of records) {
      const result = await rt.client.recallMessage(record.messageId)
      if (result.ok) recalled.add(record.messageId)
      else failures.push({ messageId: record.messageId, reason: result.message })
    }
    await this.sentLog.remove(input.projectId, input.taskId, recalled).catch(() => undefined)
    return {
      recalled: recalled.size,
      failed: failures.length,
      failures,
      serviceCards: records.filter((record) => record.sourceId?.startsWith('service-card:')).length,
    }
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

  async sendServiceCard(input: ServiceCardInput): Promise<void> {
    await this.outbound.sendServiceCard(input)
  }

  /**
   * 打开一张 CardKit 2.0 流式思考过程卡（外层总折叠面板默认展开，结束后自动折叠并关闭流式模式）。
   *
   * 外层总面板的标题即卡片标题；内层按 DSH 方式分段 —— `appendSegment` 动态追加子折叠面板，
   * `finish` 收起外层并把标题改为耗时与工具次数。失败一律吞掉并记 warn。
   *
   * 旁路能力：缺少话题绑定、客户端不支持流式接口或发送失败时返回 `undefined` 并记 warn，
   * 绝不阻断工人执行。成功发送后顺手记入 `sentLog`，`/stop` 撤回时一并撤掉。
   */
  async openThinkingStream(input: {
    projectId: string
    taskId: string
    agent?: string
  }): Promise<ThinkingStreamHandle | undefined> {
    const rt = this.runtimes.get(input.projectId)
    if (
      !rt ||
      !rt.client.createAndSendStreamingCard ||
      !rt.client.streamCardElementContent ||
      !rt.client.patchCardElement ||
      !rt.client.updateCardSettings ||
      !rt.client.addCardElements ||
      !rt.client.deleteCardElement
    ) {
      return undefined
    }
    const binding = await this.topicBindings.getBindingByTask(input.projectId, input.taskId)
    if (!binding || !binding.chatId || !binding.rootMessageId) return undefined

    let cardId: string
    let messageId: string
    try {
      const created = await rt.client.createAndSendStreamingCard({
        chatId: binding.chatId,
        replyToMessageId: binding.rootMessageId,
        replyInThread: true,
        card: buildThinkingCard({
          projectId: input.projectId,
          taskId: input.taskId,
          ...(input.agent ? { agent: input.agent } : {}),
        }),
      })
      cardId = created.cardId
      messageId = created.messageId
    } catch (error) {
      console.warn(
        `[thinking-stream] 开卡失败（忽略） task=${input.taskId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
      return undefined
    }

    const warn = (what: string, error: unknown): void => {
      console.warn(
        `[thinking-stream] ${what}（忽略） task=${input.taskId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }

    const chatId = binding.chatId
    const rootMessageId = binding.rootMessageId
    const topicId = binding.topicId
    const recordCard = (mid: string): Promise<void> =>
      this.sentLog
        .record(input.projectId, {
          messageId: mid,
          at: Date.now(),
          taskId: input.taskId,
          ...(topicId ? { topicId } : {}),
          sourceId: 'thinking-stream',
          format: 'card',
        })
        .catch(() => undefined)

    rt.inbound.recordSentMessageId(messageId)
    await recordCard(messageId)

    // 飞书流式模式静默约 10 分钟后自动置为 closed，且**关闭后不可恢复** —— 两道保险：
    //   1) 主动心跳每 4 分钟续期一次。惰性续期（等下一次推送才检查）会被绕过：
    //      工人长时间思考、或整轮只跑几条命令时，9 分钟线可能根本没人去看，卡片直接过期；
    //   2) 仍收到 300309 时撤回旧卡、重建一张新卡，并把已写段落搬过去，思考链不断档。
    const RENEW_INTERVAL_MS = 4 * 60_000
    let sequence = 1
    let segmentSeq = 0
    /** 重建也失败：本轮彻底不显示思考链，避免反复撤卡建卡刷屏 */
    let dead = false
    const segments = new Map<number, ThinkingSegmentSnapshot>()
    const streamContent = rt.client.streamCardElementContent.bind(rt.client)
    const patchElement = rt.client.patchCardElement.bind(rt.client)
    const updateSettings = rt.client.updateCardSettings.bind(rt.client)
    const addElements = rt.client.addCardElements.bind(rt.client)
    const deleteElement = rt.client.deleteCardElement.bind(rt.client)
    const recallMessage = rt.client.recallMessage.bind(rt.client)
    const createCard = rt.client.createAndSendStreamingCard.bind(rt.client)

    /** 300309 —— 流式模式已关闭，这一类错误只能换卡，重试同一个 cardId 永远失败 */
    const isExpired = (error: unknown): boolean => {
      const message = error instanceof Error ? error.message : String(error)
      return /300309|streaming mode is closed/i.test(message)
    }

    /** 撤回旧卡 → 建新卡 → 按快照搬回已写段落；失败置 `dead` 并只告警一次 */
    const reopenCard = async (): Promise<boolean> => {
      if (dead) return false
      try {
        await recallMessage(messageId).catch(() => undefined)
        const created = await createCard({
          chatId,
          replyToMessageId: rootMessageId,
          replyInThread: true,
          card: buildThinkingCard({
            projectId: input.projectId,
            taskId: input.taskId,
            ...(input.agent ? { agent: input.agent } : {}),
          }),
        })
        cardId = created.cardId
        messageId = created.messageId
        sequence = 1
        rt.inbound.recordSentMessageId(messageId)
        void recordCard(messageId)
        const restored = [...segments.values()].sort((a, b) => a.seq - b.seq)
        for (const seg of restored) {
          if (seg.removed) continue
          await addElements(
            cardId,
            THINKING_PANEL_ID,
            [
              buildThinkingSegment({
                seq: seg.seq,
                kind: seg.kind,
                titleMarkdown: seg.title,
                expanded: !seg.closed,
              }),
            ],
            sequence++,
          )
          if (seg.content !== '') {
            const { body } = thinkingSegmentIds(seg.seq)
            await streamContent(cardId, body, seg.content, sequence++)
          }
        }
        console.warn(
          `[thinking-stream] 思考卡流式模式已关闭，已撤回并重建新卡（搬回 ${restored.length} 段） task=${input.taskId}`,
        )
        return true
      } catch (error) {
        dead = true
        warn('思考卡重建失败（本轮不再显示思考链）', error)
        return false
      }
    }

    /** 打包一次卡片调用：撞上 300309 就换卡后重试一次 */
    const call = async <T>(op: () => Promise<T>): Promise<T> => {
      if (dead) throw new Error('thinking card unavailable')
      try {
        return await op()
      } catch (error) {
        if (!isExpired(error)) throw error
        if (!(await reopenCard())) throw error
        return await op()
      }
    }

    const renewTimer = setInterval(() => {
      if (dead) return
      void call(() =>
        updateSettings(cardId, { config: { streaming_mode: true } }, sequence++),
      ).catch(() => undefined)
    }, RENEW_INTERVAL_MS)
    renewTimer.unref?.()

    return {
      async appendSegment(
        kind: ThinkingSegmentKind,
        titleMarkdown: string,
      ): Promise<ThinkingSegmentHandle | undefined> {
        const seq = ++segmentSeq
        const { panel, body } = thinkingSegmentIds(seq)
        const snap: ThinkingSegmentSnapshot = {
          seq,
          kind,
          title: titleMarkdown,
          content: '',
          closed: false,
          removed: false,
        }
        segments.set(seq, snap)
        try {
          await call(() =>
            addElements(
              cardId,
              THINKING_PANEL_ID,
              [buildThinkingSegment({ seq, kind, titleMarkdown, expanded: true })],
              sequence++,
            ),
          )
        } catch (error) {
          warn('追加段落失败', error)
          segments.delete(seq)
          return undefined
        }
        return {
          async update(content: string): Promise<void> {
            snap.content = content
            if (dead) return
            try {
              await call(() => streamContent(cardId, body, content, sequence++))
            } catch (error) {
              warn('流式推送失败', error)
            }
          },
          async close(titleMd: string): Promise<void> {
            snap.closed = true
            snap.title = titleMd
            if (dead) return
            try {
              await call(() =>
                patchElement(cardId, panel, buildCollapseThinkingPatch(titleMd), sequence++),
              )
            } catch (error) {
              warn('段落收口失败', error)
            }
          },
          async retitle(titleMd: string): Promise<void> {
            snap.title = titleMd
            if (dead) return
            try {
              await call(() =>
                patchElement(cardId, panel, buildTitleThinkingPatch(titleMd), sequence++),
              )
            } catch (error) {
              warn('段落改标题失败', error)
            }
          },
          async remove(): Promise<void> {
            snap.removed = true
            if (dead) return
            try {
              await call(() => deleteElement(cardId, panel, sequence++))
            } catch (error) {
              warn('段落移除失败', error)
            }
          },
        }
      },

      async retitle(titleMarkdown: string): Promise<void> {
        if (dead) return
        try {
          await call(() =>
            patchElement(
              cardId,
              THINKING_PANEL_ID,
              buildTitleThinkingPatch(titleMarkdown),
              sequence++,
            ),
          )
        } catch (error) {
          warn('外层标题刷新失败', error)
        }
      },

      async finish(summaryMarkdown: string): Promise<void> {
        clearInterval(renewTimer)
        if (dead) return
        try {
          await call(() =>
            patchElement(
              cardId,
              THINKING_PANEL_ID,
              buildCollapseThinkingPatch(summaryMarkdown),
              sequence++,
            ),
          )
        } catch (error) {
          warn('收口折叠失败', error)
        }
        // 本轮已结束，「取消」不再有意义：移除破坏性按钮（失败不阻断关流式）
        try {
          await call(() => deleteElement(cardId, THINKING_CANCEL_ELEMENT_ID, sequence++))
        } catch (error) {
          warn('取消按钮移除失败', error)
        }
        try {
          await call(() =>
            updateSettings(
              cardId,
              {
                config: {
                  streaming_mode: false,
                  summary: { content: summaryMarkdown.replace(/\*\*/g, '') },
                },
              },
              sequence++,
            ),
          )
        } catch (error) {
          warn('关闭流式模式失败', error)
        }
      },
    }
  }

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
    await this.outbound.sendFailureCard(input)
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

  /** 结单收尾：把任务从 `active-tasks.md` 摘掉，否则 planner 永远当它是活跃任务 */
  async removeTaskBinding(projectId: string, taskId: string): Promise<void> {
    const binding = await this.topicBindings.getBindingByTask(projectId, taskId)
    if (binding) await this.topicBindings.removeBinding(binding.topicId)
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

  updateStatus(projectId: string, patch: ChannelStatusPatch): void {
    this.statusHub.updateStatus(projectId, patch)
  }

  async checkPermissions(projectId: string): Promise<PermissionCheckResult> {
    const rt = this.runtimes.get(projectId)
    if (!rt) {
      throw new Error(`Unknown projectId "${projectId}"`)
    }
    const inspector = new PermissionInspector({
      fetchScopes: async () => rt.client.fetchGrantedScopes(),
      ...(rt.client.fetchSubscriptions
        ? { fetchSubscriptions: async () => rt.client.fetchSubscriptions!() }
        : {}),
    })
    const result = await inspector.check(rt.project.id, rt.project.appId, rt.project.appSecret)
    this.permissionsChecked.add(rt.project.id)
    this.statusHub.updateStatus(rt.project.id, { permissions: result })
    if (!result.ok) {
      this.onPermissionAlert?.(result)
    }
    return result
  }

  /**
   * 带 TTL 的权限查询（建单闸门用）。
   *
   * 每条消息都打一次 `application.get` 既慢又容易被频控。只在「上次通过、且发生在
   * 窗口内」时复用；失败结果不缓存 —— 用户刚补完权限必须立刻可用。
   */
  async ensurePermissions(projectId: string, maxAgeMs = 60_000): Promise<PermissionCheckResult> {
    const cached = this.statusHub.getStatus(projectId)?.permissions
    if (
      cached &&
      cached.ok &&
      cached.error === undefined &&
      Date.now() - cached.checkedAt < maxAgeMs
    ) {
      return cached
    }
    return this.checkPermissions(projectId)
  }

  /**
   * 丢弃权限检查缓存，下次 start() / 重连时会重新检查。
   *
   * 原实现只增不删，用户补完权限后状态面板会一直停在「缺权限」，只能重启进程。
   */
  invalidatePermissionCache(projectId?: string): void {
    if (projectId === undefined) {
      this.permissionsChecked.clear()
      return
    }
    this.permissionsChecked.delete(projectId)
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
      // 撤回转发的消息还没轮到这里处理：用户已不要，不建话题、不建任务
      if (this.recallIndex.isRecalled(msg.messageId)) return
      // 提在 try 外：失败提示要靠它回到「哪句话、哪个话题」
      let inbound: InboundMessage | null | undefined
      try {
        this.statusHub.updateStatus(rt.project.id, { lastInboundAt: Date.now() })
        inbound = await rt.inbound.handleMessage(msg, rt.client)
        if (!inbound) return
        // 先登记再派发：处理期间用户就撤回也能被撤回事件反查到
        if (inbound.kind === 'message') {
          this.recallIndex.note({
            messageId: inbound.messageId,
            projectId: inbound.projectId,
            chatId: inbound.chatId,
            ...(inbound.topicId ? { topicId: inbound.topicId } : {}),
            userId: inbound.userId,
            ...(inbound.senderName ? { senderName: inbound.senderName } : {}),
            at: Date.now(),
          })
        }
        this.clearConsumedBurstAttachments(inbound)
        await this.dispatchInbound(inbound)
        // 处理成功才记账：dispatchInbound 抛错时不记账，飞书重投才能被重新处理
        rt.inbound.markProcessed(inbound)
      } catch (error) {
        const topicId = inbound?.topicId ?? msg.threadId
        const triggerText = inbound?.text || msg.content
        this.reportInboundError(rt, 'message', error, {
          messageId: msg.messageId,
          chatId: msg.chatId,
          ...(inbound?.taskId ? { taskId: inbound.taskId } : {}),
          ...(topicId ? { topicId } : {}),
          ...(triggerText ? { triggerText } : {}),
        })
      }
    })

    // 飞书卡片回调必须 3 秒内回包，超时客户端就弹「回调失败」——即使按钮
    // 事件已经照常处理。所以这里只回一个即时 toast，业务整条链路转后台跑。
    const unsubCard = rt.client.onCardAction((evt: CardActionEvent) => {
      void this.processCardAction(rt, evt)
      const action = (evt.action?.value as { action?: unknown } | undefined)?.action
      return {
        toast: {
          type: 'info',
          content:
            action === 'open-worktree'
              ? '正在打开工作目录…'
              : action === 'cancel-round'
                ? '正在停止本轮输出…'
                : action === 'undo-round'
                  ? '正在撤回输出…'
                  : '已收到',
        },
      }
    })

    const unsubBotAdded = rt.client.onBotAdded(async (evt) => {
      try {
        await this.handleBotAdded(rt, evt)
      } catch (error) {
        this.reportInboundError(rt, 'bot_added', error, { chatId: evt.chatId })
      }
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
        // SDK 自愈成功：同样清掉上一次的握手失败红字
        lastError: null,
      })
      this.applyWsSnapshot(rt)
      void rt.outbox.resume()
      // 上次权限检查没通过时，重连后自动复查一次（用户可能刚补了权限）
      const lastPermission = this.statusHub.getStatus(rt.project.id)?.permissions
      if (lastPermission && !lastPermission.ok) {
        this.permissionsChecked.delete(rt.project.id)
        void this.checkPermissions(rt.project.id).catch(() => {})
      }
    })

    const unsubError = rt.client.onError((err: Error) => {
      this.handleConnectionFailure(rt, err)
      this.applyWsSnapshot(rt)
    })

    // 撤回是 raw event，SDK 不过 dedup，重投与人为连点都靠 RecallIndex 自己幂等
    const unsubRecalled = rt.client.onMessageRecalled?.((evt) => {
      void this.handleMessageRecalled(rt, evt)
    })

    rt.unsubscribers.push(
      unsubMsg,
      unsubCard,
      unsubBotAdded,
      unsubReconnecting,
      unsubReconnected,
      unsubError,
      ...(unsubRecalled ? [unsubRecalled] : []),
    )
  }

  /**
   * 处理一次撤回。
   *
   * 撤回的是**话题根消息** → 整个任务作废（业务侧驳回结单），该任务后续播报全丢弃；
   * 撤回的是**话题内最后一条用户消息** → 等同 `/undo` 回滚；
   * 撤回中间消息 → 什么都不做。
   */
  private async handleMessageRecalled(
    rt: ProjectRuntime,
    evt: MessageRecalledEvent,
  ): Promise<void> {
    const consumed = this.recallIndex.consume(evt.messageId)
    if (!consumed) return
    const { record } = consumed
    try {
      const binding = await this.bindingForRecalled(record)
      if (!binding) return
      // 撤回的是话题根：用户要的是彻底抛弃这个任务，不是回滚一棒
      if (binding.rootMessageId === record.messageId) {
        this.recallIndex.clearThread(record)
        await this.abandonTask(record.projectId, binding.taskId)
        return
      }
      if (!consumed.wasLast) return
      const handler = this.recalledMessageHandler
      if (!handler) return
      this.recallIndex.clearThread(record)
      await handler({
        projectId: record.projectId,
        taskId: binding.taskId,
        messageId: record.messageId,
        ...(record.userId ? { userId: record.userId } : {}),
        ...(record.senderName ? { senderName: record.senderName } : {}),
      })
    } catch (error) {
      console.warn(
        `[lark] 撤回处理失败 project=${rt.project.id} message=${evt.messageId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }

  /**
   * 任务的话题根没了 → 通知业务侧驳回作废。同一任务只触发一次。
   *
   * 撤回事件与发送失败兜底（230011）可能同时命中，靠 `anchorGoneTasks` 去重。
   */
  private async abandonTask(projectId: string, taskId: string): Promise<void> {
    const key = `${projectId}|${taskId}`
    if (this.anchorGoneTasks.has(key)) return
    this.anchorGoneTasks.add(key)
    const handler = this.replyAnchorGoneHandler
    if (!handler) return
    try {
      await handler({ projectId, taskId })
    } catch (error) {
      console.warn(
        `[lark] 作废任务失败 project=${projectId} task=${taskId}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }

  /**
   * 被撤回的用户消息属于哪个任务。
   *
   * 话题内的消息靠 `topicId` 直接查；触发消息（即话题根）入站时还没有 `topicId`，
   * 只能反扫绑定里的 `rootMessageId` —— 这也是「任务建好了」的唯一迹象。
   */
  private async bindingForRecalled(record: RecalledUserMessage): Promise<TopicBinding | undefined> {
    if (record.topicId) return this.topicBindings.getBinding(record.topicId)
    const bindings = await this.topicBindings.listBindings(record.projectId)
    return bindings.find((b) => b.rootMessageId === record.messageId)
  }

  /**
   * 卡片回调的业务处理，脱离飞书回调等待链在后台执行。
   *
   * 记账语义仍是「成功才记账」：卡片失败时用户要能再点一次重试按钮。
   * 异常在这里吞掉并上报，逃出去只会变成未处理的 rejection。
   */
  private async processCardAction(rt: ProjectRuntime, evt: CardActionEvent): Promise<void> {
    let inbound: InboundMessage | null | undefined
    try {
      this.statusHub.updateStatus(rt.project.id, { lastInboundAt: Date.now() })
      inbound = await rt.inbound.handleCardAction(evt, rt.client)
      if (!inbound) return
      await this.dispatchInbound(inbound)
      rt.inbound.markProcessed(inbound)
    } catch (error) {
      this.reportInboundError(rt, 'card_action', error, {
        messageId: evt.messageId,
        chatId: evt.chatId,
        ...(inbound?.taskId ? { taskId: inbound.taskId } : {}),
        ...(inbound?.topicId ? { topicId: inbound.topicId } : {}),
      })
    }
  }

  /**
   * bot 被拉进群：确定性部分由这里完成，业务部分交给 `onBotAdded`。
   *
   * 定位是**一个项目只服务一个群**：已绑定到其他群时直接拒绝，不静默切换，
   * 也不在业务侧做迁就。重复事件由 `dedup` 拦住，避免重连后重复建初始化任务。
   */
  private async handleBotAdded(
    rt: ProjectRuntime,
    evt: { chatId: string; operator?: { openId?: string }; botName?: string; raw?: unknown },
  ): Promise<void> {
    const raw = evt.raw as { header?: { event_id?: string } } | undefined
    const eventId = raw?.header?.event_id
    const dedupKey = `${rt.project.id}:botAdded:${
      eventId ?? `${evt.chatId}:${evt.operator?.openId ?? ''}`
    }`
    // 查与记分离：处理成功后再记账，重连重投才会被真正拦掉
    if (this.dedup.isSeen(dedupKey)) return

    await this.processBotAdded(rt, evt)
    this.dedup.markSeen(dedupKey)
  }

  /** `handleBotAdded` 的确定性部分；异常由调用方上报，此时不记账以便重投可重试 */
  private async processBotAdded(
    rt: ProjectRuntime,
    evt: { chatId: string; operator?: { openId?: string }; botName?: string; raw?: unknown },
  ): Promise<void> {
    const bound = rt.project.larkChatId
    if (bound && bound !== evt.chatId) {
      await rt.outbox.enqueue({
        projectId: rt.project.id,
        chatId: evt.chatId,
        format: 'text',
        content: '我只服务一个群，本项目已绑定到另一个群，请到那个群继续。',
      })
      return
    }

    let isNewBinding = false
    if (!bound) {
      await saveProjectLarkChatId(
        rt.project.id,
        evt.chatId,
        path.join(this.dataDir, 'projects'),
      )
      // rt.project 与 this.projects 中的元素是同一个对象，就地更新即可
      rt.project.larkChatId = evt.chatId
      isNewBinding = true
    }

    const context: BotAddedContext = {
      projectId: rt.project.id,
      chatId: evt.chatId,
      isNewBinding,
      ...(evt.operator?.openId ? { operatorOpenId: evt.operator.openId } : {}),
      ...(evt.botName ? { botName: evt.botName } : {}),
    }

    if (this.botAddedHandler) {
      await this.botAddedHandler(context)
      return
    }

    // 业务入口未注册时的降级开场：不冒充任务，只告知可用动作。
    if (isNewBinding) {
      await rt.outbox.enqueue({
        projectId: rt.project.id,
        chatId: evt.chatId,
        format: 'text',
        content: '我在。项目还没初始化：先聊清这个项目是什么、怎么跑，再开工。',
      })
    }
  }

  /**
   * 入站处理失败兜底。
   *
   * 关键：绝不让异常逃回 SDK 回调层 —— 那会静默吞掉整条消息（附件下载失败时
   * 用户看到的只是「机器人不理我」）。同时写状态 + 诊断回调，并尽力回一条提示。
   *
   * 提示必须**回到出事的那条消息**：任务话题里的回复进原话题，话题外的引用
   * 原消息。否则用户在群里只看到一条孤零零的「故障」，对不上是哪句、哪个任务。
   */
  private reportInboundError(
    rt: ProjectRuntime,
    inboundKind: 'message' | 'card_action' | 'bot_added',
    error: unknown,
    ctx: {
      messageId?: string
      chatId?: string
      /** 命中的任务：有绑定就按绑定回任务话题 */
      taskId?: string
      /** 消息所在话题：没有任务绑定时也靠它留在原话题 */
      topicId?: string
      /** 触发报错的那句话，回给用户用来对上「是哪条」 */
      triggerText?: string
    },
  ): void {
    const err = error instanceof Error ? error : new Error(String(error))
    this.statusHub.updateStatus(rt.project.id, {
      lastError: { message: `inbound ${inboundKind} failed: ${err.message}`, at: Date.now() },
    })
    this.onDiagnostic?.({
      kind: 'inbound-error',
      projectId: rt.project.id,
      inboundKind,
      ...(ctx.messageId ? { messageId: ctx.messageId } : {}),
      ...(ctx.chatId ? { chatId: ctx.chatId } : {}),
      error: err,
    })
    // 业务层已经发过失败卡片 / 失败播报（都在话题里、带任务与场景），这里再补
    // 一条只会重复，而且恰恰是那条不知道对哪句的。
    if (isUserNotified(err)) return
    if (!ctx.chatId) return

    /*
     * 话题内：引用触发消息 + `reply_in_thread`，回复落在同一话题；
     * 只有任务 id：不传锚点，交给 `OutboundHandler.send` 按绑定补 rootMessageId；
     * 都没有（建单前就失败）：群里引用那句原话，至少能看出是哪条。
     */
    const anchor =
      ctx.topicId && ctx.messageId
        ? { replyToMessageId: ctx.messageId, replyInThread: true }
        : !ctx.taskId && ctx.messageId
          ? { replyToMessageId: ctx.messageId }
          : {}
    // 尽力告知用户；队列暂停时也会落盘，恢复后补发。
    // 飞书侧只发普通用户看得懂的人话提示；精确原始报错已进上方 statusHub（面板）与 onDiagnostic（日志）。
    void this.outbound
      .send({
        projectId: rt.project.id,
        chatId: ctx.chatId,
        ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
        ...(ctx.topicId ? { topicId: ctx.topicId } : {}),
        ...anchor,
        format: 'text',
        content: formatInboundErrorForUser(err, ctx.triggerText),
      })
      .catch(() => {})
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
