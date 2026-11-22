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
  error?: string
}

/** 单个项目 Bot 的实时状态快照（供 Web 面板首屏拉取） */
export interface ProjectChannelStatus {
  projectId: string
  appId: string
  status: BotConnectionStatus
  /** 离线持久化出站队列中待补发的消息条数 */
  pendingOutboxCount: number
  lastConnectedAt?: number
  lastError?: ChannelErrorInfo
  permissions?: PermissionCheckResult
  updatedAt: number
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
