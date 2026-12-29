import { randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import type { AnnounceDetail } from '../domain/gates.js'
import type { HarnessKind } from '../harness/types.js'
import {
  isSoftwareSubscriptionProvider,
  SOFTWARE_SUBSCRIPTION_PROVIDER,
  SUBSCRIPTION_FALLBACK_MODEL,
} from './defaults.js'

export type { AnnounceDetail, HarnessKind }

/** 项目四角色 */
export type ProjectRoleName = 'router' | 'planner' | 'worker' | 'memory'

export const PROJECT_ROLE_NAMES: readonly ProjectRoleName[] = [
  'router',
  'planner',
  'worker',
  'memory',
]

/** 某个角色指向的供应商已从 `data/config.json` 删除 */
export interface ProviderDegradation {
  projectId: string
  role: ProjectRoleName
  /** 被替换掉的旧供应商名 */
  provider: string
  /** 退化后写盘的模型：copilot 用 `auto`；zcode / codex 没有万能值，保留原模型名 */
  model: string
}

export interface RoleConfig {
  provider: string
  model: string
  /** 该角色使用的执行层适配器；未设时继承项目级 `ProjectConfig.harness`（缺省 `'copilot'`）。 */
  harness?: HarnessKind
  /**
   * 思考强度，映射到 SDK 的 `inference.reasoningEffort`。
   *
   * `none` = 不思考（最快）；不写 = 不发送该字段，交给 provider 默认。
   */
  reasoning?: 'none' | 'minimal' | 'low' | 'medium' | 'high'
  /** 上下文窗口总容量，映射到 SDK 的 `maxContextWindowTokens` + `maxPromptTokens`。不写 = 交给 provider 默认。 */
  contextLength?: number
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
  /** 项目级默认执行层适配器；角色未单独声明 `harness` 时继承此值（缺省 `'copilot'`）。 */
  harness?: HarnessKind
  /**
   * 本项目**工人会话**允许使用的 MCP server 名。
   *
   * - `undefined` = 不限制（除 `data/harness.json` 的 `disabledMcpServers` 统一禁用外全开）
   * - `[]` = 本项目工人不用任何 MCP
   * - 名单内的才启用
   *
   * 包工头（`router` / `planner`）与记忆归纳（`memory`）的 MCP **恒为全禁**，与此无关。
   */
  workerMcpServers?: string[]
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
        (detail === 'notable' ? '（notable 已否决：会丢失各轮可见性）' : ''),
    )
  }
  return detail
}

/**
 * 校验 `workerMcpServers`。
 *
 * 未设返回 `undefined`（= 不限制）；空数组是显式值（= 全禁），必须保留。
 * 不做「名字是否真实存在」的校验：server 由 harness 发现，`project.json` 不该依赖它。
 */
function parseWorkerMcpServers(
  raw: unknown,
  configPath: string,
): string[] | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
    throw new Error(`"workerMcpServers" must be an array of strings in ${configPath}`)
  }
  return (raw as string[]).map((item) => item.trim()).filter(Boolean)
}

function parseHarnessKind(
  raw: unknown,
  field: string,
  configPath: string,
): HarnessKind | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (raw !== 'copilot' && raw !== 'zcode' && raw !== 'codex' && raw !== 'antigravity' && raw !== 'dsh') {
    throw new Error(`"${field}" must be copilot | zcode | codex | antigravity | dsh in ${configPath}`)
  }
  return raw
}

/** 解析项目下某角色生效的 harness（角色显式声明 > 项目级默认 > `'copilot'`）。 */
export function resolveRoleHarness(
  project: ProjectConfig,
  role: 'router' | 'planner' | 'worker' | 'memory',
): HarnessKind {
  return project.models[role]?.harness ?? project.harness ?? 'copilot'
}

/**
 * 角色指向的供应商若已从 `data/config.json providers` 删除，就地退化为「软件订阅」。
 *
 * 不退化的话 `resolve.ts readProvider` 会在建会话前直接抛 `invalid-options`，
 * 整个项目跑不起来 —— 用户删掉一个 BYOK 供应商时，期望的是回落到订阅而不是报废项目。
 *
 * 只改内存里传入的对象；写盘走 `persistProviderDegradation`。
 */
export function degradeInvalidProviders(
  projects: ProjectConfig[],
  providers: Record<string, unknown> | undefined,
): ProviderDegradation[] {
  const degraded: ProviderDegradation[] = []
  for (const project of projects) {
    for (const role of PROJECT_ROLE_NAMES) {
      const roleConfig = project.models?.[role]
      if (!roleConfig) continue
      const provider = typeof roleConfig.provider === 'string' ? roleConfig.provider.trim() : ''
      if (!provider || isSoftwareSubscriptionProvider(provider)) continue
      const harness = resolveRoleHarness(project, role)
      // Antigravity 只允许软件订阅（自定义模型在 Antigravity 内添加到订阅模型列表）：
      // 即使 data/config.json 里还留着同名 provider，也强制退化，绝不把用户 key 交给它。
      const forcedByHarness = harness === 'antigravity'
      if (!forcedByHarness && providers && Object.prototype.hasOwnProperty.call(providers, provider)) continue
      // copilot 的订阅有万能 auto（BYOK 模型名在订阅里不存在）；zcode / codex / antigravity 没有，
      // 保留原模型名，模型真不在订阅里时由执行层报「找不到这个模型」而不是编一个 auto 出来
      const model = harness === 'copilot' ? SUBSCRIPTION_FALLBACK_MODEL : roleConfig.model
      degraded.push({ projectId: project.id, role, provider, model })
      roleConfig.provider = SOFTWARE_SUBSCRIPTION_PROVIDER
      roleConfig.model = model
    }
  }
  return degraded
}

/**
 * 把退化结果写回 `project.json`（只改 `models.<role>.provider` / `model`，其余字段原样保留）。
 *
 * 故意用非原子写里的「临时文件 + rename」：与 `panel/projects.ts` 一致，避免半截文件。
 */
export async function persistProviderDegradation(
  projectId: string,
  changes: readonly { role: ProjectRoleName; provider: string; model: string }[],
  projectsDir: string = 'data/projects',
): Promise<void> {
  if (changes.length === 0) return
  const configPath = path.join(projectsDir, projectId, 'project.json')
  const raw = JSON.parse(
    (await fs.readFile(configPath, 'utf8')).replace(/^\uFEFF/, ''),
  ) as Record<string, unknown>
  const models =
    raw.models && typeof raw.models === 'object' && !Array.isArray(raw.models)
      ? (raw.models as Record<string, unknown>)
      : {}
  for (const change of changes) {
    const existing = models[change.role]
    const entry =
      existing && typeof existing === 'object' && !Array.isArray(existing)
        ? (existing as Record<string, unknown>)
        : {}
    entry.provider = change.provider
    entry.model = change.model
    models[change.role] = entry
  }
  raw.models = models
  const temp = `${configPath}.${randomBytes(4).toString('hex')}.tmp`
  await fs.writeFile(temp, `${JSON.stringify(raw, null, 2)}\n`, 'utf8')
  await fs.rename(temp, configPath)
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
    // 与 global.ts 保持一致：Windows 工具（PowerShell 5.1）会写出 UTF-8 BOM。
    parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as Partial<ProjectConfig>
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

  const projectHarness = parseHarnessKind(parsed.harness, 'harness', configPath)
  for (const role of ['router', 'planner', 'worker', 'memory'] as const) {
    parseHarnessKind(parsed.models[role]?.harness, `models.${role}.harness`, configPath)
  }

  const detail = parseOrchestrationDetail(parsed.orchestration, configPath)
  const workerMcpServers = parseWorkerMcpServers(parsed.workerMcpServers, configPath)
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
    ...(projectHarness ? { harness: projectHarness } : {}),
    ...(workerMcpServers === undefined ? {} : { workerMcpServers }),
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
    // 与 global.ts 保持一致：Windows 工具（PowerShell 5.1）会写出 UTF-8 BOM。
    parsed = JSON.parse((await fs.readFile(configPath, 'utf8')).replace(/^\uFEFF/, '')) as Record<
      string,
      unknown
    >
  } catch (error) {
    throw new Error(
      `Failed to read project config for "${projectId}" at ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }

  parsed.larkChatId = trimmed
  await fs.writeFile(configPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')
}
