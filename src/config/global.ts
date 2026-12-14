import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  normalizeBrowserOpenMode,
  normalizeWebPort,
  SOFTWARE_SUBSCRIPTION_PROVIDER,
  SUBSCRIPTION_FALLBACK_MODEL,
  type BrowserOpenMode,
} from './defaults.js'
import {
  degradeInvalidProviders,
  loadAllProjectConfigs,
  persistProviderDegradation,
  type ProjectConfig,
  type ProviderDegradation,
} from './project.js'

export interface GlobalConfig {
  web: { port: number; openBrowser?: BrowserOpenMode }
  defaultProjectId: string
  /**
   * 一键更新的分发配置。
   *
   * `manifestUrl` 指向自己服务器上的版本清单（`docs/update.md`）；不填 = 关闭更新检测。
   * 每次检测都现读这个文件，所以在设置页改完立即生效，不必重启。
   */
  update?: { manifestUrl?: string }
  dsh?: {
    home: string
    profile: string
    patches: string[]
  }
  providers?: Record<string, unknown>
  /**
   * 顶层模型登记清单：`{ id, displayName, provider, contextLength? }[]`。
   *
   * 只是**登记**（面板展示与「项目引用的模型是否已登记」校验），不参与会话构造；
   * 实际调用目标仍由 `project.json models.<role>` 指定。
   */
  models?: unknown
}

/** 配置未就绪的三种情况（都是「首次启动」，不是错误配置） */
export type ConfigNotInitializedReason = 'missing_config' | 'empty_default_project' | 'missing_default_project'

/**
 * 配置尚未初始化。
 *
 * 入口捕获后转入 **bootstrap 模式**（建目录 + 起面板等用户配置），
 * 而不是报错退出。JSON 语法错、appId 重复等真问题仍然抛普通 `Error`。
 */
export class ConfigNotInitializedError extends Error {
  readonly reason: ConfigNotInitializedReason

  constructor(reason: ConfigNotInitializedReason, message: string) {
    super(message)
    this.name = 'ConfigNotInitializedError'
    this.reason = reason
  }
}

export interface LoadedWorkspaceConfig {
  global: GlobalConfig
  projects: ProjectConfig[]
  defaultProject: ProjectConfig
  /** 本次加载中被自动退化为「软件订阅」的角色（已写回 `project.json`） */
  degraded?: ProviderDegradation[]
}

export async function loadGlobalConfig(configPath: string = 'data/config.json'): Promise<GlobalConfig> {
  let raw: string
  try {
    raw = await fs.readFile(configPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ConfigNotInitializedError(
        'missing_config',
        `全局配置 ${configPath} 不存在（尚未初始化）`,
      )
    }
    throw new Error(
      `Failed to read global config at ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  let parsed: Partial<GlobalConfig>
  try {
    // Windows 工具（PowerShell 5.1 的 Set-Content / Out-File）会写出 UTF-8 BOM，
    // 带 BOM 的合法 JSON 不该被判成坏文件
    parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as Partial<GlobalConfig>
  } catch (error) {
    throw new Error(
      `Invalid JSON in global config at ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  if (!parsed.defaultProjectId || typeof parsed.defaultProjectId !== 'string' || !parsed.defaultProjectId.trim()) {
    throw new ConfigNotInitializedError(
      'empty_default_project',
      `Missing or invalid defaultProjectId in ${configPath}`,
    )
  }

  const defaultProjectId = parsed.defaultProjectId.trim()
  const projectsDir = path.join(path.dirname(configPath), 'projects')
  const projectPath = path.join(projectsDir, defaultProjectId, 'project.json')
  try {
    await fs.access(projectPath)
  } catch {
    throw new ConfigNotInitializedError(
      'missing_default_project',
      `defaultProjectId "${defaultProjectId}" points to a non-existent project config at ${projectPath}`,
    )
  }

  const port = normalizeWebPort(parsed.web?.port)
  const openBrowser = normalizeBrowserOpenMode(parsed.web?.openBrowser)
  return {
    ...parsed,
    web: { port, openBrowser },
    defaultProjectId,
  }
}

/**
 * 加载全局配置与 data/projects 下全部项目配置，启动强校验：
 * 1. defaultProjectId 必须指向存在且合法的普通项目配置
 * 2. 不同项目不得绑定重复的飞书 appId
 */
export async function loadWorkspaceConfig(dataDir: string = 'data'): Promise<LoadedWorkspaceConfig> {
  const configPath = path.join(dataDir, 'config.json')
  const projectsDir = path.join(dataDir, 'projects')
  const global = await loadGlobalConfig(configPath)
  const projects = await loadAllProjectConfigs(projectsDir)

  const seenAppIds = new Map<string, string>()
  for (const project of projects) {
    const existing = seenAppIds.get(project.appId)
    if (existing) {
      throw new Error(
        `Duplicate Lark appId "${project.appId}" shared by projects "${existing}" and "${project.id}"`,
      )
    }
    seenAppIds.set(project.appId, project.id)
  }

  const defaultProject = projects.find((p) => p.id === global.defaultProjectId)
  if (!defaultProject) {
    throw new ConfigNotInitializedError(
      'missing_default_project',
      `defaultProjectId "${global.defaultProjectId}" was not found among loaded projects in ${projectsDir}`,
    )
  }

  // 供应商被删掉后不再保留死值：就地退化为「软件订阅 / auto」并写回盘。
  // 写盘失败只告警 —— 内存已退化，本次启动照常可用，下次启动会重试。
  const degraded = degradeInvalidProviders(projects, global.providers)
  for (const [projectId, changes] of groupByProject(degraded)) {
    const detail = degraded
      .filter((item) => item.projectId === projectId)
      .map((item) => `${item.role}=${item.provider}`)
      .join(', ')
    try {
      await persistProviderDegradation(projectId, changes, projectsDir)
      console.warn(
        `[config] 项目 ${projectId} 的供应商已不存在，已退化为「${SOFTWARE_SUBSCRIPTION_PROVIDER}」并写回：${detail}`,
      )
    } catch (error) {
      console.warn(
        `[config] 项目 ${projectId} 的失效供应商退化未能写盘（本次启动按「软件订阅」运行）：`,
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  return { global, projects, defaultProject, ...(degraded.length > 0 ? { degraded } : {}) }
}

function groupByProject(
  degraded: readonly ProviderDegradation[],
): Map<string, { role: ProviderDegradation['role']; provider: string; model: string }[]> {
  const grouped = new Map<string, { role: ProviderDegradation['role']; provider: string; model: string }[]>()
  for (const item of degraded) {
    const list = grouped.get(item.projectId) ?? []
    list.push({
      role: item.role,
      provider: SOFTWARE_SUBSCRIPTION_PROVIDER,
      model: SUBSCRIPTION_FALLBACK_MODEL,
    })
    grouped.set(item.projectId, list)
  }
  return grouped
}
