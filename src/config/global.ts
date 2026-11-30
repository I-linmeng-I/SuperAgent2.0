import { promises as fs } from 'node:fs'
import path from 'node:path'
import { DEFAULT_WEB_PORT, normalizeBrowserOpenMode, type BrowserOpenMode } from './defaults.js'
import { loadAllProjectConfigs, type ProjectConfig } from './project.js'

export interface GlobalConfig {
  web: { port: number; openBrowser?: BrowserOpenMode }
  defaultProjectId: string
  dsh?: {
    home: string
    profile: string
    patches: string[]
  }
  providers?: Record<string, unknown>
  /**
   * 顶层模型登记清单：`{ id, displayName, provider, maxTokens? }[]`。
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

  const port = typeof parsed.web?.port === 'number' ? parsed.web.port : DEFAULT_WEB_PORT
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

  return { global, projects, defaultProject }
}
