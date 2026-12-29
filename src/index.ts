/**
 * 进程入口（docs/framework.md §4.1）。
 *
 * 读两份配置 → 构造四类 IO → 注入端口 → 订阅飞书事件 → 转 `flows/`。
 * 不写业务判断、不认识任务语义。
 */

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'

import { buildRolePrompt } from './agents/role-block.js'
import { createMemoryAgent } from './agents/memory-agent.js'
import type { AgentRuntimePort, Role } from './agents/runtime.js'
import { openBrowser, shouldOpenBrowser } from './cli/browser.js'
import {
  ConfigNotInitializedError,
  loadGlobalConfig,
  loadWorkspaceConfig,
  type LoadedWorkspaceConfig,
} from './config/global.js'
import { ensureDataScaffold, readBootstrapWebOptions, type ScaffoldResult } from './config/scaffold.js'
import { loadModuleConfigs } from './config/modules.js'
import {
  SOFTWARE_SUBSCRIPTION_PROVIDER,
  SUBSCRIPTION_FALLBACK_MODEL,
} from './config/defaults.js'
import { HarnessError, markUserNotified } from './domain/errors.js'
import { HarnessFailure } from './harness/failures.js'
import {
  degradeInvalidProviders,
  loadProjectConfig,
  persistProviderDegradation,
  resolveRoleHarness,
  type ProjectConfig,
} from './config/project.js'
import { readTaskVerbose, writeTaskVerbose } from './config/task-verbose.js'
import { buildInference } from './config/resolve.js'
import { createFlows, type Flows } from './flows/index.js'
import { createCommandPort } from './flows/exec.js'
import {
  createProgressStore,
} from './flows/progress-file.js'
import { createWatermarkStore } from './flows/watermark-file.js'
import { FileMemoryPort } from './flows/memory-port.js'
import { parseWorkflow } from './flows/lifecycle.js'
import {
  WORKFLOW_OVERRIDE_DEFAULT,
  applyWorkflowOverride,
  resolveWorkflow,
} from './flows/workflow-resolve.js'
import { buildBotAddedMessage } from './flows/bootstrap.js'
import { compileSessionSpec } from './flows/spec.js'
import type { TaskSnapshot } from './flows/worker-report.js'
import { createHarnessClientByKind } from './harness/factory.js'
import type { StructuredCompletion } from './harness/json-repair.js'
import { disabledServersFor } from './harness/mcp.js'
import { RuntimeRouter } from './harness/router.js'
import type { RuntimeRunRequest } from './harness/router.js'
import type {
  HarnessClient,
  HarnessKind,
  HarnessModelInfo,
  InferenceSpec,
  McpServerInfo,
  ModelSpec,
  ProviderSpec,
} from './harness/types.js'
import { resetGatesFile } from './flows/gates-file.js'
import { createPendingCreateStore } from './flows/pending-create.js'
import { killTaskPortOwner, taskOwnsPort } from './flows/port-alloc.js'
import { TaskPortPool } from './flows/task-ports.js'
import { extractCharterUpdate } from './flows/charter-sync.js'
import { createDeadWorktreeSweeper } from './flows/worktree-sweep.js'
import type { GitPort, MemoryPort } from './flows/ports.js'
import { LarkCommLayer, checkBotCredentials, inspectCredentialsPermissions } from './lark/index.js'
import {
  createPanelDataSource,
  startPanelServer,
  type PanelChannelSource,
  type PanelServer,
} from './panel/index.js'
import { openDirectoryInSystem } from './panel/open-path.js'
import { MemoryMaintenancePipeline } from './memory/maintenance.js'
import { SqliteMemoryStore } from './memory/store.js'
import { ProjectSessionRegistry } from './session/session-registry.js'
import { TaskTranscriptStore } from './session/transcript.js'
import { createUpdateService } from './update/index.js'
import { createGitPort, createGitRunner, diffNumstat, listChangedFiles } from './git/index.js'
import { getProcessLog, serializeError, type LogEntry, type LogSink } from './log/index.js'

const DATA_DIR = 'data'
const AGENTS_DIR = join('src', 'agents', 'prompts', '.github', 'agents')

/** 启动横幅的框线 */
const BANNER_RULE = '='.repeat(64)

/** 终端里的一行，可给某几段上绿色。 */
function printColoredLine(parts: readonly { text: string; green?: boolean }[]): void {
  if (process.platform === 'win32') {
    const script =
      parts
        .map((part) => `Write-Host -NoNewline '${part.text.replace(/'/g, "''")}'${part.green ? ' -ForegroundColor Green' : ''}`)
        .join('; ') + '; Write-Host'
    const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
      stdio: 'inherit',
    })
    if (!result.error && result.status === 0) return
  }
  const colored = process.stdout.isTTY === true && !process.env.NO_COLOR
  process.stdout.write(
    parts.map((part) => (part.green && colored ? `\u001b[32m${part.text}\u001b[0m` : part.text)).join('') + '\n',
  )
}

/**
 * 全局 Copilot home。
 *
 * 不做 `COPILOT_HOME` 隔离（harness-capabilities.md §4）：MCP / skills 从真实 home 读，
 * 能力面靠 `availableTools` 白名单控制。指到空目录会让包工头失去全部已配能力。
 */
const COPILOT_HOME = join(homedir(), '.copilot')

function splitSessionKey(sessionKey: string): { projectId: string; taskId?: string } {
  const [, rest = ''] = sessionKey.split(':')
  const [projectId = '', taskId] = rest.split('/')
  return { projectId, ...(taskId ? { taskId } : {}) }
}

async function readPrompt(agent: string): Promise<string | undefined> {
  const path = join(resolve(AGENTS_DIR), `${agent}.md`)
  if (!existsSync(path)) return undefined
  return readFile(path, 'utf8')
}

interface HarnessClientPair {
  manager: HarnessClient
  worker: HarnessClient
}

interface ProjectRuntime {
  project: ProjectConfig
  memoryStore: SqliteMemoryStore
  memory: FileMemoryPort
  clients: Partial<Record<HarnessKind, HarnessClientPair>>
  manager: HarnessClient
  worker: HarnessClient
  runtime: RuntimeRouter
}

/**
 * 启动结果两态：
 * - `ready`：配置齐备，飞书通道与编排层都起来了；
 * - `bootstrap`：配置未就绪（首次启动），只起面板等用户在面板里完成配置。
 */
export type StartResult =
  | {
      mode: 'ready'
      flows: Flows
      lark: LarkCommLayer
      panel?: PanelServer
      shutdown: () => Promise<void>
    }
  | {
      mode: 'bootstrap'
      panel: PanelServer
      url: string
      shutdown: () => Promise<void>
    }

/** bootstrap 模式下没有通信层：空快照 + 永不触发的订阅 */
const EMPTY_CHANNEL_SOURCE: PanelChannelSource = {
  getChannelStates: () => [],
  onChannelStateChange: () => () => {},
}

/**
 * 面板要的 harness 订阅模型（**bootstrap 与正常模式共用**）：现问一次，成功结果缓存 60 秒。
 *
 * 从前只在「正常模式」的装配里接了它 —— 首启（bootstrap）下面板的模型下拉、
 * 引导里的「重试读订阅模型」全都拿不到数据，用户看到的就是「没有模型 / 读不到」。
 */
const subscriptionModelCache = new Map<string, { at: number; models: Array<{ id: string; name?: string }> }>()

async function readHarnessSubscriptionModels(
  harness: HarnessKind,
): Promise<Array<{ id: string; name?: string }>> {
  const cached = subscriptionModelCache.get(harness)
  if (cached && Date.now() - cached.at < 60_000) return cached.models
  const client = createHarnessClientByKind(harness, { baseDirectory: COPILOT_HOME, mode: 'empty' })
  try {
    const models = client.listSubscriptionModels ? await client.listSubscriptionModels() : []
    subscriptionModelCache.set(harness, { at: Date.now(), models })
    return models
  } finally {
    await client.stop().catch(() => [])
  }
}

/**
 * 面板要的 MCP 清单（**bootstrap 模式**用）：这时还没有运行中的项目，临时起一个空配置的客户端问一次。
 * 正常模式仍走 `refreshMcpCatalog(primary.worker)` —— 那份顺带刷新「包工头 MCP 全禁用」用的缓存。
 */
async function listMcpServersWithTempClient(): Promise<
  Array<{ name: string; source?: string; type?: string; enabled?: boolean }>
> {
  const client = createHarnessClientByKind('copilot', { baseDirectory: COPILOT_HOME, mode: 'empty' })
  try {
    return await client.listMcpServers()
  } finally {
    await client.stop().catch(() => [])
  }
}

/**
 * 首次启动：只起面板，等用户在**新手引导**里按顺序配完再重启。
 *
 * 顺序不能倒：`createProjectConfig` 要求 `config.json` 的 `models[]` 已登记、
 * 且项目必须带 `appId` / `appSecret`，所以引导固定为「环境 → 认识工具 → 服务商 → 模型 →
 * 仓库 → 各角色选型 → 飞书（在这里创建项目）→ 拉群 → 重启」。分步向导见
 * `docs/onboarding.md`，页面路由 `/onboard`。
 */
async function startBootstrapMode(
  scaffold: ScaffoldResult,
  reason: ConfigNotInitializedError,
): Promise<StartResult> {
  const web = await readBootstrapWebOptions(scaffold.dataDir)
  // 首启也要能更新：版本清单只读 data/config.json，与有没有项目无关
  const update = await createUpdateService({
    dataDir: scaffold.dataDir,
    panelPort: web.port,
    exitProcess: exitForUpdate,
  })
  const panel = await startPanelServer({
    source: createPanelDataSource(EMPTY_CHANNEL_SOURCE, [], {
      dataDir: scaffold.dataDir,
      restartService,
      update,
      // 首启也要能查：订阅模型 / MCP 清单 / 机器人信息 / 权限预检
      //（引导里的「检测机器人信息」「重新检测」和设置页的模型下拉全依赖这几个）
      readHarnessModels: readHarnessSubscriptionModels,
      readMcpServers: listMcpServersWithTempClient,
      checkPermissionsByCredentials: (appId, appSecret) =>
        inspectCredentialsPermissions({ appId, appSecret }),
      checkBotCredentials: (appId, appSecret) => checkBotCredentials({ appId, appSecret }),
    }),
    port: web.port,
    dataDir: scaffold.dataDir,
  })

  // 失败原因只落进程日志，不在终端显示（用户看不懂，也不需要看懂）
  writeProcessLog({
    level: 'info',
    source: 'process',
    message: `配置尚未就绪（${reason.message}），进入首次启动模式`,
  })
  const openUrl = `${panel.url}/onboard`
  const programDir = process.cwd()
  console.log('')
  console.log(BANNER_RULE)
  console.log('[superagent] 配置尚未就绪，已进入首次启动模式（只起面板，不连飞书）')
  console.log(`[superagent] 本程序目录：${programDir}`)
  printColoredLine([{ text: '[superagent] 面板：' }, { text: panel.url, green: true }])
  printColoredLine([
    { text: '[superagent] ' },
    { text: '目前支持的工具：codex、copilot(vs code)、zcode', green: true },
  ])
  console.log('[superagent] 浏览器会自动打开面板；还没有项目时会自动弹出新手引导，跟着走一遍即可。')
  console.log(BANNER_RULE)
  console.log('')

  if (!suppressBrowserOpen && shouldOpenBrowser(web.openBrowser, true) && !(await openBrowser(openUrl))) {
    console.warn(`[superagent] 无法自动打开浏览器，请手动访问 ${openUrl}`)
  }

  return {
    mode: 'bootstrap',
    panel,
    url: panel.url,
    shutdown: async () => {
      await panel.close()
    },
  }
}

export async function start(dataDirInput: string = DATA_DIR): Promise<StartResult> {
  // 先保证 data/ 与 data/projects/ 存在、config.json 有骨架：缺失不再是致命错误
  const scaffold = await ensureDataScaffold(dataDirInput)
  // 诊断日志早于一切业务构造：首次启动模式（配置未就绪）也要能留证据
  processLog = getProcessLog(scaffold.dataDir)
  const log = processLog
  // 面板重启时凭这个路径重新 `start()`；绝对路径，不靠调用方传对
  activeDataDir = scaffold.dataDir

  let config: LoadedWorkspaceConfig
  try {
    config = await loadWorkspaceConfig(dataDirInput)
  } catch (error) {
    if (error instanceof ConfigNotInitializedError) {
      return startBootstrapMode(scaffold, error)
    }
    throw error
  }

  // 必须绝对：`SessionSpec.workingDirectory` 不接受相对路径（SDK 构造会话前就拒绝），
  // 且 `.worktrees` 与 repoPath 的相对拼接会落到错误位置。
  const dataDir = resolve(dataDirInput)
  const modules = await loadModuleConfigs(dataDir)
  const transcript = new TaskTranscriptStore(dataDir)
  const registry = new ProjectSessionRegistry(dataDir)
  const command = createCommandPort({ maxTailBytes: modules.orchestration.exec.tailBytes })
  const gitRunner = createGitRunner()

  /**
   * 角色提示词正文（已剥 frontmatter / 名字行），按角色名索引。
   *
   * 生产装配把它作为**会话 system**（`append` 模式）注入，见 `compileSpec` 与
   * `docs/framework.md` §4.4。一个角色 = 一个会话，system 全程恒定 → 吃满 KV cache。
   *
   * `charter` 单列：章程维护会话复用 `planner` 运行时角色（`role: 'planner'`），
   * 只能靠 sessionKey 前缀区分，见下方 `systemPromptFor`。
   */
  const rolePrompts = new Map<string, string>()
  for (const agent of ['router', 'planner', 'charter', 'worker', 'memory']) {
    const markdown = await readPrompt(agent)
    const body = markdown === undefined ? undefined : buildRolePrompt(markdown, { name: agent })
    if (body) rolePrompts.set(agent, body)
  }

  /**
   * 会话 → 角色提示词正文。
   *
   * 章程维护会话用 `role: 'planner'` 跑（`planner.ts` 的 `callCharterUpdater`），
   * 靠 `charter:` 前缀取回 `charter.md`；不判断就会把审计员的 planner 提示词
   * 戴到章程维护头上。
   */
  const systemPromptFor = (req: RuntimeRunRequest): string | undefined =>
    req.sessionKey.startsWith('charter:')
      ? rolePrompts.get('charter')
      : rolePrompts.get(req.role)

  /**
   * MCP server 清单缓存。
   *
   * 为什么要缓存：包工头的 MCP 是**全禁**，而「全禁」得先把名字列全（名单不全只能禁掉
   * 已知的那些）。启动时问一次 harness；面板打开设置页时问同一个函数，顺手刷新缓存 ——
   * 用户新装了 server 不必重启进程。
   *
   * 注意 `mcp.servers = {}` 拦不住发现来的 server，只有 `disabledServers` 有效
   * （`docs/test/harness-byok.md`）。
   */
  const mcpCatalog: {
    names: string[]
    servers: McpServerInfo[]
    at: number
    error?: string
    /** 清单曾经拿不到：包工头的「全禁」已退化为「只禁全局名单」 */
    degraded: boolean
  } = { names: [], servers: [], at: 0, degraded: false }

  const MCP_CATALOG_RETRIES = 3

  const refreshMcpCatalog = async (
    client: HarnessClient,
  ): Promise<McpServerInfo[]> => {
    let lastError: unknown
    for (let attempt = 0; attempt < MCP_CATALOG_RETRIES; attempt += 1) {
      try {
        const servers = await client.listMcpServers()
        mcpCatalog.servers = servers
        mcpCatalog.names = servers.map((server) => server.name)
        mcpCatalog.at = Date.now()
        mcpCatalog.degraded = false
        delete mcpCatalog.error
        return servers
      } catch (error) {
        lastError = error
      }
    }
    mcpCatalog.error = lastError instanceof Error ? lastError.message : String(lastError)
    mcpCatalog.degraded = true
    console.warn(
      `[mcp] 清单获取失败（已重试 ${MCP_CATALOG_RETRIES} 次），包工头的 MCP 无法全禁：${mcpCatalog.error}`,
    )
    // 不 throw：调用方（启动预热 / 面板）不该因为清单拿不到就崩。
    // 边界由 compileSpec 里的 assertManagerMcpGuarded 兜住。
    return []
  }

  const runtimes = new Map<string, ProjectRuntime>()

  /**
   * 解析「本项目某角色是否有一个可用的 OpenAI 兼容端点」。
   *
   * 结构化恢复（`structuredRecovery`，方案 3）与进度合并都打这个端点；纯「软件订阅」
   * 项目（`providers` 为空）或 provider 非 openai 类型时没有可用端点，调用方应据此降级。
   */
  const resolveEndpoint = (
    projectId: string,
    role: Role,
  ): { ok: true; provider: ProviderSpec; model: ModelSpec } | { ok: false; reason: string } => {
    const projectCfg =
      runtimes.get(projectId)?.project ?? config.projects.find((p) => p.id === projectId)
    if (!projectCfg) return { ok: false, reason: `unknown project "${projectId}"` }
    let spec: InferenceSpec
    try {
      spec = buildInference(config.global, projectCfg, [role])
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
    const provider = spec.providers[0]
    const model = spec.models[0]
    if (!provider || !model) return { ok: false, reason: `项目 ${projectId} 的 ${role} 角色没配 BYOK 端点` }
    if (provider.type !== undefined && provider.type !== 'openai') {
      return {
        ok: false,
        reason: `provider "${provider.name}" 不是 openai 兼容类型（type=${provider.type}）`,
      }
    }
    return { ok: true, provider, model }
  }

  /** 真正发一次裸 HTTP 补全（普通补全与方案 3 的强制工具调用都走这里）。 */
  const runChatCompletion = async (
    endpoint: { provider: ProviderSpec; model: ModelSpec },
    input: {
      messages: readonly { role: 'system' | 'user' | 'assistant'; content: string }[]
      timeoutMs: number
      forcedTool?: { name: string; description: string; parameters: Record<string, unknown> }
    },
  ): Promise<string> => {
    const { provider, model } = endpoint
    const body: Record<string, unknown> = { model: model.wireModel ?? model.id, messages: input.messages }
    if (input.forcedTool) {
      body.tools = [
        {
          type: 'function',
          function: {
            name: input.forcedTool.name,
            description: input.forcedTool.description,
            parameters: input.forcedTool.parameters,
          },
        },
      ]
      body.tool_choice = { type: 'function', function: { name: input.forcedTool.name } }
    }
    const response = await fetch(`${provider.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(provider.apiKey ? { Authorization: `Bearer ${provider.apiKey}` } : {}),
        ...provider.headers,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(input.timeoutMs),
    })
    if (!response.ok) throw new Error(`chat/completions 返回 ${response.status}`)
    const payload = (await response.json()) as {
      choices?: readonly {
        message?: {
          content?: string
          tool_calls?: readonly { function?: { name?: string; arguments?: string } }[]
        }
      }[]
    }
    if (input.forcedTool) {
      const calls = payload.choices?.[0]?.message?.tool_calls ?? []
      const call = calls.find((item) => item.function?.name === input.forcedTool!.name) ?? calls[0]
      const args = call?.function?.arguments
      if (typeof args !== 'string' || args.trim() === '') {
        throw new Error(`强制工具调用未返回 ${input.forcedTool.name} 的参数`)
      }
      return args
    }
    return payload.choices?.[0]?.message?.content ?? ''
  }

  /**
   * 裸 HTTP 补全（OpenAI 兼容 `/chat/completions`），固定打 `router` 角色的端点。
   *
   * 用于两处轻量格式化/核验：
   * 1. `progress.json` 已完成条目超限时合并同类项；
   * 2. `compact_bucket` 按条全并发下钻核验（`verifyEntryWithContext`），跳过 agent 会话外壳。
   */
  const chatCompletion: StructuredCompletion = async ({ projectId, messages, timeoutMs }) => {
    const endpoint = resolveEndpoint(projectId, 'router')
    if (!endpoint.ok) throw new Error(endpoint.reason)
    return runChatCompletion(endpoint, { messages, timeoutMs })
  }

  /**
   * 方案 3 的结构化恢复口：**按角色**取端点 —— 角色有自有 BYOK 端点就用它（planner 的判定
   * 跑在 planner 自己的模型上），没有才回退到 `router`；都拿不到时返回 `undefined`，
   * `RuntimeRouter` 据此**不降级**、直接抛原始解析错误。
   */
  const structuredCompletionFor = (
    projectId: string,
    role: Role,
  ): StructuredCompletion | undefined => {
    const own = resolveEndpoint(projectId, role)
    const endpoint = own.ok ? own : resolveEndpoint(projectId, 'router')
    if (!endpoint.ok) return undefined
    return (input) => runChatCompletion(endpoint, input)
  }

  for (const project of config.projects) {
    const memoryStore = new SqliteMemoryStore({
      dataDir,
      transcriptReader: transcript,
      busyTimeoutMs: modules.memory.sqliteBusyTimeoutMs,
    })
    const harnessOptions = {
      baseDirectory: COPILOT_HOME,
      ...(modules.harness.sessionIdleTimeoutSeconds !== undefined
        ? { sessionIdleTimeoutSeconds: modules.harness.sessionIdleTimeoutSeconds }
        : {}),
    }
    const clients: Partial<Record<HarnessKind, HarnessClientPair>> = {}
    const getClientPair = (kind: HarnessKind): HarnessClientPair => {
      const existing = clients[kind]
      if (existing) return existing
      const pair: HarnessClientPair = {
        manager: createHarnessClientByKind(kind, { ...harnessOptions, mode: 'empty' }),
        worker: createHarnessClientByKind(kind, { ...harnessOptions, mode: 'coding-agent' }),
      }
      clients[kind] = pair
      return pair
    }
    const defaultKind = project.harness ?? 'copilot'
    const defaultPair = getClientPair(defaultKind)

    const rtRef: { project: ProjectConfig } = { project }

    const runtime = new RuntimeRouter({
      managers: defaultPair.manager,
      workers: defaultPair.worker,
      harnessFor: (role) => resolveRoleHarness(rtRef.project, role),
      clientFor: (role, harness) => {
        const pair = getClientPair(harness)
        return role === 'worker' ? pair.worker : pair.manager
      },
      registry,
      inferenceFor: (role) => buildInference(config.global, rtRef.project, [role as Role]),
      structuredRecovery: (role) => structuredCompletionFor(project.id, role),
      compileSpec: (req, sessionId) => {
        const { taskId } = splitSessionKey(req.sessionKey)
        const worktreeRoot = taskId
          ? join(dataDir, '..', '.worktrees', rtRef.project.id, taskId)
          : undefined
        const taskRoot = taskId ? join(dataDir, 'projects', rtRef.project.id, taskId) : undefined
        // MCP 清单获取失败时降级放行（只叠加全局禁用名单），不阻断会话启动；
        // ZCode 侧包工头仍由 toolAllowlist: [] 硬封零工具。
        if (mcpCatalog.degraded) {
          console.warn(
            `[mcp] 清单处于降级状态（${mcpCatalog.error ?? '未知原因'}），role=${req.role} 将以默认/全局禁用名单继续启动`,
          )
        }

        // 包工头与记忆归纳全禁 MCP；工人按**本项目** project.json 的 workerMcpServers
        // （未设 = 只叠全局禁用）
        const disabledMcpServers = disabledServersFor({
          role: req.role,
          all: mcpCatalog.names,
          ...(rtRef.project.workerMcpServers ? { workerEnabled: rtRef.project.workerMcpServers } : {}),
          ...(modules.harness.disabledMcpServers
            ? { globallyDisabled: modules.harness.disabledMcpServers }
            : {}),
        })

        // 角色正文进会话 system（append）：会话与角色一一绑定，全程恒定。
        const systemPrompt = systemPromptFor(req)

        return compileSessionSpec({
          role: req.role,
          cwd: {
            projectRoot: join(dataDir, 'projects'),
            ...(taskRoot ? { taskRoot } : {}),
            ...(worktreeRoot ? { worktreeRoot } : {}),
          },
          ...(req.tools ? { tools: req.tools } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(disabledMcpServers.length > 0 ? { disabledMcpServers } : {}),
          ...(systemPrompt ? { systemPrompt } : {}),
        })
      },
      onSessionLost: (req, previous) => {
        console.warn(`[router] session lost key=${req.sessionKey} previous=${previous}，将重建`)
      },
    })

    const agent = createMemoryAgent({
      runtime,
      projectId: project.id,
      chatCompletion,
      ...(await readPrompt('memory').then((markdown) =>
        markdown ? { promptMarkdown: markdown } : {},
      )),
    })
    const pipeline = new MemoryMaintenancePipeline({
      store: memoryStore,
      transcriptReader: transcript,
      agent,
      projectMemorySoftLimit: modules.memory.projectMemorySoftLimit,
      userPreferencesSoftLimit: modules.memory.userPreferencesSoftLimit,
      auditorIdentitySoftLimit: modules.memory.auditorIdentitySoftLimit,
      maxAddsPerCall: modules.memory.maxAddsPerCall,
      maxTurnsPerBatch: modules.memory.maxTurnsPerBatch,
      maxTurnChars: modules.memory.maxTurnChars,
      maxLlmCallsPerUpdate: modules.memory.maxLlmCallsPerUpdate,
    })
    const memory = new FileMemoryPort({
      store: memoryStore,
      pipeline,
      transcript,
      onQueueError: (job, err) => {
        console.error(`[memory-queue] job=${job.kind} failed`, err)
      },
    })

    const rt: ProjectRuntime = {
      get project() {
        return rtRef.project
      },
      set project(next: ProjectConfig) {
        rtRef.project = next
      },
      memoryStore,
      memory,
      clients,
      manager: defaultPair.manager,
      worker: defaultPair.worker,
      runtime,
    }
    runtimes.set(project.id, rt)
  }

  const primary = runtimes.get(config.defaultProject.id) ?? [...runtimes.values()][0]
  if (!primary) throw new Error('no project configured')

  const gitPort = createGitPort({
    runner: gitRunner,
    dataRoot: dataDir,
    repoPathFor: (projectId) => runtimes.get(projectId)?.project.repoPath ?? primary.project.repoPath,
  })

  /*
   * 死 worktree 清扫：结单 / 启动 / 面板刷新时顺手收掉「当时被占用没删掉」的残留目录，
   * 以及目录早没了、只剩 `task/<taskId>` 挂在仓库里的孤儿分支。
   * 判据见 `flows/worktree-sweep.ts`，单飞，漏一轮无所谓（下次补）。
   */
  const worktreeSweeper = createDeadWorktreeSweeper({
    worktreeRoot: join(dataDir, '..', '.worktrees'),
    projectIds: () => [...runtimes.keys()],
    listActiveTaskIds: (projectId) =>
      Promise.resolve(
        (
          runtimes.get(projectId)?.memoryStore.listActiveEntries('L1', projectId, 'active-tasks') ??
          []
        ).map((entry) => entry.entryKey),
      ),
    removeWorktree: (projectId, taskId) => gitPort.removeWorktree(projectId, taskId),
    listTaskBranches: (projectId) => gitPort.listTaskBranches(projectId),
    deleteTaskBranch: (projectId, taskId) => gitPort.deleteTaskBranch(projectId, taskId),
  })

  // 启动即问一次 MCP 清单：包工头的 MCP 全禁依赖它。失败只告警（不阻塞启动）。
  await refreshMcpCatalog(primary.worker).catch(() => undefined)

  /**
   * 按 `projectId` 分发到各自项目的端口。
   *
   * 编排层是按消息携带的项目坐标工作的（`flows/inbound.ts` 全程透传 `msg.projectId`），
   * 而 `createFlows` 只接收一组端口。这两个分发器把「多项目」收敛回单组端口，
   * 避免把第一个项目的记忆库/git 用到第二个项目上。
   */
  const resolveProject = (projectId: string): ProjectRuntime => {
    const rt = runtimes.get(projectId)
    if (!rt) throw new Error(`unknown project "${projectId}"`)
    return rt
  }

  /*
   * `abort` / `release` 只有 sessionKey、没有 projectId（sessionKey 形如
   * `worker:<projectId>/<taskId>`），按「谁有就谁做」遍历：各自 router 里没有
   * 这个 slot 时是空操作，遍历幂等。
   *
   * `release` 不能漏：`flows` 结单前靠它断开工人会话。缺了它，SDK 拉起的 MCP
   * 子进程会继续以 worktree 为 cwd，Windows 上 `git worktree remove --force`
   * 必然 Permission denied。
   */
  const eachRuntime = async (act: (rt: ProjectRuntime) => Promise<void>): Promise<void> => {
    for (const rt of runtimes.values()) await act(rt)
  }

  const multiRuntime: AgentRuntimePort = {
    run: (req) => resolveProject(req.projectId).runtime.run(req),
    abort: (sessionKey) => eachRuntime((rt) => rt.runtime.abort(sessionKey)),
    release: (sessionKey) => eachRuntime((rt) => rt.runtime.release(sessionKey)),
    listRewindPoints: (projectId, sessionKey) =>
      resolveProject(projectId).runtime.listRewindPoints(projectId, sessionKey),
    rewind: (projectId, sessionKey, eventId, mode) =>
      resolveProject(projectId).runtime.rewind(projectId, sessionKey, eventId, mode),
    restart: (projectId, sessionKey) =>
      resolveProject(projectId).runtime.restart(projectId, sessionKey),
    progress: (sessionKey) => {
      for (const rt of runtimes.values()) {
        const value = rt.runtime.progress(sessionKey)
        if (value) return value
      }
      return undefined
    },
    wasStopped: (sessionKey) => {
      for (const rt of runtimes.values()) {
        if (rt.runtime.wasStopped(sessionKey)) return true
      }
      return false
    },
  }

  const multiMemory: MemoryPort = {
    renderFor: (role, q) => resolveProject(q.projectId).memory.renderFor(role, q),
    readCharter: (projectId, taskId) => resolveProject(projectId).memory.readCharter(projectId, taskId),
    listActive: (scope, projectId, bucket) =>
      resolveProject(projectId ?? primary.project.id).memory.listActive(scope, projectId, bucket),
    commitBatch: (batch) =>
      resolveProject(batch.project_id ?? primary.project.id).memory.commitBatch(batch),
    candidatesFor: (projectId, taskId, afterSeq) =>
      resolveProject(projectId).memory.candidatesFor(projectId, taskId, afterSeq),
    openTask: (p) => resolveProject(p.projectId).memory.openTask(p),
    closeTask: async (p) => {
      await resolveProject(p.projectId).memory.closeTask(p)
      // 删除任务后立刻试一次，收掉本次删不掉的残留 worktree（结单保留任务，不触发清扫）
      worktreeSweeper.schedule()
    },
    maintainAfterHandoff: (projectId, taskId, opts) =>
      resolveProject(projectId).memory.maintainAfterHandoff(projectId, taskId, opts),
    maintainOnClose: (projectId, taskId) =>
      resolveProject(projectId).memory.maintainOnClose(projectId, taskId),
    maintainOnReject: (projectId, taskId, watermark) =>
      resolveProject(projectId).memory.maintainOnReject(projectId, taskId, watermark),
    maintainOnStartup: async (projectId) => {
      await resolveProject(projectId).memory.maintainOnStartup(projectId)
      // 进程启动兜底：历史残留（上次结单删不掉 / 崩溃遗留）在这里收
      worktreeSweeper.schedule()
    },
    compactBucket: (p) =>
      resolveProject(p.projectId ?? primary.project.id).memory.compactBucket(p),
  }


  /**
   * 任务级进度（`progress.json`，落在任务目录里、worktree 之外）。
   *
   * 放在 worktree 外有两个理由：①不让它被 `git add -A` 带进任务分支；
   * ②它要跨轮活到结单，而 worktree 在合并后就会被清掉。
   */
  const progress = createProgressStore((projectId, taskId) =>
    join(dataDir, 'projects', projectId, taskId),
  )

  const loadSnapshot = async (projectId: string, taskId: string): Promise<TaskSnapshot> => {
    const rt = runtimes.get(projectId)
    if (!rt) throw new Error(`unknown project "${projectId}"`)
    const entries = await rt.memory.listActive('L1', projectId, 'active-tasks')
    const entry = entries.find((item) => item.entryKey === taskId)
    const charter = await rt.memory.readCharter(projectId, taskId)
    if (!charter) throw new Error(`task "${taskId}" has no charter`)
    // workflow 不可用时降级为通用默认（原因交给编排层通知用户）：
    // 若在这里不处理，`handoffTargets([])` 为空会让 planner 的每个非 null 交接都被拒。
    const parsedWorkflow = parseWorkflow(await rt.memory.listActive('L1', projectId, 'workflow'))
    const resolved = resolveWorkflow({
      roles: parsedWorkflow,
    })
    // 任务级覆盖（`/default`）：本任务用通用默认单角色流程，且不再向模型
    // 注入项目 workflow（否则它会按 writer/checker 交接，被校验判非法）。
    const overridden = charter.workflow_override === WORKFLOW_OVERRIDE_DEFAULT
    const workflow = applyWorkflowOverride(resolved.workflow, charter.workflow_override)
    const memoryText = await rt.memory.renderFor('planner', {
      projectId,
      taskId,
      ...(overridden ? { omitBuckets: ['workflow' as const] } : {}),
    })
    const workerMemoryText = await rt.memory.renderFor('worker', {
      projectId,
    })
    return {
      charter,
      taskTitle: entry?.title ?? '',
      taskBody: entry?.body ?? '',
      workflow,
      ...(!overridden && resolved.reasons.length > 0
        ? { workflowFallback: resolved.reasons }
        : {}),
      memoryText,
      workerMemoryText,
    }
  }

  // 通信层先构造（构造不连网），编排层要拿它开话题 / 发消息
  const lark = new LarkCommLayer({
    projects: config.projects,
    defaultProjectId: config.global.defaultProjectId,
    dataDir,
    /*
     * 启动预检失败没人看得见 —— 原先这个回调根本没接线，用户只能自己去 `/perms`
     * 或面板发现。面板读的是 `statusHub`（已含权限结果），这里补一条进程日志。
     */
    onPermissionAlert: (result) => {
      log.write({
        level: 'warn',
        source: 'lark',
        message: '飞书应用权限预检未通过',
        detail: {
          projectId: result.projectId,
          appId: result.appId,
          ...(result.error ? { error: result.error } : {}),
          missingRequired: result.missingRequired.map((spec) => spec.scope),
          ...(result.missingEvents?.length
            ? { missingEvents: result.missingEvents.map((spec) => spec.event) }
            : {}),
          ...(result.missingCallbacks?.length
            ? { missingCallbacks: result.missingCallbacks.map((spec) => spec.event) }
            : {}),
          ...(result.subscriptionsError ? { subscriptionsError: result.subscriptionsError } : {}),
        },
      })
    },
    reconnect: {
      baseDelayMs: modules.lark.reconnect.baseDelayMs,
      maxDelayMs: modules.lark.reconnect.maxDelayMs,
      staleTimeoutMs: modules.lark.reconnect.staleTimeoutMs,
      keepaliveIntervalMs: modules.lark.reconnect.keepaliveIntervalMs,
    },
    dedupOptions: {
      maxEntries: modules.lark.dedup.maxEntries,
      sweepIntervalMs: modules.lark.dedup.sweepIntervalMs,
      compactThreshold: modules.lark.dedup.compactThreshold,
    },
    attachmentConcurrency: modules.lark.attachments.downloadConcurrency,
    attachmentTimeoutMs: modules.lark.attachments.downloadTimeoutMs,
    onDiagnostic: (event) => {
      // 这两类静默就等于「用户发了消息但机器人没反应」，必须落盘
      if (event.kind === 'inbound-error') {
        log.write({
          level: 'error',
          source: 'lark',
          message: `inbound ${event.inboundKind} 处理失败`,
          detail: {
            projectId: event.projectId,
            ...(event.messageId ? { messageId: event.messageId } : {}),
            ...(event.chatId ? { chatId: event.chatId } : {}),
            ...serializeError(event.error),
          },
        })
        return
      }
      log.write({
        level: 'warn',
        source: 'lark',
        message: '出站队列坏行被隔离',
        detail: { projectId: event.projectId, count: event.count, filePath: event.filePath },
      })
    },
  })

  /**
   * 一键更新：检测 / 下载 / 安装重启；首次发现新版本时推一条飞书。
   *
   * 推送只发「默认项目的群」：一台机器可能挂了多个项目，每个群都喊一遍是噪音。
   * 同一版本只推一次（`data/update/state.json`）。
   */
  const updateChatProject =
    config.projects.find(
      (project) => project.id === config.global.defaultProjectId && project.larkChatId,
    ) ?? config.projects.find((project) => project.larkChatId)
  const updateChatId = updateChatProject?.larkChatId
  const update = await createUpdateService({
    dataDir,
    panelPort: config.global.web.port,
    exitProcess: exitForUpdate,
    ...(updateChatProject && updateChatId
      ? {
          notify: async (view) => {
            await lark.send({
              projectId: updateChatProject.id,
              chatId: updateChatId,
              format: 'markdown',
              content: [
                `**SuperAgent v${view.latest ?? '?'} 已发布**（本机 v${view.current}）`,
                view.notes ?? '',
                `打开面板，点右上角「更新并重启」：http://127.0.0.1:${config.global.web.port}`,
              ]
                .filter((line) => line.trim())
                .join('\n'),
            })
          },
        }
      : {}),
  })

  const worktreePathFor = (projectId: string, taskId: string) =>
    join(dataDir, '..', '.worktrees', projectId, taskId)
  const taskPorts = new TaskPortPool(multiMemory, [...runtimes.keys()])
  await taskPorts.repairDuplicates((port, projectId, taskId) =>
    taskOwnsPort(port, worktreePathFor(projectId, taskId)),
  )

  const flows = createFlows({
    taskPorts,
    runtime: multiRuntime,
    memory: multiMemory,
    transcript,
    git: gitPort,
    command,
    lark: {
      sendToTask: (input) => lark.sendToTask(input),
      askUser: (input) => lark.askUser(input),
      sendMergeCard: (input) => lark.sendMergeCard(input),
      sendFailureCard: (input) => lark.sendFailureCard(input),
      sendServiceCard: (input) => lark.sendServiceCard(input),
      openThinkingStream: (input) => lark.openThinkingStream(input),
    },
    loadSnapshot,
    progress,
    chatCompletion,
    worktreePathFor,
    removeTaskDir: async (projectId, taskId) => {
      // 先关 raw_turn.db：句柄还在时 Windows 上 `rm` 报 EBUSY（SQLite 不共享 DELETE）。
      transcript.closeTask(projectId, taskId)
      await rm(join(dataDir, 'projects', projectId, taskId), {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 50,
      })
    },
    /*
     * 合并水位：合并成功写 `watermark.json`，删除时据此只裁掉水位之后的轮次。
     * 与 `progress.json` 同级（任务目录内、worktree 外），只在同进程读写一次。
     */
    watermark: createWatermarkStore(dataDir),
    /*
     * 有水位删除时：累积态的 `progress.json` 整体清空（`changes.json` 在 worktree
     * 里，随 `removeWorktree` 一起没了）。
     *
     * `progress.json` 只有 done/todos 字符串数组，没有轮次粒度，硬按水位切会切碎；
     * 水位以下的原话在 `raw_turn.db` 里还在，记忆的证据引用不受影响。
     */
    clearTaskChanges: async (projectId, taskId) => {
      await progress.remove(projectId, taskId).catch(() => undefined)
    },
    /*
     * 批准合并结单：只删下载来的附件目录。
     *
     * 绝不能删整个任务目录：记忆条目的 source_ref 指向 `<taskId>/raw_turn.db`，
     * 目录一删引用全变死引用，`pruneDeadRefs` 会把 `calibration.project-position`
     * 等项目记忆一块 invalidate + 物理删除，项目随即被判回未初始化（2026-12-05 事故）。
     */
    removeTaskAttachments: async (projectId, taskId) => {
      await rm(join(dataDir, 'projects', projectId, taskId, 'attachments'), {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 50,
      })
    },
    // 结单时摘掉 active-tasks.md 里的绑定：那份 md 是 planner 判定
    // 「新任务 vs 并入旧任务」的依据，不清等于把已结任务永久当活跃任务。
    removeTaskBinding: (projectId, taskId) => lark.removeTaskBinding(projectId, taskId),
    // 建单/并入旧任务时将 `_staging/attachments/<message-id>/` 原子迁入任务目录并入账（ORC-IN-04）
    promoteAttachments: (projectId, taskId, messageId) =>
      lark.promoteAttachmentsToTask(projectId, taskId, messageId),
    // 工具面按**本任务所属项目**取，多项目同跑时不能用全局默认项目那一套
    toolsFor: (projectId, role) =>
      runtimes.get(projectId)?.project.models[role]?.tools ??
      primary.project.models[role]?.tools,
    // 角色提示词已改为**会话 system**注入（见 `compileSpec`），当轮 user 末尾的
    // 角色块全部停用 —— 两处都注入等于同一份正文出现两次，且 user 侧那份每轮
    // 重发、把 system 的缓存收益抵掉。恒返回 `undefined` 让 9 处调用点自然跳过。
    roleBlockFor: () => undefined,
    channel: {
      permissions: (projectId) => lark.checkPermissions(projectId),
      ensurePermissions: (projectId) => lark.ensurePermissions(projectId),
      status: (projectId) => lark.getStatus(projectId),
      // `/undo`（含 /回退、/撤回）撤回本轮已发的飞书消息
      recallTaskMessages: (input) => lark.recallTaskMessages(input),
    },
    // `/undo` 撤回服务启动卡时停掉任务端口上的进程（与结单回收同一实现）
    killServicePort: killTaskPortOwner,
    // 被权限闸门挡下的建单意图（权限卡「重试」要接着原来的请求开工）
    pendingCreate: createPendingCreateStore((projectId) =>
      join(dataDir, 'projects', projectId, 'pending-create.json'),
    ),
    // 门禁由工人在 worktree 里写 gates.json，代码机械校验后直接执行
    // 任务级 /verbose 覆盖 > 项目配置 orchestration.detail > full
    detailFor: async (projectId, taskId) => {
      const override = await readTaskVerbose(dataDir, projectId, taskId)
      if (override) return override.full ? 'full' : 'compact'
      return resolveProject(projectId).project.orchestration?.detail ?? 'full'
    },
    setTaskVerbose: (projectId, taskId, on) =>
      writeTaskVerbose(dataDir, projectId, taskId, { full: on }),
    /*
     * 章程提炼（`本轮只提炼章程`）：把用户轮次里确认的事实写进任务章程。
     *
     * 不接这一环，`confirmed_facts` 永远为空 —— planner 引不出条款，`REJECT` 不成立，
     * 只剩 `PASS` / `UNCERTAIN`，任务会一直判「需你确认」（2026-11-30 实测）。
     * 提炼失败只降级（章程保持原样），任务照常推进（R7）。
     */
    extractCharter: async (request) => {
      try {
        return await extractCharterUpdate(
          {
            runtime: multiRuntime,
            listTurns: (projectId, taskId) => transcript.listTurns(projectId, taskId),
          },
          request,
        )
      } catch (error) {
        console.warn(
          `[charter] 提炼失败（章程保持原样）project=${request.projectId} task=${request.taskId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
        return undefined
      }
    },
    // 合并被打回：重建空 gates.json，让工人重写门禁
    resetGatesFile: (projectId, taskId) =>
      resetGatesFile(join(dataDir, '..', '.worktrees', projectId, taskId)),
    taskTopic: {
      async open(input) {
        const result = await lark.openTaskTopic({
          projectId: input.projectId,
          taskId: input.taskId,
          chatId: input.chatId,
          triggerMessageId: input.triggerMessageId,
          initialText: input.initialText,
          ...(input.initialCard ? { initialCard: input.initialCard } : {}),
          ...(input.title ? { title: input.title } : {}),
        })
        return {
          topicId: result.binding.topicId,
          rootMessageId: result.binding.rootMessageId ?? input.triggerMessageId,
        }
      },
      async relay(input) {
        await lark.relayUserMessageToTask({
          projectId: input.projectId,
          taskId: input.taskId,
          text: input.text,
        })
      },
    },
    baseBranchFor: (projectId) =>
      runtimes.get(projectId)?.project.baseBranch ?? primary.project.baseBranch,
    // 每次开新任务顺手检查一次更新（点火即忘；有新版会推飞书）
    onTaskStarted: () => {
      void update.check()
    },
    listChangedFiles: (worktreePath) => listChangedFiles(gitRunner, worktreePath),
    diffStat: (worktreePath) => diffNumstat(gitRunner, worktreePath),
    maxRounds: modules.orchestration.inbound.maxRounds,
    gateDefaultTimeoutMs: modules.orchestration.gate.defaultTimeoutMs,
    limits: {
      circuit: {
        auto_restart: modules.orchestration.circuit.autoRestart,
        reject_streak: modules.orchestration.circuit.rejectStreak,
        gate_fail_streak: modules.orchestration.circuit.gateFailStreak,
        nudge_count: modules.orchestration.circuit.nudgeCount,
        restate_round: modules.orchestration.circuit.restateRound,
      },
      watchdog: modules.orchestration.worker.watchdog,
      nudgeLimit: modules.orchestration.worker.nudgeLimit,
      progressEveryMs: modules.orchestration.worker.progressEveryMinutes * 60_000,
      progressReasoningChars: modules.orchestration.worker.progressReasoningChars,
      ...(modules.harness.turnTimeoutMs !== undefined
        ? { turnTimeoutMs: modules.harness.turnTimeoutMs }
        : {}),
    },
  })

  const panel = await startPanelServer({
    source: createPanelDataSource(lark, config.projects, {
      dataDir,
      // 引导第二步：项目刚建好、服务还没重启时，也能用凭据直接预检权限（不依赖已连接的通道）
      checkPermissionsByCredentials: (appId, appSecret) =>
        inspectCredentialsPermissions({ appId, appSecret }),
      // 引导第四步「检测机器人信息」：凭据探一次应用名，兼作凭据校验
      checkBotCredentials: (appId, appSecret) => checkBotCredentials({ appId, appSecret }),
      // 面板右上「重启服务」→ 进程内 shutdown → start()，重读 data/*.json 与角色提示词
      restartService,
      // 面板右上「更新并重启」→ 检测版本清单 → 下载（可暂停）→ 外部更新器覆盖并重启
      update,
      // 设置页打开时向 harness 要一次 MCP 清单；顺带刷新包工头全禁所用的缓存
      readMcpServers: () => refreshMcpCatalog(primary.worker),
      // 模型下拉：现问该 harness 的软件订阅（与 bootstrap 模式共用同一份实现与缓存）
      readHarnessModels: readHarnessSubscriptionModels,
      // 面板要能区分「任务在跑」和「任务在等用户」：只有前者才该拦住换供应商/模型
      listActiveTasks: async (projectId) => {
        const tasks = await flows.listActiveTasks(projectId)
        const running = runtimes.get(projectId)?.runtime.hasRunning(projectId) ?? false
        return tasks.map((task) => ({ ...task, running }))
      },
      settleTask: flows.settleTask,
      restartTask: flows.restartTask,
      // 面板手动刷新时顺手扫一遍死 worktree（单飞，不阻塞响应）
      sweepDeadWorktrees: () => worktreeSweeper.schedule(),
      // 「Active 任务」里的路径链接：拉起系统文件管理器（只本机回环、只开已存在的目录）
      openPath: (target) => openDirectoryInSystem(target),
      // 删项目前先关掉该项目的 SQLite 句柄，否则 Windows 上 fs.rm 会因文件被占用失败
      closeProjectDb: (projectId) => runtimes.get(projectId)?.memoryStore.closeProjectDb(projectId),
      // 无活跃任务时热切换项目绑定 harness：同步内存配置并释放旧会话句柄（无需重启进程）
      onHarnessSwitched: async (projectId, harness) => {
        const rt = runtimes.get(projectId)
        if (!rt) return
        const prev = rt.project
        rt.project = {
          ...prev,
          harness,
          models: {
            router: { ...prev.models.router, harness },
            planner: { ...prev.models.planner, harness },
            worker: { ...prev.models.worker, harness },
            memory: { ...prev.models.memory, harness },
          },
        }
        await rt.runtime.dispose().catch(() => undefined)
      },
      // 无活跃任务时供应商/模型改动热生效：按落盘后的 project.json 重载该项目配置并释放旧会话
      onModelsChanged: async (projectId) => {
        const rt = runtimes.get(projectId)
        if (!rt) return
        try {
          const reloaded = await loadProjectConfig(projectId, join(dataDir, 'projects'))
          // 手改 project.json 指向已删供应商时同样退化，否则下一次任务在 resolve 阶段直接报错
          const degraded = degradeInvalidProviders([reloaded], config.global.providers)
          if (degraded.length > 0) {
            await persistProviderDegradation(
              projectId,
              degraded.map((item) => ({
                role: item.role,
                provider: SOFTWARE_SUBSCRIPTION_PROVIDER,
                model: item.model,
              })),
              join(dataDir, 'projects'),
            ).catch((error: unknown) => {
              console.warn(
                `[panel] 项目 ${projectId} 失效供应商退化未能写盘（内存已生效）：`,
                error instanceof Error ? error.message : String(error),
              )
            })
            console.warn(
              `[panel] 项目 ${projectId} 的供应商已不存在，已退化为「${SOFTWARE_SUBSCRIPTION_PROVIDER}」：`,
              degraded.map((item) => `${item.role}=${item.provider}`).join(', '),
            )
          }
          rt.project = reloaded
          await rt.runtime.dispose().catch(() => undefined)
        } catch (error) {
          console.warn(
            `[panel] 项目 ${projectId} 配置热生效失败（已保存，下次重启生效）：`,
            error instanceof Error ? error.message : String(error),
          )
        }
      },
    }),
    // 设置页保存后热生效：服务商与模型是每次推理现读的，重新装载 global 就够了。
    // 刻意不动各项目 runtime —— 设置页可能在轮次运行中保存，dispose 会打断工人。
    onSettingsSaved: async (saved) => {
      if (saved.written.includes('config.json')) {
        try {
          config.global = await loadGlobalConfig(join(dataDir, 'config.json'))
        } catch (error) {
          console.warn(
            '[panel] 全局配置热生效失败（已保存，重启后生效）：',
            error instanceof Error ? error.message : String(error),
          )
        }
      }
      // 服务商改名会连带改写 project.json：内存里的 rt.project 不跟上，下一轮就按旧名查不到供应商
      for (const rel of saved.written) {
        const matched = /^projects[\\/]([^\\/]+)[\\/]project\.json$/.exec(rel)
        if (!matched) continue
        const projectId = matched[1]
        if (!projectId) continue
        const rt = runtimes.get(projectId)
        if (!rt) continue
        try {
          rt.project = await loadProjectConfig(projectId, join(dataDir, 'projects'))
        } catch (error) {
          console.warn(
            `[panel] 项目 ${projectId} 配置热生效失败（已保存，重启后生效）：`,
            error instanceof Error ? error.message : String(error),
          )
        }
      }
    },
    port: config.global.web.port,
    dataDir,
  }).catch((error: unknown) => {
    console.warn('[panel] 启动失败（继续运行）：', error)
    return undefined
  })

  if (panel) {
    console.log('')
    console.log(BANNER_RULE)
    console.log('[superagent] 配置已就绪，启动完成')
    console.log(`[superagent] 本程序目录：${process.cwd()}`)
    printColoredLine([{ text: '[superagent] 面板：' }, { text: panel.url, green: true }])
    printColoredLine([
      { text: '[superagent] ' },
      { text: '目前支持的工具：codex、copilot(vs code)、zcode', green: true },
    ])
    console.log('[superagent] 浏览器会自动打开面板，确认程序运行情况。')
    console.log(BANNER_RULE)
    console.log('')
    if (
      !suppressBrowserOpen &&
      shouldOpenBrowser(config.global.web.openBrowser, false) &&
      !(await openBrowser(panel.url))
    ) {
      console.warn(`[panel] 无法自动打开浏览器，请手动访问 ${panel.url}`)
    }
  }

  await lark.start(
    async (message) => {
      console.log(
        `[inbound] project=${message.projectId} kind=${message.kind} topic=${message.topicId ?? '-'} ` +
          `task=${message.taskId ?? '-'} default=${String(message.isDefaultRoute)} text=${message.text.slice(0, 40)}`,
      )
      if (message.kind === 'card_action') {
        const value = message.cardAction?.value as
          | { action?: unknown; taskId?: unknown; token?: unknown }
          | undefined
        const action = value?.action
        /*
         * 权限卡的「重试」：重新校验权限 → 通过就接着**被挡下的那次建单**开工。
         * 仍不通过时 `retryPermissionCreate` 自己会发一张新卡（旧 token 作废）。
         */
        /*
         * 失败卡片的「重试 / 放弃」：重试 = 重放**这一次入站处理**（不是只重发工人
         * 一棒，那样会跳过审计与播报）；放弃只放弃重试机会，不结单。
         */
        if (action === 'retry' || action === 'abandon') {
          try {
            const outcome = await flows.handleRetryCardAction({
              projectId: message.projectId,
              value,
              messageId: message.messageId,
            })
            console.log(`[retry] project=${message.projectId} action=${action} outcome=${outcome}`)
          } catch (error) {
            console.error('[retry] 失败卡片处理失败', error)
            log.write({
              level: 'error',
              source: 'retry',
              message: 'handleRetryCardAction 失败',
              detail: { projectId: message.projectId, action, ...serializeError(error) },
            })
            throw error
          }
          return
        }
        if (action === 'retry-permission' && typeof value?.token === 'string') {          try {            const outcome = await flows.retryPermissionCreate({
              projectId: message.projectId,
              token: value.token,
              // 卡片所在消息即投递目标：卡在哪条消息下，回执就回哪儿
              target: { chatId: message.chatId, messageId: message.messageId },
              ...(message.userId ? { operatorId: message.userId } : {}),
            })
            console.log(
              `[perms] project=${message.projectId} retry outcome=${outcome.kind}` +
                (outcome.taskId ? ` task=${outcome.taskId}` : ''),
            )
          } catch (error) {
            console.error('[perms] 权限重试处理失败', error)
            log.write({
              level: 'error',
              source: 'lark',
              message: 'retryPermissionCreate 失败',
              detail: {
                projectId: message.projectId,
                ...serializeError(error),
              },
            })
            // 同合并卡：失败必须上抛，否则去重表记账后用户再也点不动
            throw error
          }
          return
        }
        /*
         * 「撤回输出（红）/ 停止本轮输出（蓝）」按钮：等价于在任务话题里发 `/undo` / `/stop`。
         *
         * - `undo-round` 红色按钮，走 `/undo`（中止、回退文件、撤回本轮飞书消息）；
         * - `cancel-round` 蓝色按钮，走 `/stop`（只停止本轮生成/思考，不撤回消息）。
         */
        if (
          (action === 'undo-round' || action === 'cancel-round') &&
          typeof value?.taskId === 'string'
        ) {
          const command = action === 'cancel-round' ? '/stop' : '/undo'
          try {
            await flows.handleInbound({
              ...message,
              kind: 'message',
              taskId: value.taskId,
              text: command,
            })
            console.log(
              `[${action}] project=${message.projectId} task=${value.taskId} triggered by card button`,
            )
          } catch (error) {
            console.error(`[${action}] 本轮回复操作失败`, error)
            log.write({
              level: 'error',
              source: 'lark',
              message: `${action} 按钮处理失败`,
              detail: {
                projectId: message.projectId,
                taskId: value.taskId,
                ...serializeError(error),
              },
            })
            throw error
          }
          return
        }
        /*
         * 「启动服务」按钮：按卡片里声明的命令，在任务 worktree 里重开本地服务。
         * 重复点击 = 重启（先杀旧监听者再起），本来就是幂等的，不需要额外索引。
         */
        if (action === 'start-service' && typeof value?.taskId === 'string') {
          try {
            const outcome = await flows.handleServiceCardAction({
              projectId: message.projectId,
              value,
              ...(message.userId ? { operatorId: message.userId } : {}),
            })
            console.log(
              `[service] project=${message.projectId} task=${value.taskId} outcome=${outcome}`,
            )
          } catch (error) {
            console.error('[service] 启动服务处理失败', error)
            log.write({
              level: 'error',
              source: 'lark',
              message: 'handleServiceCardAction 失败',
              detail: {
                projectId: message.projectId,
                taskId: value.taskId,
                ...serializeError(error),
              },
            })
            // 失败必须上抛：否则去重表记账后用户再也点不动
            throw error
          }
          return
        }
        /*
         * 「打开工作目录」按钮：本机拉起资源管理器，落在该任务的 worktree 上。
         * 路径由本进程现算（不信回调里的任何路径）；目录已被清掉时如实回一句。
         */
        if (action === 'open-worktree' && typeof value?.taskId === 'string') {
          const worktreePath = join(dataDir, '..', '.worktrees', message.projectId, value.taskId)
          const result = await openDirectoryInSystem(worktreePath).catch((error: unknown) => ({
            ok: false as const,
            reason: error instanceof Error ? error.message : String(error),
          }))
          if (!result.ok) {
            console.warn(`[open-worktree] project=${message.projectId} path=${worktreePath} ${result.reason}`)
            // 任务刚结单时 worktree 已删、话题里发不出话；回执失败本身就无需再报
            await lark
              .sendToTask({
                projectId: message.projectId,
                taskId: value.taskId,
                format: 'text',
                content: `打不开工作目录 \`${worktreePath}\`：${result.reason}。可以从网页面板的「Active 任务」里打开。`,
              })
              .catch(() => undefined)
          } else {
            console.log(`[open-worktree] project=${message.projectId} path=${worktreePath} opened`)
          }
          return
        }
        if (
          (action === 'approve' ||
            action === 'rework' ||
            action === 'commit-baseline' ||
            action === 'discard-baseline') &&
          typeof value?.taskId === 'string'
        ) {
          try {
            const decision = await flows.handleMergeDecision({
              projectId: message.projectId,
              taskId: value.taskId,
              action,
              // 幂等键的触发源：同一条卡片消息上的同一个按钮只生效一次
              sourceId: message.messageId,
              // 只有任务发起人能点（否则群里任何路人都能决定合不合并基线）
              ...(message.userId ? { operatorId: message.userId } : {}),
            })
            // conflict 表示已进入共享自动修复；修复后重新发卡，不会在本轮直接结单。
            // 这里只留日志，便于排查「用户点了批准但任务没结单」。
            console.log(
              `[merge] project=${message.projectId} task=${value.taskId} action=${action} ` +
                `outcome=${decision.outcome} closed=${String(decision.taskClosed)}` +
                (decision.conflictFiles?.length ? ` conflicts=${decision.conflictFiles.join(',')}` : ''),
            )
          } catch (error) {
            console.error('[merge] 合并决策处理失败', error)
            log.write({
              level: 'error',
              source: 'merge',
              message: 'handleMergeDecision 失败',
              detail: {
                projectId: message.projectId,
                taskId: value.taskId,
                action,
                ...serializeError(error),
              },
            })
            /*
             * 必须上抛：卡片失败若不抛，`lark/index.ts` 会把它当处理成功记账，
             * 同一个按钮的后续点击（去重键不含 event_id）在 TTL 内全被丢弃 ——
             * 用户点一次失败后就再也点不动。失败卡片已由 `handleMergeDecision`
             * 内部 `sendFailure` 发出，标记后通信层只记日志、不再补发一条
             * 无从定位的群消息。
             */
            throw markUserNotified(error)
          }
        }
        return
      }
      try {
        const outcome = await flows.handleInbound(message)
        console.log(`[inbound] 处理结果 ${outcome.kind}${outcome.taskId ? ` task=${outcome.taskId}` : ''}`)
      } catch (error) {
        /*
         * 被中止是**预期结果**，不是故障：`/stop`、`/force-settle` 与看门狗都会让
         * 正在跑的轮次抛 `aborted`。
         *
         * 不重抛是关键 —— 重抛会让 `markProcessed` 不记账，飞书重投同一条消息时
         * 会再驱动一遍工人；同时也不该把它挂进面板 `lastError` 或发「处理失败」
         * 给用户（两条指令自己都有回执）。
         */
        if (error instanceof HarnessError && error.code === 'aborted') {
          log.write({
            level: 'warn',
            source: 'inbound',
            message: '本轮被中止（预期）',
            detail: {
              projectId: message.projectId,
              ...(message.taskId ? { taskId: message.taskId } : {}),
              messageId: message.messageId,
            },
          })
          return
        }
        /*
         * 可重试失败：发带「重试 / 放弃」按钮的失败卡片，用户点「重试」就重放这次
         * 入站处理。发完不再重抛 —— 收到即占位，重投本来也会被丢掉；而 lark 层的
         * 通用兜底文案（「系统临时出了点故障」）比卡片更没有可操作性。
         */
        const registeredRetry = message.taskId
          ? flows.retryRegistry.peek(message.projectId, message.taskId)
          : undefined
        if (message.taskId && registeredRetry) {
          await flows
            .reportRetryableFailure({
              projectId: message.projectId,
              taskId: message.taskId,
              kind: error instanceof HarnessFailure ? error.kind : 'runtime',
              reason: error instanceof Error ? error.message : String(error),
              ...(registeredRetry.role ? { role: registeredRetry.role } : {}),
            })
            .catch(() => undefined)
          log.write({
            level: 'error',
            source: 'inbound',
            message: 'handleInbound 失败（已发失败卡片）',
            detail: {
              projectId: message.projectId,
              taskId: message.taskId,
              messageId: message.messageId,
              text: message.text.slice(0, 200),
              ...serializeError(error),
            },
          })
          return
        }
        console.error('[inbound] 处理失败', error)
        log.write({
          level: 'error',
          source: 'inbound',
          message: 'handleInbound 失败',
          detail: {
            projectId: message.projectId,
            ...(message.taskId ? { taskId: message.taskId } : {}),
            messageId: message.messageId,
            text: message.text.slice(0, 200),
            ...serializeError(error),
          },
        })
        throw error
      }
    },
    {
      /**
       * bot 被拉进群：只回一句（绑定到哪个仓库 / 还没绑定仓库）。
       *
       * 不建任务、不认 `larkChatId` 以外的状态：初始化任务由第一条普通消息触发
       * （`inbound` 的初始化闸门），这样用户先建项目还是先拉群都不会卡住。
       */
      onBotAdded: async (ctx) => {
        const rt = runtimes.get(ctx.projectId)
        const repoPath = rt?.project.repoPath ?? primary.project.repoPath
        const repoReady = existsSync(repoPath) && existsSync(join(repoPath, '.git'))
        try {
          await lark.send({
            projectId: ctx.projectId,
            chatId: ctx.chatId,
            format: 'text',
            content: buildBotAddedMessage({
              projectName: rt?.project.name ?? ctx.projectId,
              repoName: basename(repoPath),
              repoReady,
            }),
          })
        } catch (error) {
          console.error('[botAdded] 回执发送失败', error)
        }
      },
      /**
       * 用户撤回话题内最后一条用户消息 = 回滚。中间消息与「任务还没建好」由
       * lark 层过滤，来到这里就一定会走一遍 `/undo` 同款的中止-回退。
       */
      onMessageRecalled: async (input) => {
        await flows.handleRecalledUserMessage(input)
      },
      /**
       * 话题根消息被撤回 = 用户彻底不要这个任务：删除任务并清理工作区，后续播报全丢弃。
       *
       * 撤回事件没到时，lark 层发送吃到 230011 也会走到这里。
       */
      onReplyAnchorGone: async ({ projectId, taskId }) => {
        await flows.abandonTask({ projectId, taskId })
      },
    },
  )

  await flows.startup(config.projects.map((project) => project.id))

  return {
    mode: 'ready',
    flows,
    lark,
    ...(panel ? { panel } : {}),
    shutdown: async () => {
      await panel?.close()
      await lark.stop()
      for (const rt of runtimes.values()) {
        await rt.runtime.dispose()
        for (const pair of Object.values(rt.clients)) {
          if (!pair) continue
          await pair.manager.stop()
          await pair.worker.stop()
        }
        rt.memoryStore.closeAll()
      }
      transcript.closeAll()
      registry.closeAll()
    },
  }
}

/**
 * 进程级日志 sink。
 *
 * `start()` 里用实际 `dataDir` 赋值；全局 handler 在它之前触发时用默认 `data/`，
 * 两处写同一个文件（`getProcessLog` 按 dataDir 缓存）。
 */
let processLog: LogSink | undefined

function writeProcessLog(entry: LogEntry): void {
  processLog ??= getProcessLog(DATA_DIR)
  processLog.write(entry)
}

/** 终端/管道已断开（EPIPE）时会无限自我触发的写失败 */
function isBrokenPipe(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    ((error as NodeJS.ErrnoException).code === 'EPIPE' || (error as NodeJS.ErrnoException).code === 'EBADF')
  )
}

// 终端/管道断开后的写失败保护。
// 往读端已关闭的 stdout 写 → stream emit 'error' → 无 listener 时 Node 把它当
// uncaughtException 抛出 → handler 里再 console.error → 再 EPIPE，自激成死循环
// （实测能把 data/logs 刷到 1MB+ 且全是同一行）。装上 listener 后写失败只丢这一行输出。
// 必须先于任何输出注册。
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', () => {
    // 终端已断开：丢弃这条输出即可，不要让它升成 uncaughtException
  })
}

// 未捕获异常与未处理的 Promise rejection：控制台一滚就没了，必须落盘。
// 两个 handler 都**只记录、不退出**（用户 2026-11-30 明确要求）：无人机值守场景下
// 宁可留着进程继续服务别的项目，也不要因为一次未捕获异常整机停摆。
process.on('unhandledRejection', (reason) => {
  // 断管导致的拒绝：落盘与打印都会再次触发同一个错误，直接丢弃
  if (isBrokenPipe(reason)) return
  writeProcessLog({
    level: 'error',
    source: 'process',
    message: 'unhandledRejection',
    detail: serializeError(reason),
  })
  console.error('[process] unhandledRejection', reason)
})

process.on('uncaughtException', (error) => {
  // 断管导致的异常：同上，记录只会自我复制
  if (isBrokenPipe(error)) return
  writeProcessLog({
    level: 'error',
    source: 'process',
    message: 'uncaughtException',
    detail: serializeError(error),
  })
  console.error('[process] uncaughtException', error)
})

/**
 * 进程级关停句柄：`start()` 成功后赋值，收到 SIGINT/SIGTERM 时用它优雅收尾。
 *
 * 与上面两个「只记录不退出」的 handler 不冲突：uncaughtException / unhandledRejection
 * 是异常路径，无人机值守场景下宁可不退出；SIGINT/SIGTERM 是用户主动要停，
 * 必须真正关掉通道与数据库再退出，否则 Windows 上残留句柄会挡住下次启动。
 */
let activeShutdown: (() => Promise<void>) | undefined
let shuttingDown = false

/** 面板重启用：`start()` 每次都会刷新成实际（绝对）数据目录 */
let activeDataDir: string = DATA_DIR
/** 重启进行中标记：面板连点两下也只跑一次 */
let restarting = false
/** 重启时不再自动开浏览器：标签页本来就开着，多弹一个只是噪音 */
let suppressBrowserOpen = false

/**
 * 一键重启：面板「↻ 重启服务」→ `POST /api/restart` → 这里。
 *
 * 进程内「先优雅关停、再重新 `start()`」：端口先释放再绑定，没有 EADDRINUSE 竞态，
 * 也不用跟 tsx 的 loader 参数较劲。
 *
 * 会重新读：`data/*.json`、`src/agents/prompts/*.md`（角色提示词）。
 * **不会重新读**：任何已 `import` 的模块代码 —— 改了面板 JS/CSS 或别的 `.ts`，
 * 仍须手动关掉进程重跑 `npm start`。这条限制写进了按钮的确认框与提示文案。
 *
 * 与 `gracefulShutdown` 的区别：不碰 `shuttingDown`、不 `process.exit`，
 * 进程必须活着把服务重新拉起来。
 */
async function restartService(): Promise<void> {
  if (restarting) return
  restarting = true
  writeProcessLog({ level: 'info', source: 'process', message: '面板请求重启服务' })
  const previous = activeShutdown
  activeShutdown = undefined
  try {
    // 先放掉端口与连接：`start()` 紧接着要 bind 同一个端口
    await previous?.()
    suppressBrowserOpen = true
    const result = await start(activeDataDir)
    activeShutdown = result.shutdown
    writeProcessLog({ level: 'info', source: 'process', message: '服务重启完成' })
    console.log('[process] 服务已重启')
  } catch (error) {
    // 配置改坏了会让 `start()` 抛错：进程留着，把原因落到 app.log，方便用户回滚
    writeProcessLog({
      level: 'error',
      source: 'process',
      message: '服务重启失败（进程仍在，但服务可能已停）',
      detail: serializeError(error),
    })
    console.error('[process] 服务重启失败', error)
  } finally {
    restarting = false
  }
}

/**
 * 一键更新的退出路径：优雅关停后**真的退出进程**，让外部更新器接管。
 *
 * 不能用 `restartService`：那是进程内重启，已 import 的模块不会重新加载，
 * 覆盖完 `src/` 还跑旧代码，用户会以为更新没生效。
 */
async function exitForUpdate(): Promise<void> {
  writeProcessLog({ level: 'info', source: 'process', message: '一键更新：关停服务并退出进程' })
  const previous = activeShutdown
  activeShutdown = undefined
  suppressBrowserOpen = true
  try {
    await previous?.()
  } catch (error) {
    writeProcessLog({
      level: 'error',
      source: 'process',
      message: '一键更新：关停时出错（照常退出）',
      detail: serializeError(error),
    })
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 300))
  process.exit(0)
}

async function gracefulShutdown(signal: string): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  writeProcessLog({ level: 'info', source: 'process', message: `收到 ${signal}，开始优雅关停` })
  try {
    await activeShutdown?.()
  } catch (error) {
    writeProcessLog({
      level: 'error',
      source: 'process',
      message: `${signal} 关停失败`,
      detail: serializeError(error),
    })
    console.error(`[process] ${signal} 关停失败`, error)
  }
  process.exit(0)
}

process.on('SIGINT', () => {
  void gracefulShutdown('SIGINT')
})

process.on('SIGTERM', () => {
  void gracefulShutdown('SIGTERM')
})

void start()
  .then((result) => {
    activeShutdown = result.shutdown
  })
  .catch((error: unknown) => {
    console.error('[superagent] 启动失败', error)
    process.exitCode = 1
  })
