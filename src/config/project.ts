import { promises as fs } from 'node:fs'
import path from 'node:path'

export interface RoleConfig {
  provider: string
  model: string
  reasoning?: 'minimal' | 'low' | 'medium' | 'high'
  maxTokens?: number
  tools?: string[]
}

export interface ProjectConfig {
  id: string
  name: string
  repoPath: string
  appId: string
  appSecret: string
  baseBranch: string
  githubToken?: string
  models: {
    router: RoleConfig
    planner: RoleConfig
    worker: RoleConfig
    memory: RoleConfig
  }
}

function assertNonEmptyString(value: unknown, field: string, configPath: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Missing or invalid "${field}" in ${configPath}`)
  }
  return value.trim()
}

export async function loadProjectConfig(
  projectId: string,
  projectsDir: string = 'data/projects',
): Promise<ProjectConfig> {
  const configPath = path.join(projectsDir, projectId, 'project.json')
  let raw: string
  try {
    raw = await fs.readFile(configPath, 'utf8')
  } catch (error) {
    throw new Error(
      `Failed to read project config for "${projectId}" at ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  let parsed: Partial<ProjectConfig>
  try {
    parsed = JSON.parse(raw) as Partial<ProjectConfig>
  } catch (error) {
    throw new Error(
      `Invalid JSON in project config at ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  const id = assertNonEmptyString(parsed.id, 'id', configPath)
  if (id !== projectId) {
    throw new Error(`Project id mismatch in ${configPath}: expected "${projectId}", got "${id}"`) 
  }
  const name = assertNonEmptyString(parsed.name, 'name', configPath)
  const repoPath = assertNonEmptyString(parsed.repoPath, 'repoPath', configPath)
  const appId = assertNonEmptyString(parsed.appId, 'appId', configPath)
  const appSecret = assertNonEmptyString(parsed.appSecret, 'appSecret', configPath)
  const baseBranch = assertNonEmptyString(parsed.baseBranch, 'baseBranch', configPath)

  if (!parsed.models || !parsed.models.router || !parsed.models.planner || !parsed.models.worker || !parsed.models.memory) {
    throw new Error(`Missing required "models" roles (router/planner/worker/memory) in ${configPath}`)
  }

  return {
    id,
    name,
    repoPath,
    appId,
    appSecret,
    baseBranch,
    ...(parsed.githubToken ? { githubToken: parsed.githubToken } : {}),
    models: parsed.models,
  }
}

export async function loadAllProjectConfigs(projectsDir: string = 'data/projects'): Promise<ProjectConfig[]> {
  let entries
  try {
    entries = await fs.readdir(projectsDir, { withFileTypes: true })
  } catch (error) {
    throw new Error(
      `Failed to read projects directory at ${projectsDir}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  const projects: ProjectConfig[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const projectJsonPath = path.join(projectsDir, entry.name, 'project.json')
    try {
      await fs.access(projectJsonPath)
    } catch {
      continue
    }
    projects.push(await loadProjectConfig(entry.name, projectsDir))
  }
  return projects
}
