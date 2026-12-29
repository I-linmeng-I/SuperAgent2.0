/**
 * 面板本地预览（假数据，不连飞书）。
 *
 * 用途：只调 UI 时不必启动真 Bot。
 * 运行：`npx tsx src/panel/dev-preview.ts`
 */

import { startPanelServer } from './server.js'
import type { PanelDataSource } from './types.js'
import type { ProjectEditPatch, ProjectEditView } from './projects.js'
import type { ChannelStateSnapshot, ChannelStatusEvent } from '../domain/channel-status.js'
import {
  OPTIONAL_SCOPES,
  REQUIRED_CALLBACKS,
  REQUIRED_EVENTS,
  REQUIRED_SCOPES,
} from '../lark/permissions.js'

/** 预览用：把「已开通」列表摊成逐项状态（真实实现见 `lark/permissions.ts`） */
function previewScopes(granted: readonly string[]) {
  const set = new Set(granted)
  return [...REQUIRED_SCOPES, ...OPTIONAL_SCOPES].map((spec) => ({ ...spec, granted: set.has(spec.scope) }))
}

function previewEvents(granted: readonly string[]) {
  const set = new Set(granted)
  return REQUIRED_EVENTS.map((spec) => ({ ...spec, granted: set.has(spec.event) }))
}

function previewCallbacks(granted: readonly string[]) {
  const set = new Set(granted)
  return REQUIRED_CALLBACKS.map((spec) => ({ ...spec, granted: set.has(spec.event) }))
}

const now = Date.now()

const states: ChannelStateSnapshot[] = [
  {
    projectId: 'default-assistant',
    appId: 'cli_a1b2c3',
    status: 'connected',
    health: 'ok',
    wsState: 'connected',
    pendingOutboxCount: 0,
    reconnectAttempts: 0,
    lastConnectedAt: now - 47 * 60_000,
    lastInboundAt: now - 8_000,
    nextReconnectAt: null,
    permissions: {
      projectId: 'default-assistant',
      appId: 'cli_a1b2c3',
      ok: true,
      checkedAt: now - 47 * 60_000,
      grantedScopes: ['im:message', 'im:message.send_as_bot', 'im:chat'],
      missingRequired: [],
      missingOptional: [],
      scopes: previewScopes(['im:message', 'im:message.send_as_bot', 'im:chat']),
      events: previewEvents(REQUIRED_EVENTS.map((spec) => spec.event)),
      callbacks: previewCallbacks(REQUIRED_CALLBACKS.map((spec) => spec.event)),
      missingEvents: [],
      missingCallbacks: [],
      eventsChecked: true,
      callbacksChecked: true,
    },
    updatedAt: now,
  },
  {
    projectId: 'html-tools',
    appId: 'cli_d4e5f6',
    status: 'reconnecting',
    health: 'degraded',
    wsState: 'reconnecting',
    pendingOutboxCount: 3,
    reconnectAttempts: 2,
    lastConnectedAt: now - 96 * 60_000,
    lastInboundAt: now - 31 * 60_000,
    nextReconnectAt: now + 12_000,
    lastError: { code: 'ws_closed', message: 'WebSocket closed abnormally (1006)', at: now - 4000 },
    permissions: {
      projectId: 'html-tools',
      appId: 'cli_d4e5f6',
      ok: false,
      checkedAt: now - 96 * 60_000,
      grantedScopes: ['im:message'],
      missingRequired: [{ scope: 'im:message.send_as_bot', description: '以应用身份发消息', required: true }],
      missingOptional: [],
      scopes: previewScopes(['im:message']),
      events: previewEvents(['im.message.receive_v1']),
      callbacks: previewCallbacks([]),
      missingEvents: REQUIRED_EVENTS.filter((spec) => spec.event !== 'im.message.receive_v1'),
      missingCallbacks: [...REQUIRED_CALLBACKS],
      eventsChecked: true,
      callbacksChecked: true,
    },
    updatedAt: now,
  },
  {
    projectId: 'html-tools-2',
    appId: 'cli_g7h8i9',
    status: 'disconnected',
    health: 'down',
    wsState: 'failed',
    pendingOutboxCount: 11,
    reconnectAttempts: 7,
    lastConnectedAt: now - 5 * 3600_000,
    nextReconnectAt: null,
    lastError: { code: 'auth_failed', message: 'app_secret invalid', at: now - 3 * 3600_000 },
    updatedAt: now,
  },
]

const previewProjects = [
  { id: 'default-assistant', name: '默认助手', repoPath: 'd:/SourceCode/assistant', baseBranch: 'main' },
  { id: 'html-tools', name: 'HTML 工具', repoPath: 'd:/SourceCode/html-tools', baseBranch: 'main' },
  { id: 'html-tools-2', name: 'HTML 工具（备用）', repoPath: 'd:/SourceCode/html-tools-2', baseBranch: 'dev' },
  { id: 'not-started', name: '未启动项目', repoPath: 'd:/SourceCode/other', baseBranch: 'main' },
]

const previewListeners = new Set<(event: ChannelStatusEvent) => void>()

const source: PanelDataSource = {
  listProjects: () => previewProjects,
  getChannelStates: () => states,
  onChannelStateChange: (listener) => {
    previewListeners.add(listener)
    return () => {
      previewListeners.delete(listener)
    }
  },
  reconnect: async (projectId) => {
    console.log(`[dev-preview] 触发重连：${projectId}`)
    // 模拟「连上后重新查一遍权限」：1.2 秒后把 checkedAt 变新并清空缺失，
    // 面板据此把「重连中…」换成本次检查结果
    const state = states.find((row) => row.projectId === projectId)
    if (!state) return
    setTimeout(() => {
      if (state.permissions) {
        state.permissions = {
          ...state.permissions,
          ok: true,
          checkedAt: Date.now(),
          missingRequired: [],
          missingOptional: [],
          missingEvents: [],
          missingCallbacks: [],
        }
      }
      for (const listener of previewListeners) {
        listener({
          type: 'status_changed',
          projectId,
          previousStatus: state.status,
          snapshot: state,
          timestamp: Date.now(),
        })
      }
    }, 1200)
  },
  clearChannelError: (projectId) => {
    const state = states.find((row) => row.projectId === projectId)
    if (!state) return
    const previousStatus = state.status
    delete state.lastError
    for (const listener of previewListeners) {
      listener({
        type: 'status_changed',
        projectId,
        previousStatus,
        snapshot: state,
        timestamp: Date.now(),
      })
    }
  },
  // 假数据编辑：只证明 UI 通路，不落盘
  readProject: async (projectId) => previewView(projectId),
  saveProject: async (projectId, patch) => applyPreviewPatch(projectId, patch),
  deleteProject: async (projectId) => {
    console.log(`[dev-preview] 删除项目：${projectId}`)
  },
  readProjectDefaults: async () => ({
    availableProviders: ['软件订阅', 'teamorouter', 'cheap'],
    availableModels: ['deepseek-flash', 'deepseek-pro'],
    availableModelsByHarness: {
      copilot: ['deepseek-flash', 'deepseek-pro'],
      zcode: ['deepseek-flash', 'deepseek-pro'],
      codex: ['deepseek-flash', 'deepseek-pro'],
      antigravity: [],
      dsh: [],
    },
    modelEntries: [
      { id: 'deepseek-flash', provider: 'teamorouter', displayName: 'DeepSeek（贵）' },
      { id: 'deepseek-flash', provider: 'cheap', displayName: 'DeepSeek（便宜）' },
      { id: 'deepseek-pro', provider: 'teamorouter', displayName: 'DeepSeek Pro' },
    ],
  }),
  createProject: async (input) => {
    console.log(`[dev-preview] 新建项目：${input.id}`, input)
    previewProjects.push({
      id: input.id,
      name: input.name,
      repoPath: input.repoPath,
      baseBranch: input.baseBranch,
    })
    return previewView(input.id)
  },
  // 假重启：只证明顶栏按钮与「等面板回来」的轮询通路
  restartService: async () => {
    console.log('[dev-preview] 触发重启（假）')
  },
  restartTask: async () => ({ message: '已重开会话（演示）。' }),
  // 假 MCP 清单：只证明「设置页打开即向 harness 要一次」这条通路与多选 UI
  readMcpServers: async () => [
    { name: 'blender', source: 'user', type: 'stdio', enabled: true },
    { name: 'comfy', source: 'user', type: 'stdio', enabled: true },
    { name: 'github', source: 'user', type: 'http', enabled: true },
    { name: 'microsoft/markitdown', source: 'user', type: 'stdio', enabled: true },
    { name: 'playwright', source: 'user', type: 'stdio', enabled: true },
    { name: 'unity', source: 'user', type: 'stdio', enabled: true },
    { name: 'hindsight', source: 'user', type: 'stdio', enabled: true },
  ],
  // 假订阅模型：只证明模型下拉会按 harness 现拉；Copilot 恒含 auto
  readHarnessModels: async (harness) =>
    harness === 'copilot'
      ? [
          { id: 'auto', name: 'Auto' },
          { id: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5' },
          { id: 'gpt-5', name: 'GPT-5' },
        ]
      : [{ id: 'GLM-5.4', name: 'GLM-5.4' }, { id: 'GLM-5.3', name: 'GLM-5.3' }],
  // 假机器人信息：只为证明「检测 → 绿字显示名字」这条通路
  checkBotCredentials: async (appId: string) => ({ appId, name: '演示机器人' }),
  // 假 active 任务：预览「合并 / 重开 / 删除」按钮与合并后保留工作区的提示
  listActiveTasks: async (projectId) =>
    projectId === 'default-assistant'
      ? [
          {
            taskId: 't-demo',
            title: '演示任务（合并后保留工作区）',
            phase: 'active',
            currentAgent: 'worker',
            updatedAt: new Date().toISOString(),
            worktreePath: 'D:/SourceCode/SuperAgent2.0/.worktrees/demo/t-demo',
          },
        ]
      : [],
  settleTask: async (input) =>
    input.mode === 'approve'
      ? {
          status: 'merged' as const,
          message: '已合并修改内容，临时工作区保留，仍然可继续对话。',
        }
      : input.mode === 'delete' || input.mode === 'reject'
        ? {
            status: 'deleted' as const,
            message: '已删除任务并清理临时工作区，任务已彻底结束、无法继续对话。',
          }
        : { status: 'card' as const, message: '已发卡（演示）。' },
  // 假凭据：预览没有 data/config.json，也必须能走一遍「按 appId 检测权限」的流程（F9）
  readProjectCredentials: async () => ({ appId: 'cli_demo_preview', appSecret: 'preview-secret' }),
  // 假权限预检：故意缺「更新消息」权限与「消息撤回」事件，演示「只让用户补缺的」
  checkPermissionsByCredentials: async () => {
    const granted = REQUIRED_SCOPES.map((spec) => spec.scope).filter((s) => s !== 'im:message:update')
    const events = REQUIRED_EVENTS.map((spec) => spec.event).filter((e) => e !== 'im.message.recalled_v1')
    const callbacks = REQUIRED_CALLBACKS.map((spec) => spec.event)
    const scopes = previewScopes(granted)
    return {
      projectId: 'default-assistant',
      appId: 'cli_demo_preview',
      ok: false,
      checkedAt: Date.now(),
      grantedScopes: granted,
      missingRequired: scopes.filter((s) => s.required && !s.granted),
      missingOptional: scopes.filter((s) => !s.required && !s.granted),
      scopes,
      events: previewEvents(events),
      callbacks: previewCallbacks(callbacks),
      missingEvents: REQUIRED_EVENTS.filter((spec) => !events.includes(spec.event)),
      missingCallbacks: [],
      eventsChecked: true,
      callbacksChecked: true,
    }
  },
}

const previewModels = () => ({
  router: { provider: 'teamorouter', model: 'deepseek-flash', harness: 'copilot' as const, reasoning: 'low' as const },
  planner: { provider: 'teamorouter', model: 'deepseek-flash', harness: 'copilot' as const, reasoning: 'medium' as const },
  worker: { provider: 'teamorouter', model: 'deepseek-flash', harness: 'copilot' as const, reasoning: 'medium' as const },
  memory: { provider: 'teamorouter', model: 'deepseek-flash', harness: 'copilot' as const, reasoning: 'minimal' as const },
})

const previewState = new Map<string, ProjectEditView>()

function previewView(projectId: string): ProjectEditView {
  const existing = previewState.get(projectId)
  if (existing) return existing
  const row = source
    .listProjects()
    .find((project) => project.id === projectId)
  const view: ProjectEditView = {
    id: projectId,
    name: row?.name ?? projectId,
    repoPath: row?.repoPath ?? '',
    baseBranch: row?.baseBranch ?? 'main',
    appId: 'cli_demo123456',
    appSecret: 'iEzW…5pvY',
    hasSecret: true,
    harness: 'copilot',
    models: previewModels(),
    // 其中一个项目已设白名单（演示「按项目不同」）
    ...(projectId === 'html-tools' ? { workerMcpServers: ['github', 'playwright'] } : {}),
    isDefault: projectId === 'default-assistant',
    availableProviders: ['软件订阅', 'teamorouter', 'cheap'],
    availableModels: ['deepseek-flash', 'deepseek-pro'],
    modelEntries: [
      { id: 'deepseek-flash', provider: 'teamorouter', displayName: 'DeepSeek（贵）' },
      { id: 'deepseek-flash', provider: 'cheap', displayName: 'DeepSeek（便宜）' },
      { id: 'deepseek-pro', provider: 'teamorouter', displayName: 'DeepSeek Pro' },
    ],
    availableModelsByHarness: {
      copilot: ['deepseek-flash', 'deepseek-pro'],
      zcode: ['deepseek-flash', 'deepseek-pro'],
      codex: ['deepseek-flash', 'deepseek-pro'],
      antigravity: [],
      dsh: [],
    },
  }
  previewState.set(projectId, view)
  return view
}

function applyPreviewPatch(projectId: string, patch: ProjectEditPatch): ProjectEditView {
  const view = previewView(projectId)
  if (patch.name !== undefined) view.name = patch.name
  if (patch.repoPath !== undefined) view.repoPath = patch.repoPath
  if (patch.baseBranch !== undefined) view.baseBranch = patch.baseBranch
  if (patch.appId !== undefined) view.appId = patch.appId
  if (patch.appSecret) {
    view.appSecret = patch.appSecret
    view.hasSecret = true
  }
  for (const role of ['router', 'planner', 'worker', 'memory'] as const) {
    const rolePatch = patch.models?.[role]
    if (!rolePatch) continue
    if (rolePatch.provider !== undefined) view.models[role].provider = rolePatch.provider
    if (rolePatch.model !== undefined) view.models[role].model = rolePatch.model
    if (rolePatch.reasoning !== undefined) view.models[role].reasoning = rolePatch.reasoning || ''
  }
  if (patch.workerMcpServers === null) delete view.workerMcpServers
  else if (Array.isArray(patch.workerMcpServers)) view.workerMcpServers = [...patch.workerMcpServers]
  console.log(`[dev-preview] 保存项目：${projectId}`, patch)
  return view
}

const server = await startPanelServer({
  source,
  // 编排层注入 PORT / SUPERAGENT_PORT；本地手工预览仍可用 PANEL_PORT 覆盖
  port: Number(process.env.PANEL_PORT ?? process.env.PORT ?? process.env.SUPERAGENT_PORT ?? 4321),
})
console.log(`面板预览：${server.url}`)
