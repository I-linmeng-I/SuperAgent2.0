/**
 * 通信层通道状态、权限检测与状态事件模型（零 IO、零依赖）。
 *
 * 供 lark/status-hub.ts、lark/permissions.ts 及未来 Web 面板订阅使用。
 */

/** 单个项目 Bot 的连接状态 */
export type BotConnectionStatus =
  | 'starting'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'error'

/** 底层 WebSocket 生命周期状态（来自 @larksuiteoapi/node-sdk WSClient） */
export type BotWsState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'failed'

/** 供 Web 面板直接渲染的连接健康度（由连接状态派生） */
export type ChannelHealth = 'ok' | 'degraded' | 'down'

/** 最近一次通信层错误信息 */
export interface ChannelErrorInfo {
  code?: string
  message: string
  at: number
}

/** 单条飞书应用权限定义 */
export interface PermissionScopeSpec {
  scope: string
  description: string
  required: boolean
}

/** 单条权限的最终状态（一次列全，面板与卡片同源） */
export interface PermissionScopeStatus extends PermissionScopeSpec {
  granted: boolean
}

/**
 * 单条**事件 / 回调订阅**定义。
 *
 * 飞书的事件与卡片回调不在 OAuth scope 里：scope 决定「能不能调 API」，
 * 订阅决定「事件 / 按钮点击会不会推过来」。两者都要检，任务才跑得动。
 */
export interface PermissionEventSpec {
  /** 事件类型，如 `im.message.receive_v1` / `card.action.trigger` */
  event: string
  description: string
  required: boolean
}

export interface PermissionEventStatus extends PermissionEventSpec {
  granted: boolean
}

/** 单个项目 Bot 的权限预检结果（供启动自检与 Web 面板主动检查复用） */
export interface PermissionCheckResult {
  projectId: string
  appId: string
  /** 所有必检权限均已开通且未发生查询错误时为 true */
  ok: boolean
  checkedAt: number
  grantedScopes: string[]
  missingRequired: PermissionScopeSpec[]
  missingOptional: PermissionScopeSpec[]
  /**
   * 必检 + 可选的**全部**条目及开通状态。
   *
   * 用户补权限一次往往缺好几项，逐项「改一个刷新一次」太蠢：面板与权限卡都从这里
   * 一次列全，`grantedScopes` / `missingRequired` 只作为派生结果保留兼容。
   */
  scopes: PermissionScopeStatus[]
  /** 必检 + 可选的事件订阅状态（拿不到订阅信息时为空数组） */
  events?: PermissionEventStatus[]
  /** 必检 + 可选的卡片回调订阅状态（拿不到订阅信息时为空数组） */
  callbacks?: PermissionEventStatus[]
  missingEvents?: PermissionEventSpec[]
  missingCallbacks?: PermissionEventSpec[]
  /** 事件订阅是否真的查到了；false / undefined = 未知，不能当成「缺失」 */
  eventsChecked?: boolean
  /** 卡片回调订阅是否真的查到了；false / undefined = 未知，不能当成「缺失」 */
  callbacksChecked?: boolean
  /** 订阅信息查询失败时的原因（不影响 scope 查询结果） */
  subscriptionsError?: string
  error?: string
}

/** 单个项目 Bot 的实时状态快照（供 Web 面板首屏拉取） */
export interface ProjectChannelStatus {
  projectId: string
  appId: string
  /** 机器人在飞书里的显示名（连接后由 SDK 身份信息带出，拿不到时缺省） */
  botName?: string
  status: BotConnectionStatus
  /** 底层 WS 生命周期状态（若 SDK 未提供则为空） */
  wsState?: BotWsState
  /** 离线持久化出站队列中待补发的消息条数 */
  pendingOutboxCount: number
  /** 当前连续重连尝试次数，连接成功后归零 */
  reconnectAttempts: number
  lastConnectedAt?: number
  /** 最近一次收到飞书事件（消息/卡片回调）的时间，用于判断长连接是否真的活着 */
  lastInboundAt?: number
  /** 下一次自动重连的计划时间；null 表示当前没有待执行的重连 */
  nextReconnectAt?: number | null
  lastError?: ChannelErrorInfo
  permissions?: PermissionCheckResult
  updatedAt: number
}

/**
 * 状态补丁。与 `Partial<ProjectChannelStatus>` 的唯一差别在 `lastError`：
 * 传 `null` 表示**显式清除**上次错误（连接恢复时必须清），传 `undefined` 表示不改。
 * 否则「握手超时后又连上了」会永久留一条红字。
 */
export type ChannelStatusPatch = Omit<Partial<ProjectChannelStatus>, 'lastError'> & {
  lastError?: ChannelErrorInfo | null
}

/** 供 Web 面板轮询/推送使用的连接状态快照（在原始快照上附加派生健康度） */
export interface ChannelStateSnapshot extends ProjectChannelStatus {
  health: ChannelHealth
}

export type ChannelStatusEventType =
  | 'status_changed'
  | 'outbox_changed'
  | 'permission_alert'

/** 状态变更事件（供 Web 面板通过 SSE / WebSocket 推送更新 UI） */
export interface ChannelStatusEvent {
  type: ChannelStatusEventType
  projectId: string
  previousStatus?: BotConnectionStatus
  snapshot: ProjectChannelStatus
  timestamp: number
}
