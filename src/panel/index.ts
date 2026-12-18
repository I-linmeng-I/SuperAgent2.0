/**
 * 面板对外出口。
 *
 * 装配方式（等 `src/index.ts` 落地时接进去）：
 * ```ts
 * const panel = await startPanelServer({
 *   source: createPanelDataSource(lark, loaded.projects),
 *   port: loaded.global.web.port,
 * })
 * ```
 */

import type { ProjectConfig } from '../config/project.js'
import type { FlowTask } from '../flows/index.js'
import type { SettleTaskInput, SettleTaskResult } from '../flows/settle.js'
import type { HarnessKind } from '../harness/types.js'
import {
  ProjectEditError,
  createProjectConfig,
  deleteProjectConfig,
  readProjectCreateDefaults,
  readProjectCredentials,
  readProjectEditView,
  saveProjectEdit,
  switchProjectHarnessConfig,
  type PanelModelEntry,
  type ProjectCreateInput,
  type ProjectEditPatch,
  type ProjectEditView,
} from './projects.js'
import type {
  OpenDirResult,
  PanelChannelSource,
  PanelDataSource,
  PanelBotInfo,
  PanelHarnessModel,
  PanelMcpServer,
  PanelProjectInfo,
} from './types.js'
import type { PermissionCheckResult } from '../domain/channel-status.js'
import type { PanelUpdateController } from '../update/types.js'

export { startPanelServer } from './server.js'
export type { PanelServer, PanelServerOptions } from './server.js'
export { buildSnapshot, deriveHealth, summarize, toChannelView } from './snapshot.js'
export {
  PANEL_HARNESSES,
  PANEL_ROLES,
  REASONING_LEVELS,
  ROLE_LABELS,
  ProjectEditError,
  createProjectConfig,
  deleteProjectConfig,
  readProjectCreateDefaults,
  readProjectEditView,
  saveProjectEdit,
  switchProjectHarnessConfig,
} from './projects.js'
export type {
  PanelModelEntry,
  PanelRole,
  ProjectCreateDefaults,
  ProjectCreateInput,
  ProjectEditErrorCode,
  ProjectEditPatch,
  ProjectEditView,
  ProjectRoleCreateInput,
  ProjectRoleEditView,
  ProjectRolePatch,
  ReasoningLevel,
} from './projects.js'
export type {
  PanelChannelSource,
  PanelChannelView,
  PanelDataSource,
  PanelHarnessModel,
  PanelMcpServer,
  PanelProjectInfo,
  PanelSnapshot,
  PanelSummary,
  PanelTask,
  OpenDirResult,
} from './types.js'
export type { UpdateView } from '../update/types.js'

export { GUIDE_CSS, GUIDE_JS } from './guide.js'
export {
  AGENT_EXPLANATIONS,
  ONBOARD_SCREENSHOTS,
  ONBOARD_STEPS,
  deriveOnboardState,
  readOnboardAck,
  writeOnboardAck,
} from './onboard.js'
export type {
  OnboardAck,
  OnboardSignals,
  OnboardStateView,
  OnboardStepId,
  OnboardStepState,
} from './onboard.js'

/**
 * 白名单投影：只取面板需要的身份字段。
 *
 * 刻意逐字段赋值而不是 spread，避免将来 `ProjectConfig` 新增 `appSecret` /
 * `githubToken` 之类字段时被顺手带到浏览器。
 */
export function toPanelProjectInfo(project: ProjectConfig): PanelProjectInfo {
  return {
    id: project.id,
    name: project.name,
    repoPath: project.repoPath,
    baseBranch: project.baseBranch,
    harness: project.harness ?? project.models.worker?.harness ?? 'copilot',
  }
}

/** 把通信层 + 项目清单组装成面板数据源 */
export function createPanelDataSource(
  channels: PanelChannelSource,
  projects: readonly ProjectConfig[] | readonly PanelProjectInfo[],
  options: {
    dataDir?: string
    readMcpServers?: () => Promise<PanelMcpServer[]>
    /** 某个 harness 的软件订阅模型（模型下拉现问） */
    readHarnessModels?: (harness: HarnessKind) => Promise<PanelHarnessModel[]>
    /** 用一组凭据直接预检飞书权限（引导第二步用，不依赖已连接的通道） */
    checkPermissionsByCredentials?: (appId: string, appSecret: string) => Promise<PermissionCheckResult>
    /** 用一组凭据探「机器人信息」（应用名），兼作凭据校验 */
    checkBotCredentials?: (appId: string, appSecret: string) => Promise<PanelBotInfo>
    listActiveTasks?: (projectId: string) => Promise<FlowTask[]>
    settleTask?: (input: SettleTaskInput) => Promise<SettleTaskResult>
    /** 面板上的「重开任务」：销毁会话 + 回退工作区 + 复述 */
    restartTask?: (input: { projectId: string; taskId: string }) => Promise<{ message: string }>
    /**
     * 删除项目目录前先释放该项目持有的句柄。
     *
     * Windows 上 SQLite 连接不关，`fs.rm` 会因文件被占用而失败，
     * 所以面板删项目前必须先把 memory.db 关掉。
     */
    closeProjectDb?: (projectId: string) => void
    /** 无活跃任务时热切换项目 harness 后的运行时同步钩子 */
    onHarnessSwitched?: (projectId: string, harness: HarnessKind) => Promise<void>
    /** 无活跃任务时运行期配置（供应商/模型/思考强度/工人 MCP）改动后的同步钩子（重读配置并释放旧会话） */
    onModelsChanged?: (projectId: string) => Promise<void>
    /** 一键重启后端服务（进程内 shutdown → start）；未提供时面板按钮报 501 */
    restartService?: () => Promise<void>
    /** 一键更新（检测 / 下载 / 安装重启）；未提供时面板隐藏更新按钮 */
    update?: PanelUpdateController
    /** 在系统文件管理器里打开任务 worktree；未提供时路径只显示纯文本 */
    openPath?: (target: string) => Promise<OpenDirResult>
    /** 面板手动刷新时顺手清扫死 worktree（单飞、不阻塞响应） */
    sweepDeadWorktrees?: () => void
  } = {},
): PanelDataSource {
  const infos: PanelProjectInfo[] = projects.map((project) =>
    'appSecret' in project
      ? toPanelProjectInfo(project as ProjectConfig)
      : {
          id: project.id,
          name: project.name,
          repoPath: project.repoPath,
          baseBranch: project.baseBranch,
          ...(project.harness ? { harness: project.harness } : {}),
        },
  )
  const dataDir = options.dataDir ?? 'data'

  return {
    listProjects: () => infos,
    getChannelStates: () => channels.getChannelStates(),
    onChannelStateChange: (listener) => channels.onChannelStateChange(listener),
    // 运维例外：手动重连。通信层不提供时省略该方法，面板自动隐藏按钮。
    ...(channels.reconnectProject
      ? { reconnect: (projectId: string) => channels.reconnectProject!(projectId) }
      : {}),
    ...(channels.clearChannelError
      ? { clearChannelError: (projectId: string) => channels.clearChannelError!(projectId) }
      : {}),
    // 项目编辑/删除：只写 project.json，需重启生效；内存清单同步更新，避免面板留着已删的行。
    readProject: (projectId: string) => readProjectEditView(dataDir, projectId),
    saveProject: async (projectId: string, patch: ProjectEditPatch): Promise<ProjectEditView> => {
      // 换供应商/模型/思考强度/工人 MCP 只有在「没有轮次在跑」时才允许热生效：
      // 这里先算出「运行时会话构造参数有没有变」
      const active = options.listActiveTasks
        ? await options.listActiveTasks(projectId).catch(() => undefined)
        : undefined
      const before = await readProjectEditView(dataDir, projectId).catch(() => undefined)
      let runtimeChanged = false
      let providerChanged = false
      if (patch.models && before) {
        for (const [role, entry] of Object.entries(patch.models)) {
          if (!entry) continue
          const current = before.models[role as keyof typeof before.models]
          if (typeof entry.provider === 'string' && entry.provider !== current?.provider) {
            providerChanged = true
            runtimeChanged = true
          }
          if (
            typeof entry.model === 'string' && entry.model !== current?.model
          ) {
            runtimeChanged = true
          }
          if (entry.harness !== undefined && entry.harness !== current?.harness) {
            runtimeChanged = true
          }
          // 思考强度也只在建会话时用一次，不同步就真的不生效
          if (entry.reasoning != null && entry.reasoning !== current?.reasoning) {
            runtimeChanged = true
          }
        }
      }
      if (patch.workerMcpServers !== undefined && before) {
        const beforeMcp = [...(before.workerMcpServers ?? [])].sort().join('\u0000')
        const nextMcp = [...(patch.workerMcpServers ?? [])].sort().join('\u0000')
        if (beforeMcp !== nextMcp) runtimeChanged = true
      }
      // 拦的判据是「有轮次正在跑」，不是「有活跃任务」：等用户回话 / 停在 blocked 的
      // 任务没在跑，不该把人锁死（中转商挂掉时正是靠换供应商把任务救回来）。
      const busy = (active ?? []).some((task) => task.running === true)
      if (providerChanged && busy) {
        throw new ProjectEditError(
          'conflict',
          `项目 "${projectId}" 有正在执行的轮次，等这一轮跑完（或先发 /stop 停止本轮输出）后再切换供应商`,
        )
      }
      const view = await saveProjectEdit(dataDir, projectId, patch)
      const existing = infos.find((info) => info.id === projectId)
      if (existing) {
        existing.name = view.name
        existing.repoPath = view.repoPath
        existing.baseBranch = view.baseBranch
        existing.harness = view.harness
      } else {
        infos.push({
          id: view.id,
          name: view.name,
          repoPath: view.repoPath,
          baseBranch: view.baseBranch,
          harness: view.harness,
        })
      }
      // 供应商/模型/思考强度/工人 MCP（含每个 agent 的 harness）在没有轮次在跑时热生效：
      // 同步内存配置并释放旧会话
      if (runtimeChanged && !busy) {
        await options.onModelsChanged?.(projectId)
      }
      return view
    },
    switchProjectHarness: async (
      projectId: string,
      harness: HarnessKind,
    ): Promise<ProjectEditView> => {
      if (options.listActiveTasks) {
        const active = await options.listActiveTasks(projectId)
        if (active.length > 0) {
          throw new ProjectEditError(
            'conflict',
            `项目 "${projectId}" 当前有 ${active.length} 个活跃任务，请先完成或删除后再切换 harness`,
          )
        }
      }
      const view = await switchProjectHarnessConfig(dataDir, projectId, harness)
      const existing = infos.find((info) => info.id === projectId)
      if (existing) {
        existing.harness = view.harness
      }
      await options.onHarnessSwitched?.(projectId, view.harness)
      return view
    },
    deleteProject: async (projectId: string): Promise<void> => {
      options.closeProjectDb?.(projectId)
      await deleteProjectConfig(dataDir, projectId)
      const index = infos.findIndex((info) => info.id === projectId)
      if (index >= 0) infos.splice(index, 1)
    },
    // 新建项目（绑定已有仓库路径）：写 project.json，需重启生效；内存清单同步补行。
    readProjectDefaults: () => readProjectCreateDefaults(dataDir),
    readProjectCredentials: (projectId: string) => readProjectCredentials(dataDir, projectId),
    createProject: async (input: ProjectCreateInput): Promise<ProjectEditView> => {
      const view = await createProjectConfig(dataDir, input)
      infos.push({
        id: view.id,
        name: view.name,
        repoPath: view.repoPath,
        baseBranch: view.baseBranch,
        harness: view.harness,
      })
      return view
    },
    // 一键重启：面板按钮 → `POST /api/restart` → 进程内 restartService()
    ...(options.restartService ? { restartService: options.restartService } : {}),
    // 一键更新：检测版本清单 → 下载 → 安装并真重启（另起进程才能加载新代码）
    ...(options.update ? { update: options.update } : {}),
    // MCP 清单：直接问 harness（`rpc.mcp.discover`），不读配置文件
    ...(options.readMcpServers ? { readMcpServers: options.readMcpServers } : {}),
    ...(options.readHarnessModels ? { readHarnessModels: options.readHarnessModels } : {}),
    ...(options.checkPermissionsByCredentials
      ? { checkPermissionsByCredentials: options.checkPermissionsByCredentials }
      : {}),
    ...(options.checkBotCredentials ? { checkBotCredentials: options.checkBotCredentials } : {}),
    ...(options.listActiveTasks ? { listActiveTasks: options.listActiveTasks } : {}),
    ...(options.settleTask ? { settleTask: options.settleTask } : {}),
    ...(options.restartTask ? { restartTask: options.restartTask } : {}),
    ...(options.openPath ? { openPath: options.openPath } : {}),
    ...(options.sweepDeadWorktrees
      ? { sweepDeadWorktrees: options.sweepDeadWorktrees }
      : {}),
  }
}
