import { promises as fs } from 'node:fs'
import path from 'node:path'
import { loadAllProjectConfigs, type ProjectConfig } from './project.js'

export interface GlobalConfig {
  web: { port: number }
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
    throw new Error(
      `Failed to read global config at ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  let parsed: Partial<GlobalConfig>
  try {
    parsed = JSON.parse(raw) as Partial<GlobalConfig>
  } catch (error) {
    throw new Error(
      `Invalid JSON in global config at ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  if (!parsed.defaultProjectId || typeof parsed.defaultProjectId !== 'string' || !parsed.defaultProjectId.trim()) {
    throw new Error(`Missing or invalid defaultProjectId in ${configPath}`)
  }

  const defaultProjectId = parsed.defaultProjectId.trim()
  const projectsDir = path.join(path.dirname(configPath), 'projects')
  const projectPath = path.join(projectsDir, defaultProjectId, 'project.json')
  try {
    await fs.access(projectPath)
  } catch {
    throw new Error(
      `defaultProjectId "${defaultProjectId}" points to a non-existent project config at ${projectPath}`,
    )
  }

  const port = parsed.web?.port ?? 4321
  return {
    ...parsed,
    web: { port },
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
    throw new Error(
      `defaultProjectId "${global.defaultProjectId}" was not found among loaded projects in ${projectsDir}`,
    )
  }

  return { global, projects, defaultProject }
}
