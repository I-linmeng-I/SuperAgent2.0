/**
 * 面板的项目编辑与删除（读写 `data/projects/{id}/project.json`）。
 *
 * 边界：
 * - 只碰 `project.json` 这一个文件；**删除只删配置目录**，不动 `repoPath` 指向的仓库。
 * - 写盘后需重启进程生效（与设置页一致），本模块不重建通道、不重建运行时。
 * - `appSecret` 打码回显；提交空串或打码串视为「不改」。
 * - `models.<role>.provider` 可改（`软件订阅` 或 `config.json providers` 里的键）；
 *   切换只在无活跃任务时由面板层把关。
 * - `defaultProjectId` 指向的项目禁止删除（否则下次启动 `loadWorkspaceConfig` 直接失败）。
 */

import { promises as fs } from 'node:fs'
import { randomBytes } from 'node:crypto'
import path from 'node:path'

import { checkRepoReady, createGitRunner, type RepoCheckResult } from '../git/index.js'
import type { HarnessKind } from '../harness/types.js'
import { isProviderSupportedByZCode } from '../harness/zcode/options.js'
import { isProviderSupportedByCodex } from '../harness/codex/options.js'
import {
  DEFAULT_BROWSER_OPEN_MODE,
  DEFAULT_WEB_PORT,
  SOFTWARE_SUBSCRIPTION_PROVIDER,
  isSoftwareSubscriptionProvider,
} from '../config/defaults.js'
import { maskSecret } from './settings.js'

/** 支持的 harness 白名单 */
export const PANEL_HARNESSES: readonly HarnessKind[] = ['copilot', 'zcode', 'codex', 'antigravity', 'dsh']

/** Antigravity 只允许软件订阅：自定义模型在 Antigravity 内添加到订阅模型列表，不允许自带运营商 / API key。 */
export const ANTIGRAVITY_SUBSCRIPTION_ONLY_MESSAGE =
  `选择 Antigravity 时只能使用「${SOFTWARE_SUBSCRIPTION_PROVIDER}」：自定义模型请在 Antigravity 内添加到订阅模型列表，不支持配置运营商 / API key`

function asHarnessKind(value: unknown, fallback: HarnessKind): HarnessKind {
  if (value === 'copilot' || value === 'zcode' || value === 'codex' || value === 'antigravity' || value === 'dsh') {
    return value
  }
  return fallback
}

/** 四个角色，顺序与 `docs/framework.md` §4.1 一致 */
export const PANEL_ROLES = ['router', 'planner', 'worker', 'memory'] as const
export type PanelRole = (typeof PANEL_ROLES)[number]

export const ROLE_LABELS: Record<PanelRole, string> = {
  router: 'router',
  planner: 'planner',
  worker: 'worker',
  memory: 'memory',
}

/** 思考强度白名单（与 `config/project.ts` 的 `RoleConfig.reasoning` 一致） */
export const REASONING_LEVELS = ['none', 'minimal', 'low', 'medium', 'high'] as const
export type ReasoningLevel = (typeof REASONING_LEVELS)[number]

/** 错误分类，服务端据此映射 HTTP 状态码 */
export type ProjectEditErrorCode =
  | 'not_found'
  | 'invalid'
  | 'conflict'
  | 'forbidden'
  /** 仓库不可用（不是仓库 / 在别的仓库里 / base 分支不存在）；带 `fix` 命令 */
  | 'repo_invalid'

export class ProjectEditError extends Error {
  readonly code: ProjectEditErrorCode
  /** 可复制执行的修复命令（`repo_invalid` 时提供） */
  readonly fix?: string[]

  constructor(code: ProjectEditErrorCode, message: string, fix?: string[]) {
    super(message)
    this.name = 'ProjectEditError'
    this.code = code
    if (fix && fix.length > 0) this.fix = fix
  }
}

/** 仓库校验注入点（测试替掉真 git） */
export type RepoCheck = (input: {
  repoPath: string
  baseBranch: string
}) => Promise<RepoCheckResult>

export interface ProjectWriteOptions {
  /** 缺省用真 git；测试可注入 */
  checkRepo?: RepoCheck
}

export interface ProjectRoleEditView {
  /** 可选服务商；`软件订阅` 使用 harness 自带订阅，其余为 `config.json providers` 里的键 */
  provider: string
  model: string
  /** 该角色绑定的 harness（继承项目级默认，缺省 `'copilot'`） */
  harness: HarnessKind
  /** 空串 = 未设置 */
  reasoning: ReasoningLevel | ''
}

export interface ProjectRolePatch {
  /** 服务商；`软件订阅` 或 `config.json providers` 里的键 */
  provider?: string
  model?: string
  harness?: HarnessKind
  /** 空串或 `null` = 删除该项 */
  reasoning?: ReasoningLevel | '' | null
}

export interface ProjectEditView {
  id: string
  name: string
  repoPath: string
  baseBranch: string
  appId: string
  /** 打码后的密钥；无密钥时为空串 */
  appSecret: string
  hasSecret: boolean
  larkChatId?: string
  /** 项目级默认 harness（缺省 `'copilot'`） */
  harness: HarnessKind
  models: Record<PanelRole, ProjectRoleEditView>
  /**
   * 本项目工人的 MCP 白名单；`undefined` = 未设（不限制，除全局统一禁用外全开）。
   * 空数组是显式值（本项目工人不用任何 MCP）。
   */
  workerMcpServers?: string[]
  /** 是否 `defaultProjectId` 指向它（该项目的配置不可删除） */
  isDefault: boolean
  /** 可选 provider（来自 `data/config.json` 的 `providers` 键） */
  availableProviders: string[]
  /** 可选模型 id（来自 `data/config.json` 的顶层 `models[]`，已去重） */
  availableModels: string[]
  /** 已登记模型明细（按供应商区分，含各自显示名与上下文窗口） */
  modelEntries: PanelModelEntry[]
  /** 按 harness 过滤后的可选模型 id */
  availableModelsByHarness: Record<HarnessKind, string[]>
}

export interface ProjectEditPatch {
  name?: string
  repoPath?: string
  baseBranch?: string
  appId?: string
  /** 空串或打码回显 = 不改 */
  appSecret?: string
  /** 项目级默认 harness */
  harness?: HarnessKind
  /** `null` = 删除该项（回到「不限制」）；数组 = 显式白名单（空数组 = 全禁） */
  workerMcpServers?: string[] | null
  models?: Partial<Record<PanelRole, ProjectRolePatch>>
}

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function projectsDirOf(dataDir: string): string {
  return path.join(dataDir, 'projects')
}

function projectFileOf(dataDir: string, id: string): string {
  return path.join(projectsDirOf(dataDir), id, 'project.json')
}

/** 项目 id 只允许安全字符，避免 `../` 之类的路径穿越 */
function assertSafeProjectId(id: string): string {
  if (typeof id !== 'string' || !id.trim()) {
    throw new ProjectEditError('invalid', '项目 id 不能为空')
  }
  if (!/^[A-Za-z0-9._-]+$/.test(id) || id === '.' || id === '..') {
    throw new ProjectEditError('invalid', `项目 id "${id}" 含非法字符`)
  }
  return id
}

function assertNonEmpty(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new ProjectEditError('invalid', `${label} 不能为空`)
  }
  return value.trim()
}

/**
 * 仓库可用性硬校验。
 *
 * 不合格就拒绝写入 —— 因为后续建单靠 `git worktree add -B task/x <base>`，仓库
 * 不可用时任务会话能建起来但永远拿不到 worktree，用户只看到「开始拆解」然后没下文。
 * 这里挡住并给出可复制的修复命令。
 */
async function assertRepoReady(
  dataDir: string,
  input: { repoPath: string; baseBranch: string },
  options: ProjectWriteOptions,
): Promise<void> {
  const checkRepo: RepoCheck =
    options.checkRepo ??
    ((target) =>
      checkRepoReady(createGitRunner(), {
        repoPath: target.repoPath,
        baseBranch: target.baseBranch,
        // dataDir 一定存在，用它探 git 是否安装（repoPath 可能不存在）
        probeCwd: dataDir,
      }))
  const result = await checkRepo(input)
  if (result.ok) return
  throw new ProjectEditError(
    'repo_invalid',
    result.message ?? '仓库不可用',
    result.fix,
  )
}

async function readJsonFile(filePath: string, notFoundMessage: string): Promise<Record<string, unknown>> {
  let text: string
  try {
    text = await fs.readFile(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new ProjectEditError('not_found', notFoundMessage)
    }
    throw new Error(
      `Failed to read ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  try {
    const parsed = JSON.parse(text) as unknown
    if (!isRecord(parsed)) throw new ProjectEditError('invalid', `${filePath} 顶层不是对象`)
    return parsed
  } catch (error) {
    if (error instanceof ProjectEditError) throw error
    throw new ProjectEditError(
      'invalid',
      `Invalid JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

async function writeJsonAtomic(filePath: string, value: Record<string, unknown>): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const temp = `${filePath}.${randomBytes(4).toString('hex')}.tmp`
  await fs.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await fs.rename(temp, filePath)
}

// ---------------------------------------------------------------------------
// config.json 上下文（默认可选 provider / model）
// ---------------------------------------------------------------------------

async function readGlobalContext(
  dataDir: string,
): Promise<{
  defaultProjectId?: string
  availableProviders: string[]
  availableModels: string[]
  modelEntries: PanelModelEntry[]
  availableModelsByHarness: Record<HarnessKind, string[]>
}> {
  let root: Record<string, unknown> = {}
  try {
    root = await readJsonFile(path.join(dataDir, 'config.json'), 'config.json 不存在')
  } catch (error) {
    // 全局配置读不到不该让编辑弹层打不开：退回空上下文
    if (!(error instanceof ProjectEditError)) throw error
    root = {}
  }

  const providersObj = isRecord(root.providers) ? root.providers : {}
  // 「软件订阅」是内建项，始终排在最前，且不要求写进 config.json
  const availableProviders = [
    SOFTWARE_SUBSCRIPTION_PROVIDER,
    ...Object.keys(providersObj).filter(isProviderName),
  ]
  const modelEntries: PanelModelEntry[] = []
  if (Array.isArray(root.models)) {
    for (const item of root.models) {
      if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim()) continue
      const id = item.id.trim()
      const provider =
        typeof item.provider === 'string' && item.provider.trim()
          ? item.provider.trim()
          : (availableProviders[0] ?? '')
      const entry: PanelModelEntry = {
        id,
        provider,
        ...(typeof item.displayName === 'string' && item.displayName.trim()
          ? { displayName: item.displayName.trim() }
          : {}),
        ...(typeof item.contextLength === 'number' ? { contextLength: item.contextLength } : {}),
      }
      modelEntries.push(entry)
    }
  }

  const availableModels = [...new Set(modelEntries.map((entry) => entry.id))]
  const typedModels = modelEntries
    .filter((entry) => !isSoftwareSubscriptionProvider(entry.provider))
    .map((entry) => {
      const providerRaw = providersObj[entry.provider]
      const providerType =
        isRecord(providerRaw) && typeof providerRaw.type === 'string'
          ? providerRaw.type
          : undefined
      return { id: entry.id, providerType }
    })
  const zcodeModels = [
    ...new Set(
      typedModels.filter((model) => isProviderSupportedByZCode(model.providerType)).map((m) => m.id),
    ),
  ]
  const codexModels = [
    ...new Set(
      typedModels.filter((model) => isProviderSupportedByCodex(model.providerType)).map((m) => m.id),
    ),
  ]

  const defaultProjectId =
    typeof root.defaultProjectId === 'string' && root.defaultProjectId.trim()
      ? root.defaultProjectId.trim()
      : undefined

  return {
    ...(defaultProjectId ? { defaultProjectId } : {}),
    availableProviders,
    availableModels,
    modelEntries,
    availableModelsByHarness: {
      copilot: [...availableModels],
      zcode: zcodeModels,
      codex: codexModels,
      // Antigravity 只走软件订阅（模型按 `agy models` 动态拉取），没有 BYOK 登记模型
      antigravity: [],
      dsh: typedModels.filter(model => !model.providerType || model.providerType === 'openai').map(model => model.id),
    },
  }
}

/** 可选服务商名去重小工具：保留内建的「软件订阅」只出现一次 */
function isProviderName(name: string): boolean {
  return name.trim() !== '' && !isSoftwareSubscriptionProvider(name)
}

/** 一条已登记的模型：同一个 id 可以在不同供应商各有一行（各自的显示名与上下文窗口） */
export interface PanelModelEntry {
  id: string
  provider: string
  /** 该供应商下的显示名；缺省显示 id */
  displayName?: string
  contextLength?: number
}

/**
 * 首个项目自动成为默认项目。
 *
 * `defaultProjectId` 为空时进程只进引导模式（`loadGlobalConfig` 直接拒绝），用户还得
 * 再去设置页手动选一次 —— 而首个项目根本没有别的候选。只在为空时写；已有值（哪怕
 * 指向不存在的项目）交给人处理，不在这里偷偷改别人的配置。
 */
async function adoptAsDefaultWhenUnset(dataDir: string, id: string): Promise<void> {
  const configPath = path.join(dataDir, 'config.json')
  let root: Record<string, unknown>
  try {
    root = await readJsonFile(configPath, 'config.json 不存在')
  } catch (error) {
    if (!(error instanceof ProjectEditError) || error.code !== 'not_found') throw error
    // 允许纯「软件订阅」从零起步：没有 config.json 时补最小骨架，否则重启仍进不了正常模式
    await writeJsonAtomic(configPath, {
      web: { port: DEFAULT_WEB_PORT, openBrowser: DEFAULT_BROWSER_OPEN_MODE },
      defaultProjectId: id,
    })
    return
  }
  const current = typeof root.defaultProjectId === 'string' ? root.defaultProjectId.trim() : ''
  if (current) return
  await writeJsonAtomic(configPath, { ...root, defaultProjectId: id })
}

/** 跨项目查找某个字段等于给定值的项目（`appId` 唯一 / 项目名称不重名都用它） */
async function findProjectByField(
  dataDir: string,
  field: 'appId' | 'name',
  value: string,
  exceptId: string,
): Promise<string | undefined> {
  let entries
  try {
    entries = await fs.readdir(projectsDirOf(dataDir), { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === exceptId) continue
    try {
      const raw = JSON.parse(
        await fs.readFile(path.join(projectsDirOf(dataDir), entry.name, 'project.json'), 'utf8'),
      ) as unknown
      if (!isRecord(raw)) continue
      const candidate = raw[field]
      if (typeof candidate === 'string' && candidate.trim() === value) return entry.name
    } catch {
      continue
    }
  }
  return undefined
}

/** 跨项目检查 `appId` 唯一（`loadWorkspaceConfig` 启动时会强制这一条） */
export async function findProjectUsingAppId(
  dataDir: string,
  appId: string,
  exceptId: string,
): Promise<string | undefined> {
  return findProjectByField(dataDir, 'appId', appId, exceptId)
}

/** 跨项目检查项目**名称**不重名（同名两个项目在飞书里认不出谁是谁） */
export async function findProjectUsingName(
  dataDir: string,
  name: string,
  exceptId: string,
): Promise<string | undefined> {
  return findProjectByField(dataDir, 'name', name, exceptId)
}

// ---------------------------------------------------------------------------
// 读
// ---------------------------------------------------------------------------

function normalizeHarness(value: unknown, fallback: HarnessKind = 'copilot'): HarnessKind {
  if (value === undefined || value === null || value === '') return fallback
  if (value !== 'copilot' && value !== 'zcode' && value !== 'codex' && value !== 'antigravity' && value !== 'dsh') {
    throw new ProjectEditError('invalid', `harness 只能是 ${PANEL_HARNESSES.join(' / ')}`)
  }
  return value
}

/**
 * 读项目绑定的飞书凭据（原文）。只给服务端内部（引导权限预检）用，不经过面板视图，
 * 因此不会被 `maskSecret` 打码、也不会出现在任何响应里。
 */
export async function readProjectCredentials(
  dataDir: string,
  projectId: string,
): Promise<{ appId: string; appSecret: string } | undefined> {
  let raw: Record<string, unknown>
  try {
    const id = assertSafeProjectId(projectId)
    raw = await readJsonFile(projectFileOf(dataDir, id), `项目 "${id}" 不存在`)
  } catch {
    return undefined
  }
  const appId = typeof raw.appId === 'string' ? raw.appId.trim() : ''
  const appSecret = typeof raw.appSecret === 'string' ? raw.appSecret.trim() : ''
  if (!appId || !appSecret) return undefined
  return { appId, appSecret }
}

export async function readProjectEditView(dataDir: string, projectId: string): Promise<ProjectEditView> {
  const id = assertSafeProjectId(projectId)
  const raw = await readJsonFile(projectFileOf(dataDir, id), `项目 "${id}" 不存在`)
  const context = await readGlobalContext(dataDir)

  const projectHarness: HarnessKind = asHarnessKind(raw.harness, 'copilot')

  const modelsRaw = isRecord(raw.models) ? raw.models : {}
  const models = {} as Record<PanelRole, ProjectRoleEditView>
  for (const role of PANEL_ROLES) {
    const entry = isRecord(modelsRaw[role]) ? modelsRaw[role] : {}
    const reasoning = typeof entry.reasoning === 'string' ? entry.reasoning : ''
    const roleHarness: HarnessKind = asHarnessKind(entry.harness, projectHarness)
    models[role] = {
      // Antigravity 只允许软件订阅：历史/手改文件里的 BYOK provider 在视图层即按软件订阅呈现
      provider:
        roleHarness === 'antigravity'
          ? SOFTWARE_SUBSCRIPTION_PROVIDER
          : typeof entry.provider === 'string'
            ? entry.provider
            : '',
      model: typeof entry.model === 'string' ? entry.model : '',
      harness: roleHarness,
      reasoning: (REASONING_LEVELS as readonly string[]).includes(reasoning)
        ? (reasoning as ReasoningLevel)
        : '',
    }
  }

  const secret = typeof raw.appSecret === 'string' ? raw.appSecret : ''

  return {
    id,
    name: typeof raw.name === 'string' ? raw.name : id,
    repoPath: typeof raw.repoPath === 'string' ? raw.repoPath : '',
    baseBranch: typeof raw.baseBranch === 'string' ? raw.baseBranch : '',
    appId: typeof raw.appId === 'string' ? raw.appId : '',
    appSecret: maskSecret(secret),
    hasSecret: secret.length > 0,
    ...(typeof raw.larkChatId === 'string' && raw.larkChatId.trim()
      ? { larkChatId: raw.larkChatId.trim() }
      : {}),
    harness: projectHarness,
    models,
    ...(readWorkerMcpServers(raw.workerMcpServers) === undefined
      ? {}
      : { workerMcpServers: readWorkerMcpServers(raw.workerMcpServers)! }),
    isDefault: context.defaultProjectId === id,
    availableProviders: context.availableProviders,
    availableModels: context.availableModels,
    modelEntries: context.modelEntries,
    availableModelsByHarness: context.availableModelsByHarness,
  }
}

// ---------------------------------------------------------------------------
// 写
// ---------------------------------------------------------------------------

/** 提交值是否其实是打码回显（= 用户没改这一项） */
function isMaskedEcho(submitted: unknown, current: unknown): boolean {
  return (
    typeof submitted === 'string' &&
    typeof current === 'string' &&
    current.length > 0 &&
    submitted === maskSecret(current)
  )
}

/** 读 `workerMcpServers`：未设（含非法值）返回 `undefined`，空数组原样保留 */
function readWorkerMcpServers(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  if (raw.some((item) => typeof item !== 'string')) return undefined
  return (raw as string[]).map((item) => item.trim()).filter(Boolean)
}

function normalizeReasoning(value: unknown): ReasoningLevel | null {
  if (value === undefined) return null
  if (value === null || value === '') return null
  if (typeof value !== 'string' || !(REASONING_LEVELS as readonly string[]).includes(value)) {
    throw new ProjectEditError(
      'invalid',
      `思考强度只能是 ${REASONING_LEVELS.join(' / ')} 或留空`,
    )
  }
  return value as ReasoningLevel
}

export async function saveProjectEdit(
  dataDir: string,
  projectId: string,
  patch: ProjectEditPatch,
  options: ProjectWriteOptions = {},
): Promise<ProjectEditView> {
  const id = assertSafeProjectId(projectId)
  const filePath = projectFileOf(dataDir, id)
  const raw = await readJsonFile(filePath, `项目 "${id}" 不存在`)

  const prevRepoPath = typeof raw.repoPath === 'string' ? raw.repoPath.trim() : ''
  const prevBaseBranch = typeof raw.baseBranch === 'string' ? raw.baseBranch.trim() : ''
  let nextRepoPath = prevRepoPath
  let nextBaseBranch = prevBaseBranch

  if (patch.name !== undefined) {
    const name = assertNonEmpty(patch.name, '项目名称')
    const nameClash = await findProjectUsingName(dataDir, name, id)
    if (nameClash) {
      throw new ProjectEditError('conflict', `项目名称「${name}」已被项目「${nameClash}」使用，换一个吧`)
    }
    raw.name = name
  }
  if (patch.repoPath !== undefined) {
    nextRepoPath = assertNonEmpty(patch.repoPath, '仓库路径')
    raw.repoPath = nextRepoPath
  }
  if (patch.baseBranch !== undefined) {
    nextBaseBranch = assertNonEmpty(patch.baseBranch, 'base 分支')
    raw.baseBranch = nextBaseBranch
  }

  if (patch.appId !== undefined) {
    const appId = assertNonEmpty(patch.appId, '机器人 appId')
    const clash = await findProjectUsingAppId(dataDir, appId, id)
    if (clash) {
      throw new ProjectEditError('conflict', `appId "${appId}" 已被项目 "${clash}" 使用`)
    }
    raw.appId = appId
  }

  if (patch.appSecret !== undefined) {
    const submitted = typeof patch.appSecret === 'string' ? patch.appSecret.trim() : ''
    const current = typeof raw.appSecret === 'string' ? raw.appSecret : ''
    // 空串 = 不改（不删密钥，避免误清空导致重启后连不上）
    if (submitted && !isMaskedEcho(submitted, current)) {
      raw.appSecret = submitted
    }
  }

  if (patch.workerMcpServers !== undefined) {
    if (patch.workerMcpServers === null) {
      delete raw.workerMcpServers
    } else if (!Array.isArray(patch.workerMcpServers)) {
      throw new ProjectEditError('invalid', 'workerMcpServers 必须是字符串数组或 null')
    } else if (patch.workerMcpServers.some((item) => typeof item !== 'string')) {
      throw new ProjectEditError('invalid', 'workerMcpServers 必须是字符串数组或 null')
    } else {
      raw.workerMcpServers = (patch.workerMcpServers as string[])
        .map((item) => item.trim())
        .filter(Boolean)
    }
  }

  if (patch.harness !== undefined) {
    const nextHarness = normalizeHarness(patch.harness)
    raw.harness = nextHarness
    if (isRecord(raw.models)) {
      const nextModels: Record<string, unknown> = { ...raw.models }
      for (const role of PANEL_ROLES) {
        const entry = nextModels[role]
        if (!isRecord(entry)) continue
        if (nextHarness === 'antigravity') {
          // 切到 Antigravity：BYOK provider 全部强制落回「软件订阅」，原 BYOK 模型清空让用户重选
          const prevProvider = typeof entry.provider === 'string' ? entry.provider : ''
          nextModels[role] = {
            ...entry,
            harness: nextHarness,
            provider: SOFTWARE_SUBSCRIPTION_PROVIDER,
            ...(isSoftwareSubscriptionProvider(prevProvider) ? {} : { model: '' }),
          }
        } else {
          nextModels[role] = { ...entry, harness: nextHarness }
        }
      }
      raw.models = nextModels
    }
  }

  if (patch.models !== undefined) {
    if (!isRecord(patch.models)) {
      throw new ProjectEditError('invalid', 'models 必须是对象')
    }
    const current = isRecord(raw.models) ? raw.models : {}
    const projectHarness: HarnessKind = asHarnessKind(raw.harness, 'copilot')
    const needsProviderContext = PANEL_ROLES.some((role) => {
      const rolePatch = (patch.models as Record<string, unknown>)[role]
      return isRecord(rolePatch) && rolePatch.provider !== undefined
    })
    const providerContext = needsProviderContext ? await readGlobalContext(dataDir) : undefined
    for (const role of PANEL_ROLES) {
      const rolePatch = (patch.models as Record<string, unknown>)[role]
      if (rolePatch === undefined) continue
      if (!isRecord(rolePatch)) {
        throw new ProjectEditError('invalid', `models.${role} 必须是对象`)
      }
      const entry = isRecord(current[role]) ? { ...current[role] } : {}

      if (rolePatch.harness !== undefined) {
        entry.harness = normalizeHarness(rolePatch.harness)
      }
      const effectiveHarness: HarnessKind = asHarnessKind(entry.harness, projectHarness)

      if (rolePatch.provider !== undefined) {
        const provider = assertNonEmpty(rolePatch.provider, `models.${role}.provider`)
        if (effectiveHarness === 'antigravity' && !isSoftwareSubscriptionProvider(provider)) {
          throw new ProjectEditError('invalid', ANTIGRAVITY_SUBSCRIPTION_ONLY_MESSAGE)
        }
        const unchanged = typeof entry.provider === 'string' && entry.provider === provider
        if (!unchanged && !providerContext?.availableProviders.includes(provider)) {
          throw new ProjectEditError(
            'invalid',
            `models.${role}.provider "${provider}" 不在可选服务商中（可先到设置页添加，或选「${SOFTWARE_SUBSCRIPTION_PROVIDER}」）`,
          )
        }
        entry.provider = provider
      }

      if (effectiveHarness === 'dsh' && isSoftwareSubscriptionProvider(String(entry.provider))) {
        throw new ProjectEditError('invalid', 'DSH 需要自定义服务商')
      }
      if (effectiveHarness === 'antigravity') {
        // 切到 Antigravity / 历史残留 BYOK provider：一律落回软件订阅（不保留用户运营商 / API key 指向）
        entry.provider = SOFTWARE_SUBSCRIPTION_PROVIDER
      }

      if (rolePatch.model !== undefined) {
        entry.model = assertNonEmpty(rolePatch.model, `models.${role}.model`)
      }

      if (rolePatch.reasoning !== undefined) {
        const reasoning = normalizeReasoning(rolePatch.reasoning)
        if (reasoning === null) delete entry.reasoning
        else entry.reasoning = reasoning
      }

      current[role] = entry
    }
    raw.models = current
  }

  // 只在仓库绑定真的发生变化时校验：改 appSecret / 模型时不该因为仓库临时不可用
  // （外接盘没插、路径挪了）而连带写不进去。校验也放在写盘前、廉价校��之后。
  if (nextRepoPath !== prevRepoPath || nextBaseBranch !== prevBaseBranch) {
    await assertRepoReady(dataDir, { repoPath: nextRepoPath, baseBranch: nextBaseBranch }, options)
  }

  await writeJsonAtomic(filePath, raw)
  return readProjectEditView(dataDir, id)
}

// ---------------------------------------------------------------------------
// 新建项目（绑定已有仓库）
// ---------------------------------------------------------------------------

export interface ProjectRoleCreateInput {
  /** 服务商：`软件订阅` 或已登记的 provider；缺省按模型登记表/软件订阅解析 */
  provider?: string
  /** 缺省时用表内对应 provider 的首个模型；软件订阅缺省 `auto` */
  model?: string
  /** 该角色使用的 harness；缺省继承项目级 harness（默认 `'copilot'`） */
  harness?: HarnessKind
  /** 空串或 `null` = 不设置 */
  reasoning?: ReasoningLevel | '' | null
}

export interface ProjectCreateInput {
  id: string
  name: string
  /**
   * 被接管仓库的绝对路径。
   *
   * 创建时**硬校验**：必须是存在的 git 仓库根目录、`baseBranch` 能解析成提交；
   * 不合格直接拒绝（错误码 `repo_invalid`，附修复命令）。
   */
  repoPath: string
  baseBranch: string
  appId: string
  appSecret: string
  /** 项目级默认 harness（缺省 `'copilot'`） */
  harness?: HarnessKind
  /** 工人 MCP 白名单；未设 = 不限制，`[]` = 全禁 */
  workerMcpServers?: string[]
  models?: Partial<Record<PanelRole, ProjectRoleCreateInput>>
}

/** 新建项目表单需要的前置上下文（来自 `data/config.json`） */
export interface ProjectCreateDefaults {
  availableProviders: string[]
  /** 已登记模型 id（已去重） */
  availableModels: string[]
  /** 按 harness 过滤后的可选模型 id */
  availableModelsByHarness: Record<HarnessKind, string[]>
  /** 已登记模型明细（按供应商区分，含各自显示名与上下文窗口） */
  modelEntries: PanelModelEntry[]
}

async function readModelRegistry(
  dataDir: string,
): Promise<{
  providers: string[]
  models: Array<{ id: string; provider: string; providerType?: string; displayName?: string }>
}> {
  let root: Record<string, unknown> = {}
  try {
    root = await readJsonFile(path.join(dataDir, 'config.json'), 'config.json 不存在')
  } catch {
    root = {}
  }

  const providersObj = isRecord(root.providers) ? root.providers : {}
  const providers = Object.keys(providersObj)
  const models: Array<{ id: string; provider: string; providerType?: string; displayName?: string }> = []
  if (Array.isArray(root.models)) {
    for (const item of root.models) {
      if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim()) continue
      const provider =
        typeof item.provider === 'string' && item.provider.trim()
          ? item.provider.trim()
          : (providers[0] ?? '')
      const providerRaw = providersObj[provider]
      const providerType =
        isRecord(providerRaw) && typeof providerRaw.type === 'string'
          ? providerRaw.type
          : undefined
      models.push({
        id: item.id.trim(),
        provider,
        ...(providerType ? { providerType } : {}),
        ...(typeof item.displayName === 'string' && item.displayName.trim()
          ? { displayName: item.displayName.trim() }
          : {}),
      })
    }
  }
  return { providers, models }
}

export async function readProjectCreateDefaults(dataDir: string): Promise<ProjectCreateDefaults> {
  const registry = await readModelRegistry(dataDir)
  const all = [...new Set(registry.models.map((model) => model.id))]
  const zcode = [
    ...new Set(
      registry.models
        .filter((model) => isProviderSupportedByZCode(model.providerType))
        .map((model) => model.id),
    ),
  ]
  const codex = [
    ...new Set(
      registry.models
        .filter((model) => isProviderSupportedByCodex(model.providerType))
        .map((model) => model.id),
    ),
  ]
  return {
    availableProviders: [
      SOFTWARE_SUBSCRIPTION_PROVIDER,
      ...registry.providers.filter(isProviderName),
    ],
    availableModels: all,
    availableModelsByHarness: { copilot: all, zcode, codex, antigravity: [], dsh: registry.models.filter(model => !model.providerType || model.providerType === 'openai').map(model => model.id) },
    modelEntries: registry.models.map((model) => ({
      id: model.id,
      provider: model.provider,
      ...(model.displayName ? { displayName: model.displayName } : {}),
    })),
  }
}

/**
 * 新建项目配置：写 `data/projects/{id}/project.json`。
 *
 * 与编辑一致，写盘后需重启进程生效；本函数不建目录以外的任何副作用。
 */
export async function createProjectConfig(
  dataDir: string,
  input: ProjectCreateInput,
  options: ProjectWriteOptions = {},
): Promise<ProjectEditView> {
  if (!isRecord(input)) {
    throw new ProjectEditError('invalid', '请求体必须是对象')
  }
  const id = assertSafeProjectId(input.id)
  const filePath = projectFileOf(dataDir, id)
  try {
    await fs.access(filePath)
    throw new ProjectEditError('conflict', `项目 "${id}" 已存在`)
  } catch (error) {
    if (error instanceof ProjectEditError) throw error
  }

  const name = assertNonEmpty(input.name, '项目名称')
  const repoPath = assertNonEmpty(input.repoPath, '仓库路径')
  const baseBranch = assertNonEmpty(input.baseBranch, 'base 分支')
  const appId = assertNonEmpty(input.appId, '机器人 appId')
  const appSecret = assertNonEmpty(input.appSecret, '机器人 appSecret')

  const clash = await findProjectUsingAppId(dataDir, appId, id)
  if (clash) {
    throw new ProjectEditError('conflict', `appId "${appId}" 已被项目 "${clash}" 使用`)
  }

  const nameClash = await findProjectUsingName(dataDir, name, id)
  if (nameClash) {
    throw new ProjectEditError('conflict', `项目名称「${name}」已被项目「${nameClash}」使用，换一个吧`)
  }

  const registry = await readModelRegistry(dataDir)
  const fallback = registry.models[0]
  // 没有 BYOK 登记表也能建项目：默认走内建「软件订阅」
  const fallbackProvider = fallback?.provider ?? SOFTWARE_SUBSCRIPTION_PROVIDER

  const projectHarness = normalizeHarness(input.harness, 'copilot')
  // zcode / codex 没有 auto：没有登记模型时留空，交给下面按角色报错
  const fallbackModel = fallback?.id ?? (projectHarness === 'copilot' ? 'auto' : '')
  const models: Record<string, unknown> = {}
  for (const role of PANEL_ROLES) {
    const desired = isRecord(input.models) ? (input.models as Record<string, unknown>)[role] : undefined
    const entry = isRecord(desired) ? desired : {}
    const desiredProvider =
      typeof entry.provider === 'string' && entry.provider.trim() ? entry.provider.trim() : undefined
    const desiredModel =
      typeof entry.model === 'string' && entry.model.trim() ? entry.model.trim() : undefined

    const roleHarness = normalizeHarness(entry.harness, projectHarness)
    let provider: string
    let modelId: string
    if (roleHarness === 'antigravity') {
      if (desiredProvider !== undefined && !isSoftwareSubscriptionProvider(desiredProvider)) {
        throw new ProjectEditError('invalid', ANTIGRAVITY_SUBSCRIPTION_ONLY_MESSAGE)
      }
      provider = SOFTWARE_SUBSCRIPTION_PROVIDER
      modelId = desiredModel ?? ''
    } else if (desiredProvider !== undefined) {
      provider = desiredProvider
      if (isSoftwareSubscriptionProvider(provider)) {
        modelId = desiredModel ?? (roleHarness === 'copilot' ? 'auto' : '')
      } else {
        if (!registry.providers.includes(provider)) {
          throw new ProjectEditError(
            'invalid',
            `服务商 "${provider}" 未在 data/config.json 的 providers 登记`,
          )
        }
        const registered = registry.models.find(
          (model) => model.provider === provider && (desiredModel === undefined || model.id === desiredModel),
        )
        if (!registered) {
          throw new ProjectEditError(
            'invalid',
            `模型 "${desiredModel ?? '（未指定）'}" 未在服务商 "${provider}" 的 models[] 登记`,
          )
        }
        modelId = registered.id
      }
    } else if (desiredModel !== undefined) {
      const registered = registry.models.find((model) => model.id === desiredModel)
      if (!registered) {
        throw new ProjectEditError(
          'invalid',
          `模型 "${desiredModel}" 未在 data/config.json 的 models[] 登记；若使用软件订阅，请同时选择「${SOFTWARE_SUBSCRIPTION_PROVIDER}」服务商`,
        )
      }
      provider = registered.provider
      modelId = registered.id
    } else {
      provider = fallbackProvider
      modelId = fallbackModel
    }

    if (roleHarness === 'dsh' && isSoftwareSubscriptionProvider(provider)) {
      throw new ProjectEditError('invalid', 'DSH 需要自定义服务商')
    }
    if (!modelId || (modelId === 'auto' && roleHarness !== 'copilot')) {
      throw new ProjectEditError(
        'invalid',
        roleHarness === 'antigravity'
          ? `角色 "${role}" 没有可用模型：请先在 Antigravity 内添加模型并登录，再选择具体模型`
          : `角色 "${role}" 没有可用的模型：${roleHarness} 不支持 auto，请选一个具体模型（订阅模型读不到时先登录 ${roleHarness} 再重试）`,
      )
    }

    const roleConfig: Record<string, unknown> = {
      provider,
      model: modelId,
      harness: roleHarness,
      tools: [],
    }
    const reasoning = normalizeReasoning(entry.reasoning)
    if (reasoning) roleConfig.reasoning = reasoning
    models[role] = roleConfig
  }

  // 仓库硬校验放在最后：先报配置错（用户自己能改），再报外部依赖错。
  // 不合格就拒绝创建，不留下一个跑不起来、只能重启救的项目配置。
  await assertRepoReady(dataDir, { repoPath, baseBranch }, options)

  await writeJsonAtomic(filePath, {
    id,
    name,
    repoPath,
    baseBranch,
    appId,
    appSecret,
    harness: projectHarness,
    ...(Array.isArray(input.workerMcpServers)
      ? {
          workerMcpServers: input.workerMcpServers
            .filter((item): item is string => typeof item === 'string')
            .map((item) => item.trim())
            .filter(Boolean),
        }
      : {}),
    models,
  })
  // 首个项目顺手补上默认项目：否则用户建完还得去设置页再选一次，否则重启仍是引导模式
  await adoptAsDefaultWhenUnset(dataDir, id)
  return readProjectEditView(dataDir, id)
}

/** 切换项目绑定的 harness（更新顶层 `harness` 及四角色 `models.<role>.harness`）。 */
export async function switchProjectHarnessConfig(
  dataDir: string,
  projectId: string,
  harness: HarnessKind,
): Promise<ProjectEditView> {
  const id = assertSafeProjectId(projectId)
  const next = normalizeHarness(harness)
  const filePath = projectFileOf(dataDir, id)
  const raw = await readJsonFile(filePath, `项目 "${id}" 不存在`)

  raw.harness = next
  const current = isRecord(raw.models) ? { ...raw.models } : {}
  for (const role of PANEL_ROLES) {
    if (isRecord(current[role])) {
      // 切到 Antigravity：只允许软件订阅（不带运营商 / API key）；原 BYOK 模型不属于订阅列表，清空让用户重选
      const prevProvider = typeof current[role].provider === 'string' ? current[role].provider : ''
      const keepModel = isSoftwareSubscriptionProvider(prevProvider)
      current[role] = {
        ...current[role],
        harness: next,
        ...(next === 'antigravity'
          ? { provider: SOFTWARE_SUBSCRIPTION_PROVIDER, ...(keepModel ? {} : { model: '' }) }
          : {}),
      }
    }
  }
  raw.models = current

  await writeJsonAtomic(filePath, raw)
  return readProjectEditView(dataDir, id)
}

/**
 * 删除项目：只删 `data/projects/{id}` 整个配置目录。
 *
 * 拒绝两种情况：
 * 1. 该项目是 `defaultProjectId`（删了下次启动直接失败）；
 * 2. 项目不存在。
 *
 * `repoPath` 指向的仓库目录**不动**。
 */
export async function deleteProjectConfig(dataDir: string, projectId: string): Promise<void> {
  const id = assertSafeProjectId(projectId)
  const dir = path.join(projectsDirOf(dataDir), id)

  try {
    await fs.access(path.join(dir, 'project.json'))
  } catch {
    throw new ProjectEditError('not_found', `项目 "${id}" 不存在`)
  }

  const context = await readGlobalContext(dataDir)
  if (context.defaultProjectId === id) {
    throw new ProjectEditError(
      'forbidden',
      `项目 "${id}" 是 defaultProjectId，请先在设置页把默认项目改到别处再删除`,
    )
  }

  await fs.rm(dir, { recursive: true, force: true })
}
