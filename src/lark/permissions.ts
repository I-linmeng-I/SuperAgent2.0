import type {
  PermissionCheckResult,
  PermissionEventSpec,
  PermissionEventStatus,
  PermissionScopeSpec,
} from '../domain/channel-status.js'

export const REQUIRED_SCOPES: PermissionScopeSpec[] = [
  { scope: 'im:message:readonly', description: '获取单聊、群组消息', required: true },
  { scope: 'im:message.group_msg', description: '获取群组中所有消息（敏感权限）', required: true },
  { scope: 'im:message.group_at_msg:readonly', description: '获取群组中用户@机器人消息', required: true },
  { scope: 'im:message.p2p_msg:readonly', description: '读取用户发给机器人的单聊消息', required: true },
  { scope: 'im:chat:read', description: '查看群信息', required: true },
  { scope: 'im:resource', description: '获取与上传图片或文件资源', required: true },
  { scope: 'im:message:send_as_bot', description: '以应用的身份发消息', required: true },
  { scope: 'im:message:update', description: '更新消息', required: true },
  // 撤回消息（im:message:recall）不再单列为必检：飞书「撤回消息」接口允许
  // im:message / im:message:recall / im:message:send_as_bot 任一权限调用，
  // 而 send_as_bot 已在必检里。之前把它单列，应用信息接口一旦滞后就会永远误报缺权限。
  { scope: 'cardkit:card:read', description: '获取卡片信息', required: true },
  { scope: 'cardkit:card:write', description: '创建与更新卡片', required: true },
]

export const OPTIONAL_SCOPES: PermissionScopeSpec[] = [
  { scope: 'drive:file:readonly', description: '查看云空间中文件元数据', required: false },
  { scope: 'drive:file:download', description: '下载云空间文件', required: false },
]

/**
 * 长连接必须订阅的事件。
 *
 * 这些不是 OAuth scope：scope 只决定能不能调 API，没订阅事件则消息 / 按钮点击
 * 根本不会推过来 —— 任务建了也跑不动，所以与 scope 一起在闸门处拦截。
 */
export const REQUIRED_EVENTS: PermissionEventSpec[] = [
  {
    event: 'im.message.receive_v1',
    description: '接收消息（机器人对话的基础）',
    required: true,
  },
  {
    event: 'im.chat.member.bot.added_v1',
    description: '机器人进群（首次绑定项目群依赖它）',
    required: true,
  },
  {
    event: 'im.message.recalled_v1',
    description: '消息撤回（用户撤回首条消息 = 回滚本任务）',
    required: true,
  },
]

/** 卡片按钮（批准/打回、重试等）走的是回调订阅，不是事件订阅 */
export const REQUIRED_CALLBACKS: PermissionEventSpec[] = [
  {
    event: 'card.action.trigger',
    description: '卡片回传交互回调（批准/打回、重试等按钮点击）',
    required: true,
  },
]

/** 应用当前已订阅的事件与回调（查询不到的部分用 checked=false 标成未知） */
export interface AppSubscriptions {
  events: string[]
  callbacks: string[]
  eventsChecked: boolean
  callbacksChecked: boolean
}

export interface AppScopeFetcher {
  fetchScopes(appId: string, appSecret: string): Promise<string[]>
  /**
   * 事件 / 回调订阅查询。飞书没有统一的「应用订阅配置」API：
   * - 有 `admin:app.info:readonly` 时可查企业安装列表，事件与回调都能拿到；
   * - 只有 `application:application:self_manage` 时只能查应用版本，拿得到事件、拿不到回调。
   * 实现方按可用性返回 checked=false，调用方不得把「未知」当成「缺失」。
   */
  fetchSubscriptions?(appId: string, appSecret: string): Promise<AppSubscriptions>
}

function withGranted(
  specs: PermissionEventSpec[],
  granted: Set<string>,
): PermissionEventStatus[] {
  return specs.map((spec) => ({ ...spec, granted: granted.has(spec.event) }))
}

export class PermissionInspector {
  constructor(private readonly fetcher: AppScopeFetcher) {}

  async check(projectId: string, appId: string, appSecret: string): Promise<PermissionCheckResult> {
    try {
      const grantedScopes = await this.fetcher.fetchScopes(appId, appSecret)
      const grantedSet = new Set(grantedScopes)

      let subscriptions: AppSubscriptions | undefined
      let subscriptionsError: string | undefined
      if (this.fetcher.fetchSubscriptions) {
        try {
          subscriptions = await this.fetcher.fetchSubscriptions(appId, appSecret)
        } catch (err) {
          subscriptionsError = err instanceof Error ? err.message : String(err)
        }
      } else {
        subscriptionsError = '通信层未提供事件 / 回调订阅查询'
      }

      const eventSet = new Set(subscriptions?.events ?? [])
      const callbackSet = new Set(subscriptions?.callbacks ?? [])
      const events = withGranted(REQUIRED_EVENTS, eventSet)
      const callbacks = withGranted(REQUIRED_CALLBACKS, callbackSet)
      const eventsChecked = subscriptions?.eventsChecked === true
      const callbacksChecked = subscriptions?.callbacksChecked === true

      const missingRequired = REQUIRED_SCOPES.filter(s => !grantedSet.has(s.scope))
      const missingOptional = OPTIONAL_SCOPES.filter(s => !grantedSet.has(s.scope))
      // 「未知」不是「缺失」：只有确实查到订阅列表时才判定缺项
      const missingEvents = eventsChecked
        ? REQUIRED_EVENTS.filter((spec) => !eventSet.has(spec.event))
        : []
      const missingCallbacks = callbacksChecked
        ? REQUIRED_CALLBACKS.filter((spec) => !callbackSet.has(spec.event))
        : []
      const scopes = [...REQUIRED_SCOPES, ...OPTIONAL_SCOPES].map(spec => ({
        ...spec,
        granted: grantedSet.has(spec.scope),
      }))

      return {
        projectId,
        appId,
        ok:
          missingRequired.length === 0 &&
          missingEvents.length === 0 &&
          missingCallbacks.length === 0,
        checkedAt: Date.now(),
        grantedScopes,
        missingRequired,
        missingOptional,
        scopes,
        events,
        callbacks,
        missingEvents,
        missingCallbacks,
        eventsChecked,
        callbacksChecked,
        ...(subscriptionsError !== undefined ? { subscriptionsError } : {}),
      }
    } catch (err) {
      return {
        projectId,
        appId,
        ok: false,
        checkedAt: Date.now(),
        grantedScopes: [],
        missingRequired: [],
        missingOptional: [],
        // 查询失败时拿不到任何条目状态 —— 空表就是「未知」，不要伪造「全缺」
        scopes: [],
        events: [],
        callbacks: [],
        missingEvents: [],
        missingCallbacks: [],
        eventsChecked: false,
        callbacksChecked: false,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }
}
