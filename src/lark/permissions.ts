import type { PermissionCheckResult, PermissionScopeSpec } from '../domain/channel-status.js'

export const REQUIRED_SCOPES: PermissionScopeSpec[] = [
  { scope: 'im:message:readonly', description: '获取单聊、群组消息', required: true },
  { scope: 'im:message.group_msg', description: '获取群组中非@机器人消息', required: true },
  { scope: 'im:message.group_at_msg:readonly', description: '获取群组中用户@机器人消息', required: true },
  { scope: 'im:message.p2p_msg:readonly', description: '读取用户发给机器人的单聊消息', required: true },
  { scope: 'im:chat:read', description: '查看群信息', required: true },
  { scope: 'im:resource', description: '获取与上传图片或文件资源', required: true },
  { scope: 'im:message:send_as_bot', description: '以应用的身份发消息', required: true },
  { scope: 'im:message:update', description: '更新消息', required: true },
  { scope: 'cardkit:card:read', description: '获取卡片信息', required: true },
  { scope: 'cardkit:card:write', description: '创建与更新卡片', required: true },
]

export const OPTIONAL_SCOPES: PermissionScopeSpec[] = [
  { scope: 'drive:file:readonly', description: '查看云空间中文件元数据', required: false },
  { scope: 'drive:file:download', description: '下载云空间文件', required: false },
]

export interface AppScopeFetcher {
  fetchScopes(appId: string, appSecret: string): Promise<string[]>
}

export class PermissionInspector {
  constructor(private readonly fetcher: AppScopeFetcher) {}

  async check(projectId: string, appId: string, appSecret: string): Promise<PermissionCheckResult> {
    try {
      const grantedScopes = await this.fetcher.fetchScopes(appId, appSecret)
      const grantedSet = new Set(grantedScopes)

      const missingRequired = REQUIRED_SCOPES.filter(s => !grantedSet.has(s.scope))
      const missingOptional = OPTIONAL_SCOPES.filter(s => !grantedSet.has(s.scope))
      const scopes = [...REQUIRED_SCOPES, ...OPTIONAL_SCOPES].map(spec => ({
        ...spec,
        granted: grantedSet.has(spec.scope),
      }))

      return {
        projectId,
        appId,
        ok: missingRequired.length === 0,
        checkedAt: Date.now(),
        grantedScopes,
        missingRequired,
        missingOptional,
        scopes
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
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }
}
