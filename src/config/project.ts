import { promises as fs } from 'node:fs'
import path from 'node:path'

import type { AnnounceDetail } from '../domain/gates.js'

export type { AnnounceDetail }

export interface RoleConfig {
  provider: string
  model: string
  reasoning?: 'minimal' | 'low' | 'medium' | 'high'
  maxTokens?: number
  tools?: string[]
}

/** 两份配置的解析（`docs/framework.md` §4.1）。 */

/**
 * 该项目绑定的飞书群 `chat_id`（`oc_…`）的说明见 `ProjectConfig.larkChatId`。
 */
export interface ProjectConfig {
  id: string
  name: string
  repoPath: string
  appId: string
  appSecret: string
  baseBranch: string
  githubToken?: string
  /**
   * 该项目绑定的飞书群 `chat_id`（`oc_…`）。
   *
   * **一个项目只服务一个群**。首次由 bot 被拉进群时经 `botAdded` 事件写入；
   * 之后再次被拉进其他群不覆盖，由调用方拒绕。
   */
  larkChatId?: string
  /** 播报配置；缺省 `full` */
  orchestration?: { detail?: AnnounceDetail }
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


/**
 * 校验 `orchestration.detail`。
 *
 * 只支持 `full` / `compact`；`notable`（累积合并播报）**已被否决**并在此显式报错 ——
 * 它会把若干棒压成一行，导致这几棒的工人产出在聊天记录里彻底消失。
 */
function parseOrchestrationDetail(raw: unknown, configPath: string): AnnounceDetail | undefined {
  if (raw === undefined) return undefined
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`"orchestration" must be an object in ${configPath}`)
  }
  const block = raw as Record<string, unknown>
  if (block.detail === undefined) return undefined
  const detail = assertNonEmptyString(block.detail, 'orchestration.detail', configPath)
  if (detail !== 'full' && detail !== 'compact') {
    throw new Error(
      `"orchestration.detail" must be full | compact in ${configPath}` +
        (detail === 'notable' ? '（notable 已否决：会丢失各棒可见性）' : ''),
    )
  }
  return detail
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
  const larkChatId =
    typeof parsed.larkChatId === 'string' && parsed.larkChatId.trim()
      ? parsed.larkChatId.trim()
      : undefined

  if (!parsed.models || !parsed.models.router || !parsed.models.planner || !parsed.models.worker || !parsed.models.memory) {
    throw new Error(`Missing required "models" roles (router/planner/worker/memory) in ${configPath}`)
  }

  const detail = parseOrchestrationDetail(parsed.orchestration, configPath)
  return {
    id,
    name,
    repoPath,
    appId,
    appSecret,
    baseBranch,
    ...(parsed.githubToken ? { githubToken: parsed.githubToken } : {}),
    ...(larkChatId ? { larkChatId } : {}),
    ...(detail ? { orchestration: { detail } } : {}),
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

/**
 * 把群 `chat_id` 写回 `project.json`（只增字段，保留现有未知字段与四角色配置）。
 *
 * 只在「项目尚无绑定群」时调用；已有绑定时的多群情况由调用方拒绝，不在这里静默覆盖。
 * 非原子写：该文件只在启动读一次，且本函数仅在 `botAdded` 首次绑定路径调用，
 * 不做并发保护是刻意的 —— 加锁会掩盖真正的重复绑定 bug。
 */
export async function saveProjectLarkChatId(
  projectId: string,
  chatId: string,
  projectsDir: string = 'data/projects',
): Promise<void> {
  const trimmed = chatId.trim()
  if (!trimmed) throw new Error('saveProjectLarkChatId: chatId must be non-empty')

  const configPath = path.join(projectsDir, projectId, 'project.json')
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(await fs.readFile(configPath, 'utf8')) as Record<string, unknown>
  } catch (error) {
    throw new Error(
      `Failed to read project config for "${projectId}" at ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  parsed.larkChatId = trimmed
  await fs.writeFile(configPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')
}
