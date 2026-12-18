/**
 * Web 面板契约与数据模型。
 *
 * 面板展示通道状态、维护项目与设置；任务提交/删除只能通过注入的 flows 结算服务执行。
 * 本文件不引用 `domain/ports.ts`，避免与编排层正在增长的端口段争抢同一批文件。
 */

import type { SettleTaskInput, SettleTaskResult } from '../flows/settle.js'
import type { FlowTask } from '../flows/index.js'
import type { ChannelStateSnapshot, ChannelStatusEvent, PermissionCheckResult } from '../domain/channel-status.js'
import type { HarnessKind } from '../harness/types.js'
import type { PanelUpdateController } from '../update/types.js'
import type {
  ProjectCreateDefaults,
  ProjectCreateInput,
  ProjectEditPatch,
  ProjectEditView,
} from './projects.js'

/** 面板展示所需的项目身份信息（**不含** appSecret / githubToken 等任何凭据） */
export interface PanelProjectInfo {
  id: string
  name: string
  repoPath: string
  baseBranch: string
  /** 项目当前绑定的默认 harness（缺省 `'copilot'`） */
  harness?: HarnessKind
}

/** 通道快照 + 由快照时间戳派生的相对时间，供前端直接渲染 */
export interface PanelChannelView extends ChannelStateSnapshot {
  /** 距最近一次收到飞书事件的毫秒数；无记录时缺省 */
  inboundAgeMs?: number
  /** 距最近一次连接建立/恢复的毫秒数；无记录时缺省 */
  connectedAgeMs?: number
}

/** 面板首屏快照 */
export interface PanelSnapshot {
  generatedAt: number
  projects: Array<PanelProjectInfo & { channel?: PanelChannelView }>
  summary: PanelSummary
  /** 面板能力声明，前端据此决定是否渲染按钮 */
  capabilities: PanelCapabilities
}

export interface PanelCapabilities {
  /** 数据源是否提供手动重连（运维例外） */
  reconnect: boolean
  /** 数据源是否提供项目编辑/删除（只写 `project.json`，需重启生效） */
  editProjects: boolean
  /** 数据源是否提供新建项目（绑定一个已有仓库路径） */
  createProject: boolean
  /** 是否提供 active 任务列表与提交/删除结算 */
  manageTasks: boolean
  /** 是否提供一键重启后端服务（进程内先关停再 `start()`） */
  restart: boolean
  /** 是否能在系统文件管理器里打开任务 worktree（本机回环才可用） */
  openPath: boolean
  /** 是否能把通道上的报错一键清掉（否则用户只能等下次连接恢复） */
  clearError: boolean
  /** 是否允许在项目无活跃任务时切换绑定的 harness */
  switchHarness: boolean
  /** 是否提供「更新并重启」（检测版本清单 + 下载 + 安装） */
  update: boolean
}

/** 打开系统文件管理器的结果；失败必须带原因（面板直接展示给用户） */
export type OpenDirResult = { ok: true } | { ok: false; reason: string }

export type PanelTask = FlowTask

export interface PanelSummary {
  projects: number
  ok: number
  degraded: number
  down: number
  /** 所有项目待补发消息条数之和 */
  pendingOutbox: number
  /** 存在未开通必需权限的项目数 */
  permissionAlerts: number
}

/**
 * 面板数据源：面板只依赖这三个方法。
 *
 * `LarkPort` 结构上满足它，装配处直接传 `lark` 即可，无需面板反向依赖通信层实现。
 */
export interface PanelDataSource {
  listProjects(): readonly PanelProjectInfo[]
  getChannelStates(): ChannelStateSnapshot[]
  onChannelStateChange(listener: (event: ChannelStatusEvent) => void): () => void
  /** 列出项目当前 active 任务 */
  listActiveTasks?(projectId: string): Promise<PanelTask[]>
  /** 经共享结算流水线直接提交或删除任务 */
  settleTask?(input: SettleTaskInput): Promise<SettleTaskResult>
  /**
   * 重开任务（销毁工人会话 + 回退工作区 + 复述）。
   *
   * 重开不可反悔 —— 飞书侧只认用户手打的 `/reset`；面板这里是另一种人工入口，
   * 模型只能建议（`needs_restart`），不能自己按下。
   */
  restartTask?(input: { projectId: string; taskId: string }): Promise<{ message: string }>
  /**
   * 在系统文件管理器里打开一个文件夹（任务 worktree 的一键入口）。
   *
   * 只接受绝对路径且必须是存在的目录；未提供时接口 501、前端只显示纯文本路径。
   */
  openPath?(target: string): Promise<OpenDirResult>
  /**
   * 顺手清扫删除任务后没删掉的死 worktree（尽力而为、单飞、点火即忘）。
   *
   * 面板手动刷新（`GET /api/state`）时调用；未提供时什么都不做。
   */
  sweepDeadWorktrees?(): void
  /**
   * 手动重连（运维例外，不属于业务控制面）。
   * 未提供时前端隐藏按钮，接口返回 501。
   */
  reconnect?(projectId: string): Promise<void>
  /** 清除通道上最近一次报错（只动内存状态，不重连、不影响队列） */
  clearChannelError?(projectId: string): void
  /** 读项目编辑视图（`appSecret` 已打码） */
  readProject?(projectId: string): Promise<ProjectEditView>
  /**
   * 读某个项目绑定的飞书凭据（**原文，只给服务端内部查询用，不回给前端**）。
   *
   * 引导第 5 步的权限预检必须查「当前这个机器人」，不能永远查默认项目：
   * 用户后来加的仓库通常不是默认项目，查错机器人会一边误报缺权限、一边误报齐全。
   * 预览数据源用假凭据实现它，让「即使没有落盘配置也能走一遍检测」。
   */
  readProjectCredentials?(projectId: string): Promise<{ appId: string; appSecret: string } | undefined>
  /** 保存项目编辑（只写 `project.json`，需重启生效） */
  saveProject?(projectId: string, patch: ProjectEditPatch): Promise<ProjectEditView>
  /** 删除项目配置目录（不动仓库） */
  deleteProject?(projectId: string): Promise<void>
  /** 新建项目表单需要的前置上下文（可选 provider / 模型） */
  readProjectDefaults?(): Promise<ProjectCreateDefaults>
  /** 读取某个 harness 的软件订阅可用模型（模型下拉用） */
  readHarnessModels?(harness: HarnessKind): Promise<PanelHarnessModel[]>
  /**
   * 用一组凭据（App ID / Secret）直接预检飞书权限，**不依赖已连接的通道**。
   *
   * 新手引导第二步用：项目刚建好、服务还没重启时，也能告诉用户「还缺哪些权限 / 事件」，
   * 从而只让他补缺的那几项。未提供时接口返回 501，前端退回「按完整清单自查」。
   */
  checkPermissionsByCredentials?(appId: string, appSecret: string): Promise<PermissionCheckResult>
  /**
   * 用一组凭据探一次「机器人信息」（应用名），兼作凭据校验 —— 引导第 4 步
   * 「检测机器人信息」用。未提供时接口返回 501。
   */
  checkBotCredentials?(appId: string, appSecret: string): Promise<PanelBotInfo>
  /** 新建项目配置（只写 `project.json`，需重启生效；不动仓库） */
  createProject?(input: ProjectCreateInput): Promise<ProjectEditView>
  /** 无活跃任务时切换项目绑定的 harness（写盘并热切换生效） */
  switchProjectHarness?(projectId: string, harness: HarnessKind): Promise<ProjectEditView>
  /**
   * 一键重启后端服务：进程内先优雅关停、再重新 `start()`。
   *
   * 只重读磁盘（`data/*.json`、`src/agents/prompts` 下的角色提示词）；**模块代码不会被
   * 重新加载**，所以改了面板 JS/CSS 或任何 `.ts`，仍须手动关掉进程重跑 `npm start`。
   * 未提供时接口返回 501，前端给出提示。
   */
  restartService?(): Promise<void>
  /**
   * 一键更新：检测版本清单 → 下载（可暂停）→ 安装并重启。
   *
   * 与 `restartService` 的区别：更新会真正替换 `src/` 并**另起一个进程**，
   * 所以它能加载新代码。未提供时接口返回 501，前端隐藏按钮。
   */
  update?: PanelUpdateController
  /**
   * 列出可发现的 MCP server（设置页打开时拉一次）。
   *
   * 直接问 harness，不读配置文件：`~/.copilot/mcp-config.json` 只是其中一种来源，
   * 插件与内建 server 不在那个文件里。未提供时接口返回 501，前端退化手填。
   */
  readMcpServers?(): Promise<PanelMcpServer[]>
}

/** 面板展示的一个 MCP server */
export interface PanelMcpServer {
  /** 配置键（`~/.copilot/mcp-config.json` 里的名字） */
  name: string
  /** 配置来源：user / workspace / plugin / builtin / managed */
  source?: string
  /** 传输类型：stdio / http / sse / memory */
  type?: string
  /** harness 侧的启用状态 */
  enabled?: boolean
}

/** 某个 harness 订阅可用的模型（模型下拉的一项） */
export interface PanelHarnessModel {
  id: string
  /** 显示名；缺省显示 id */
  name?: string
}

/** 「检测机器人信息」的结果：应用名兼作凭据校验 */
export interface PanelBotInfo {
  appId: string
  /** 机器人（应用）名称；拿不到时为空串 */
  name: string
}

/** 面板服务需要的通信层最小子集（结构化类型，`LarkPort` 天然满足） */
export interface PanelChannelSource {
  getChannelStates(): ChannelStateSnapshot[]
  onChannelStateChange(listener: (event: ChannelStatusEvent) => void): () => void
  reconnectProject?(projectId: string): Promise<void>
  clearChannelError?(projectId: string): void
}
