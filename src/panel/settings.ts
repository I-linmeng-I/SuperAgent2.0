/**
 * 面板设置页的读写层（`docs/framework.md` §4.6）。
 *
 * 三件事：
 * 1. **字段描述**：`SETTINGS_SECTIONS` 是设置页的唯一结构来源，前端据此渲染左列分组与右列条目。
 * 2. **读**：把五个文件投影成「节 → 字段 → 当前值 / 默认值」，密钥打码。
 * 3. **写**：按点号路径增量合并原始 JSON（保留未知字段）、校验、原子写盘（tmp + rename）。
 *
 * 边界：只改配置文件，不做任何业务动作；`data/config.json`（服务商/模型）由入口热重载生效，其余模块参数仍须重启进程。
 */

import { promises as fs } from 'node:fs'
import { randomBytes } from 'node:crypto'
import path from 'node:path'

import {
  BROWSER_OPEN_MODES,
  DEFAULT_BROWSER_OPEN_MODE,
  DEFAULT_HARNESS_CONFIG,
  DEFAULT_LARK_CONFIG,
  DEFAULT_MEMORY_CONFIG,
  DEFAULT_ORCHESTRATION_CONFIG,
  DEFAULT_WEB_PORT,
  MODULE_CONFIG_FILES,
  SOFTWARE_SUBSCRIPTION_PROVIDER,
  isSoftwareSubscriptionProvider,
  type ModuleConfigName,
} from '../config/defaults.js'
import {
  normalizeHarnessConfig,
  normalizeLarkConfig,
  normalizeMemoryConfig,
  normalizeOrchestrationConfig,
} from '../config/modules.js'

/** 设置项归属的文件 */
export type SettingsFile = 'config' | ModuleConfigName

export interface SettingsFieldDef {
  /** 相对所属文件的点号路径，如 `web.port` / `worker.watchdog.maxToolCalls` */
  path: string
  label: string
  /**
   * `project` = 下拉选择 `data/projects` 下的项目 id，选项由 `readSettings` 的
   * `projects` 字段给出（前端不写死）。
   */
  kind: 'int' | 'string' | 'secret' | 'enum' | 'stringList' | 'project' | 'mcpServers'
  min?: number
  max?: number
  options?: readonly string[]
  /** 单位或范围说明 */
  unit?: string
  hint?: string
}

export interface SettingsSectionDef {
  id: string
  label: string
  file: SettingsFile
  /** 该节字段在文件里的对象前缀；缺省空（字段 path 自带宽窄） */
  prefix?: string
  fields: SettingsFieldDef[]
}

/** 服务商协议类型白名单 */
export const PROVIDER_TYPES = ['openai', 'azure', 'anthropic', 'google'] as const

export const SETTINGS_SECTIONS: readonly SettingsSectionDef[] = [
  {
    id: 'global',
    label: '全局',
    file: 'config',
    fields: [
      { path: 'web.port', label: '面板端口', kind: 'int', min: 1, max: 65535 },
      { path: 'defaultProjectId', label: '默认项目 id', kind: 'project' },
      {
        path: 'web.openBrowser',
        label: '启动时打开面板',
        kind: 'enum',
        options: BROWSER_OPEN_MODES,
        hint: 'bootstrap = 仅首次初始化时打开；always = 每次启动都打开；never = 只打印 URL',
      },
      {
        path: 'update.manifestUrl',
        label: '更新清单地址',
        kind: 'string',
        hint: '你服务器上 latest.json 的完整地址（http/https）。留空 = 关闭更新检测，面板不显示更新按钮。见 docs/update.md',
      },
    ],
  },
  {
    id: 'memory',
    label: '记忆',
    file: 'memory',
    fields: [
      {
        path: 'projectMemorySoftLimit',
        label: '项目记忆软上限',
        kind: 'int',
        min: 1,
        max: 10_000,
        unit: '条',
      },
      {
        path: 'userPreferencesSoftLimit',
        label: '全局偏好软上限',
        kind: 'int',
        min: 1,
        max: 10_000,
        unit: '条',
      },
      {
        path: 'auditorIdentitySoftLimit',
        label: '审计自省软上限',
        kind: 'int',
        min: 1,
        max: 10_000,
        unit: '条',
      },
      { path: 'maxAddsPerCall', label: '单次新增条目上限', kind: 'int', min: 1, max: 100, unit: '条' },
      { path: 'maxTurnsPerBatch', label: '归纳批大小', kind: 'int', min: 1, max: 1_000, unit: '轮' },
      { path: 'maxTurnChars', label: '单轮文本截断', kind: 'int', min: 64, max: 100_000, unit: '字符' },
      {
        path: 'maxLlmCallsPerUpdate',
        label: '单次更新 LLM 调用上限',
        kind: 'int',
        min: 1,
        max: 1_000,
        unit: '次',
      },
      {
        path: 'sqliteBusyTimeoutMs',
        label: 'SQLite 等待',
        kind: 'int',
        min: 0,
        max: 120_000,
        unit: '毫秒',
      },
    ],
  },
  {
    id: 'orchestration',
    label: '编排熔断',
    file: 'orchestration',
    fields: [
      { path: 'circuit.autoRestart', label: '自动重开上限', kind: 'int', min: 0, max: 100, unit: '次' },
      { path: 'circuit.rejectStreak', label: '连续打回上限', kind: 'int', min: 1, max: 100, unit: '次' },
      {
        path: 'circuit.gateFailStreak',
        label: '门禁连败上限',
        kind: 'int',
        min: 1,
        max: 100,
        unit: '次',
      },
      { path: 'circuit.nudgeCount', label: '同轮续跑上限', kind: 'int', min: 0, max: 100, unit: '次' },
      { path: 'circuit.restateRound', label: '复述轮上限', kind: 'int', min: 0, max: 100, unit: '轮' },
      {
        path: 'worker.watchdog.maxElapsedMs',
        label: '看门狗单轮耗时',
        kind: 'int',
        min: 1_000,
        max: 86_400_000,
        unit: '毫秒',
      },
      {
        path: 'worker.watchdog.maxToolCalls',
        label: '看门狗工具调用数',
        kind: 'int',
        min: 1,
        max: 10_000,
        unit: '次',
      },
      {
        path: 'worker.watchdog.maxIdenticalToolCalls',
        label: '同参数连续重试',
        kind: 'int',
        min: 1,
        max: 1_000,
        unit: '次',
      },
      { path: 'worker.nudgeLimit', label: '工人续跑上限', kind: 'int', min: 0, max: 100, unit: '次' },
      {
        path: 'worker.progressEveryMinutes',
        label: '思考链播报间隔',
        kind: 'int',
        min: 0,
        max: 1_440,
        unit: '分钟',
        hint: '每 N 分钟把「已耗时 + 工具数 + 最近工具 + 思考链末尾」发到任务话题；0 = 不输出',
      },
      {
        path: 'worker.progressReasoningChars',
        label: '播报思考链字数',
        kind: 'int',
        min: 0,
        max: 4_000,
        unit: '字',
        hint: '只取思考链末尾这么多字；0 = 播报里不带思考链（仍发进度）',
      },
      { path: 'inbound.maxRounds', label: '单条消息轮数上限', kind: 'int', min: 1, max: 1_000, unit: '轮' },
      {
        path: 'gate.defaultTimeoutMs',
        label: '门禁默认超时',
        kind: 'int',
        min: 1_000,
        max: 86_400_000,
        unit: '毫秒',
      },
      { path: 'exec.tailBytes', label: '命令输出保留', kind: 'int', min: 256, max: 1_048_576, unit: '字节' },
    ],
  },
  {
    id: 'lark',
    label: '飞书通信',
    file: 'lark',
    fields: [
      { path: 'reconnect.baseDelayMs', label: '重连初始延迟', kind: 'int', min: 0, max: 600_000, unit: '毫秒' },
      { path: 'reconnect.maxDelayMs', label: '重连延迟上限', kind: 'int', min: 0, max: 3_600_000, unit: '毫秒' },
      {
        path: 'reconnect.staleTimeoutMs',
        label: '连接陈旧判定',
        kind: 'int',
        min: 0,
        max: 3_600_000,
        unit: '毫秒',
      },
      {
        path: 'reconnect.keepaliveIntervalMs',
        label: 'keepalive 间隔',
        kind: 'int',
        min: 0,
        max: 600_000,
        unit: '毫秒',
      },
      { path: 'dedup.maxEntries', label: '去重表上限', kind: 'int', min: 1, max: 10_000_000, unit: '条' },
      {
        path: 'dedup.sweepIntervalMs',
        label: '去重清理间隔',
        kind: 'int',
        min: 0,
        max: 600_000,
        unit: '毫秒',
      },
      {
        path: 'dedup.compactThreshold',
        label: '去重压实阈值',
        kind: 'int',
        min: 1,
        max: 1_000_000,
        unit: '条',
      },
      {
        path: 'attachments.downloadConcurrency',
        label: '附件并发下载',
        kind: 'int',
        min: 1,
        max: 64,
        unit: '个',
      },
      {
        path: 'attachments.downloadTimeoutMs',
        label: '附件下载超时',
        kind: 'int',
        min: 0,
        max: 600_000,
        unit: '毫秒',
      },
    ],
  },
  {
    id: 'harness',
    label: '执行层',
    file: 'harness',
    fields: [
      {
        path: 'turnTimeoutMs',
        label: '单轮超时',
        kind: 'int',
        min: 1_000,
        max: 86_400_000,
        unit: '毫秒',
        hint: '留空 = 不设时限（推荐）',
      },
      {
        path: 'sessionIdleTimeoutSeconds',
        label: '会话空闲超时',
        kind: 'int',
        min: 0,
        max: 86_400,
        unit: '秒',
        hint: '留空 = 交给 SDK 默认',
      },
      {
        path: 'disabledMcpServers',
        label: '所有会话统一禁用',
        kind: 'stringList',
        hint: '每行一个 server 名，对所有项目生效。握手卡住的 server（如 Unity relay）会让每次建会话多等约 60 秒。工人用哪些 MCP 在「项目 → 编辑」里按项目勾选',
      },
    ],
  },
]

const SECTION_BY_ID = new Map(SETTINGS_SECTIONS.map((section) => [section.id, section]))

const DEFAULTS: Record<ModuleConfigName, unknown> = {
  memory: DEFAULT_MEMORY_CONFIG,
  orchestration: DEFAULT_ORCHESTRATION_CONFIG,
  lark: DEFAULT_LARK_CONFIG,
  harness: DEFAULT_HARNESS_CONFIG,
}

const NORMALIZERS: Record<ModuleConfigName, (raw: unknown, source: string) => unknown> = {
  memory: normalizeMemoryConfig,
  orchestration: normalizeOrchestrationConfig,
  lark: normalizeLarkConfig,
  harness: normalizeHarnessConfig,
}

// ---------------------------------------------------------------------------
// 打码
// ---------------------------------------------------------------------------

/**
 * 密钥打码：保留首尾各 4 字符，中间省略。
 *
 * 短密钥（≤ 12）整串打码，避免「打码后等于原文」。
 */
export function maskSecret(value: string): string {
  if (!value) return ''
  if (value.length <= 12) return '••••••'
  return `${value.slice(0, 4)}…${value.slice(-4)}`
}

/** 提交值是否其实是打码回显（= 用户没改这一项） */
function isMaskedEcho(submitted: unknown, current: unknown): boolean {
  return typeof submitted === 'string' && typeof current === 'string' && submitted === maskSecret(current)
}

// ---------------------------------------------------------------------------
// 路径工具
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function getPath(root: unknown, dotted: string): unknown {
  let cursor: unknown = root
  for (const key of dotted.split('.')) {
    if (!isRecord(cursor)) return undefined
    cursor = cursor[key]
  }
  return cursor
}

/** 按点号路径写值；`null` 表示删除该键 */
export function setPath(root: Record<string, unknown>, dotted: string, value: unknown): void {
  const keys = dotted.split('.')
  let cursor = root
  for (let index = 0; index < keys.length - 1; index += 1) {
    const key = keys[index]!
    const next = cursor[key]
    if (!isRecord(next)) cursor[key] = {}
    cursor = cursor[key] as Record<string, unknown>
  }
  const last = keys[keys.length - 1]!
  if (value === null) delete cursor[last]
  else cursor[last] = value
}

// ---------------------------------------------------------------------------
// 读
// ---------------------------------------------------------------------------

export interface SettingsFieldView extends SettingsFieldDef {
  /** 当前生效值（密钥已打码；`undefined` = 用默认） */
  value: unknown
  /** 该字段的默认值 */
  defaultValue: unknown
  /** 文件里是否显式写了这一项 */
  explicit: boolean
}

export interface SettingsSectionView {
  id: string
  label: string
  file: SettingsFile
  fields: SettingsFieldView[]
}

export interface SettingsProviderView {
  name: string
  baseUrl: string
  type: string
  /** 打码后的 key */
  apiKey: string
  /** 内建项（「软件订阅」）：不落盘、不可删除、不填接口地址与密钥 */
  builtIn?: boolean
}

/** 模型条目：`config.json` 顶层 `models[]` */
export interface SettingsModelView {
  id: string
  displayName: string
  provider: string
  contextLength?: number
}

/** `data/projects` 下的一个项目，供 `kind: 'project'` 字段做下拉选项 */
export interface ProjectOption {
  id: string
  name: string
}

export interface SettingsView {
  generatedAt: number
  sections: SettingsSectionView[]
  providers: SettingsProviderView[]
  models: SettingsModelView[]
  /** 已存在的项目（`data/projects` 下每个带 project.json 的目录） */
  projects: ProjectOption[]
  revision: number
  /** 文件是否都在默认状态（无任何显式配置） */
  pristine: boolean
}

async function readJsonIfExists(filePath: string): Promise<Record<string, unknown>> {
  let text: string
  try {
    text = await fs.readFile(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new Error(
      `Failed to read ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  try {
    const parsed = JSON.parse(text) as unknown
    return isRecord(parsed) ? parsed : {}
  } catch (error) {
    throw new Error(
      `Invalid JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

function fileFor(dataDir: string, file: SettingsFile): string {
  return file === 'config' ? path.join(dataDir, 'config.json') : path.join(dataDir, MODULE_CONFIG_FILES[file])
}

function defaultFor(file: SettingsFile, prefix: string, fieldPath: string): unknown {
  if (file === 'config') {
    // `config.json` 的默认值来自 `config/defaults.ts` 的单一来源
    if (fieldPath === 'web.port') return DEFAULT_WEB_PORT
    if (fieldPath === 'web.openBrowser') return DEFAULT_BROWSER_OPEN_MODE
    return undefined
  }
  return getPath(DEFAULTS[file], prefix ? `${prefix}.${fieldPath}` : fieldPath)
}

function currentFor(file: SettingsFile, raw: Record<string, unknown>, prefix: string, fieldPath: string): unknown {
  const full = prefix ? `${prefix}.${fieldPath}` : fieldPath
  return getPath(raw, full)
}

function maskIfSecret(field: SettingsFieldDef, value: unknown): unknown {
  if (field.kind !== 'secret' || typeof value !== 'string') return value
  return maskSecret(value)
}

export interface ProviderModelsSnapshot {
  /** 原始 `providers` 对象（保存时做基底） */
  rawProviders: Record<string, unknown>
  providers: SettingsProviderView[]
  models: SettingsModelView[]
}

/**
 * 扫 `data/projects` 下的子目录得到可选项目列表。
 *
 * 只认带 `project.json` 的目录（没有配置文件的项目本来就加载不了，`loadProjectConfig`
 * 也会失败），因此零星垃圾目录不会混进下拉。读取失败不抛错，退化为目录名。
 */
export async function listProjectOptions(dataDir = 'data'): Promise<ProjectOption[]> {
  const root = path.join(dataDir, 'projects')
  let entries
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return []
  }

  const options: ProjectOption[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const id = entry.name
    const projectPath = path.join(root, id, 'project.json')
    try {
      await fs.access(projectPath)
    } catch {
      continue
    }
    let name = id
    try {
      const raw = await readJsonIfExists(projectPath)
      if (typeof raw.name === 'string' && raw.name.trim()) name = raw.name.trim()
    } catch {
      // 坏 JSON 只影响显示名，不影响下拉可用
    }
    options.push({ id, name })
  }
  options.sort((a, b) => a.id.localeCompare(b.id))
  return options
}

/**
 * 读服务商与模型。
 *
 * 模型有两个来源（向后兼容）：
 * 1. `config.json` 顶层 `models[]`（新格式，带 displayName / provider / contextLength）；
 * 2. 旧格式 `providers.<name>.models[]`（只有 id，仅当顶层 `models` 缺失时用于派生）。
 *
 * 派生结果**不回写文件**，只在面板展示；保存时统一写成新格式。
 */
export async function readProviderModels(dataDir: string): Promise<ProviderModelsSnapshot> {
  const root = await readJsonIfExists(fileFor(dataDir, 'config'))
  const rawProviders = isRecord(root.providers) ? root.providers : {}

  const providers: SettingsProviderView[] = [
    {
      name: SOFTWARE_SUBSCRIPTION_PROVIDER,
      baseUrl: '',
      type: 'subscription',
      apiKey: '',
      builtIn: true,
    },
  ]
  for (const [name, entry] of Object.entries(rawProviders)) {
    if (!isRecord(entry)) continue
    // 内建项不允许被 config.json 覆盖，避免出现两个「软件订阅」
    if (isSoftwareSubscriptionProvider(name)) continue
    providers.push({
      name,
      baseUrl: typeof entry.baseUrl === 'string' ? entry.baseUrl : '',
      type: typeof entry.type === 'string' ? entry.type : 'openai',
      apiKey: typeof entry.apiKey === 'string' ? maskSecret(entry.apiKey) : '',
    })
  }

  const models: SettingsModelView[] = []
  if (Array.isArray(root.models)) {
    for (const item of root.models) {
      if (!isRecord(item)) continue
      if (typeof item.id !== 'string' || !item.id.trim()) continue
      const provider = typeof item.provider === 'string' ? item.provider : ''
      // 订阅模型由 harness 现拉、直接选择，不进入「模型登记表」
      if (isSoftwareSubscriptionProvider(provider)) continue
      const displayName =
        typeof item.displayName === 'string' && item.displayName.trim() ? item.displayName : item.id
      const model: SettingsModelView = { id: item.id, displayName, provider }
      if (typeof item.contextLength === 'number') model.contextLength = item.contextLength
      models.push(model)
    }
  } else {
    // 旧格式迁移派生：providers.<name>.models → 顶层 models 视图
    for (const provider of providers) {
      const entry = rawProviders[provider.name]
      if (!isRecord(entry)) continue
      const legacy = Array.isArray(entry.models)
        ? entry.models.filter((id): id is string => typeof id === 'string')
        : isRecord(entry.models)
          ? Object.keys(entry.models)
          : []
      for (const id of legacy) {
        models.push({ id, displayName: id, provider: provider.name })
      }
    }
  }

  return { rawProviders, providers, models }
}

/**
 * 读设置。
 *
 * 单个文件坏掉不应让整个设置页打不开：坏文件退化为默认值并把错误塞进 `sections[].error`。
 */
export async function readSettings(dataDir = 'data'): Promise<SettingsView & { errors: string[] }> {
  const errors: string[] = []
  const rawByFile = new Map<SettingsFile, Record<string, unknown>>()

  for (const file of new Set(SETTINGS_SECTIONS.map((section) => section.file))) {
    try {
      rawByFile.set(file, await readJsonIfExists(fileFor(dataDir, file)))
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
      rawByFile.set(file, {})
    }
  }

  const sections: SettingsSectionView[] = SETTINGS_SECTIONS.map((section) => {
    const raw = rawByFile.get(section.file) ?? {}
    const prefix = section.prefix ?? ''
    return {
      id: section.id,
      label: section.label,
      file: section.file,
      fields: section.fields.map((field) => {
        const stored = currentFor(section.file, raw, prefix, field.path)
        const defaultValue = defaultFor(section.file, prefix, field.path)
        const explicit = stored !== undefined
        return {
          ...field,
          value: maskIfSecret(field, stored !== undefined ? stored : defaultValue),
          defaultValue,
          explicit,
        }
      }),
    }
  })

  let providers: SettingsProviderView[] = []
  let models: SettingsModelView[] = []
  try {
    const snapshot = await readProviderModels(dataDir)
    providers = snapshot.providers
    models = snapshot.models
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error))
  }

  return {
    generatedAt: Date.now(),
    sections,
    providers,
    models,
    projects: await listProjectOptions(dataDir),
    revision: revisionOf(dataDir),
    // 只有模块文件全新才算 pristine：`config.json` 本身必然有 defaultProjectId
    pristine: (['memory', 'orchestration', 'lark', 'harness'] as const).every(
      (file) => Object.keys(rawByFile.get(file) ?? {}).length === 0,
    ),
    errors,
  }
}

// ---------------------------------------------------------------------------
// 写
// ---------------------------------------------------------------------------

/** 进程内修订号：只用于前端提示「配置已改动」，不做持久化 */
let revision = 0

export function revisionOf(_dataDir: string): number {
  return revision
}

async function writeJsonAtomic(filePath: string, value: Record<string, unknown>): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const temp = `${filePath}.${randomBytes(4).toString('hex')}.tmp`
  await fs.writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await fs.rename(temp, filePath)
}

/** 单个服务商的提交形态 */
export interface ProviderPatch {
  /** 新名字（保存后 `providers` 的键） */
  name: string
  /** 改名前的名字；缺省等于 `name` */
  originalName?: string
  baseUrl: string
  type?: string
  /** 打码回显或留空 = 保留原值 */
  apiKey: string
}

/** 单个模型的提交形态 */
export interface ModelPatch {
  id: string
  displayName?: string
  provider: string
  contextLength?: number | string | null
}

export interface SettingsPatch {
  /** 节 id → 字段 path → 新值（`null` 表示删除该键回到默认） */
  sections?: Record<string, Record<string, unknown>>
  /** 全量替换服务商（数组顺序即展示顺序） */
  providers?: ProviderPatch[]
  /** 全量替换模型 */
  models?: ModelPatch[]
}

export interface SaveSettingsResult {
  ok: true
  revision: number
  /** 实际写入的文件（相对 data 目录） */
  written: string[]
  /** 被忽略的未知节 id */
  ignoredSections: string[]
}

function validateSection(
  file: SettingsFile,
  merged: Record<string, unknown>,
  section: SettingsSectionDef,
): void {
  if (file === 'config') {
    const port = getPath(merged, 'web.port')
    if (port !== undefined && (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65535)) {
      throw new Error('web.port 必须是 1–65535 之间的整数')
    }
    // 空串 = 还没建项目（首次初始化），允许保存；非空必须是字符串
    const id = getPath(merged, 'defaultProjectId')
    if (id !== undefined && id !== null && typeof id !== 'string') {
      throw new Error('defaultProjectId 必须是字符串')
    }
    const openBrowser = getPath(merged, 'web.openBrowser')
    if (openBrowser !== undefined && !(BROWSER_OPEN_MODES as readonly string[]).includes(String(openBrowser))) {
      throw new Error(`web.openBrowser 只能是 ${BROWSER_OPEN_MODES.join(' / ')}`)
    }
    return
  }
  // 模块文件：交给 normalize 做完整校验（会校验范围与类型）
  NORMALIZERS[file](merged, MODULE_CONFIG_FILES[file])
}

/**
 * 保存设置。
 *
 * 只把 patch 里出现的键合并进原始 JSON，**其余字段原样保留**（含手工注释性字段）。
 * 全部校验通过后才落盘：任一文件非法则整体不写，避免半写状态。
 */
export async function saveSettings(dataDir = 'data', patch: SettingsPatch): Promise<SaveSettingsResult> {
  const sectionPatches = patch.sections ?? {}
  const ignoredSections: string[] = []

  // 1. 按文件分组
  const byFile = new Map<SettingsFile, Array<{ path: string; value: unknown }>>()
  for (const [sectionId, fields] of Object.entries(sectionPatches)) {
    const section = SECTION_BY_ID.get(sectionId)
    if (!section) {
      ignoredSections.push(sectionId)
      continue
    }
    const list = byFile.get(section.file) ?? []
    for (const [fieldPath, value] of Object.entries(fields)) {
      const field = section.fields.find((item) => item.path === fieldPath)
      if (!field) throw new Error(`未知设置项：${sectionId}.${fieldPath}`)
      list.push({ path: section.prefix ? `${section.prefix}.${fieldPath}` : fieldPath, value })
    }
    byFile.set(section.file, list)
  }

  // 2. 逐个文件合并 + 校验（先全部算完，再统一写）
  const planned: Array<{ filePath: string; value: Record<string, unknown> }> = []

  for (const [file, entries] of byFile) {
    const filePath = fileFor(dataDir, file)
    const merged = await readJsonIfExists(filePath)
    for (const entry of entries) {
      setPath(merged, entry.path, entry.value)
    }
    const section = SETTINGS_SECTIONS.find((item) => item.file === file)
    if (section) validateSection(file, merged, section)
    planned.push({ filePath, value: merged })
  }

  // 3. 服务商与模型（数组即全量，未出现在数组里的条目会被删除）
  if (patch.providers || patch.models) {
    const filePath = fileFor(dataDir, 'config')
    const existingPlanned = planned.find((item) => item.filePath === filePath)
    const merged = existingPlanned ? existingPlanned.value : await readJsonIfExists(filePath)
    const { rawProviders } = await readProviderModels(dataDir)
    /** 服务商改名映射：旧名 → 新名（保存后用它同步项目配置里的 provider 引用） */
    const renames = new Map<string, string>()

    if (patch.providers) {
      const nextProviders: Record<string, unknown> = {}
      for (const entry of patch.providers) {
        const name = typeof entry.name === 'string' ? entry.name.trim() : ''
        if (!name) throw new Error('服务商名称不能为空')
        // 内建「软件订阅」不落盘；前端即使把它带回来也直接跳过
        if (isSoftwareSubscriptionProvider(name)) continue
        if (Object.prototype.hasOwnProperty.call(nextProviders, name)) {
          throw new Error(`服务商名称重复：${name}`)
        }

        // 改名支持：按 originalName 找回原条目的密钥做打码比对
        const originalName =
          typeof entry.originalName === 'string' && entry.originalName.trim()
            ? entry.originalName.trim()
            : name
        const baseEntry = isRecord(rawProviders[originalName])
          ? (rawProviders[originalName] as Record<string, unknown>)
          : isRecord(rawProviders[name])
            ? (rawProviders[name] as Record<string, unknown>)
            : {}

        const baseUrl = typeof entry.baseUrl === 'string' ? entry.baseUrl.trim() : ''
        if (!baseUrl) throw new Error(`服务商 ${name} 需要接口地址`)

        const type = typeof entry.type === 'string' && entry.type.trim() ? entry.type.trim() : 'openai'
        if (!(PROVIDER_TYPES as readonly string[]).includes(type)) {
          throw new Error(`服务商 ${name} 的协议类型不支持：${type}`)
        }

        let apiKey = typeof entry.apiKey === 'string' ? entry.apiKey : ''
        const originalKey = typeof baseEntry.apiKey === 'string' ? baseEntry.apiKey : ''
        if (apiKey === '' || isMaskedEcho(apiKey, originalKey)) apiKey = originalKey
        if (!apiKey.trim()) throw new Error(`服务商 ${name} 需要 API Key`)

        if (originalName && originalName !== name) renames.set(originalName, name)
        nextProviders[name] = { baseUrl, type, apiKey }
      }
      merged.providers = nextProviders
    }

    if (patch.models) {
      const providers = isRecord(merged.providers) ? merged.providers : rawProviders
      const providerNames = new Set(Object.keys(providers))
      // 内建订阅不算 config.json 里的真实服务商，但模型可以指向它
      providerNames.add(SOFTWARE_SUBSCRIPTION_PROVIDER)
      const nextModels: Array<Record<string, unknown>> = []
      const seen = new Set<string>()

      for (const entry of patch.models) {
        const id = typeof entry.id === 'string' ? entry.id.trim() : ''
        if (!id) throw new Error('模型 ID 不能为空')
        const provider = typeof entry.provider === 'string' ? entry.provider.trim() : ''
        if (!provider || !providerNames.has(provider)) {
          throw new Error(`模型 ${id} 指向不存在的服务商：${provider || '（空）'}`)
        }
        if (isSoftwareSubscriptionProvider(provider)) {
          throw new Error(
            `模型 ${id} 不能登记到「${SOFTWARE_SUBSCRIPTION_PROVIDER}」：订阅模型由 harness 直接读取，请选择非订阅服务商`,
          )
        }
        // 唯一键是「供应商 + 模型 id」：同名模型可以在不同供应商各登记一行（各自的显示名）
        const key = `${provider}\u0000${id}`
        if (seen.has(key)) throw new Error(`同一供应商下的模型 ID 重复：${provider} / ${id}`)
        seen.add(key)

        const displayName =
          typeof entry.displayName === 'string' && entry.displayName.trim()
            ? entry.displayName.trim()
            : id
        const record: Record<string, unknown> = { id, displayName, provider }
        if (entry.contextLength !== undefined && entry.contextLength !== null && entry.contextLength !== '') {
          const contextLength =
            typeof entry.contextLength === 'number' ? entry.contextLength : Number(entry.contextLength)
          if (!Number.isInteger(contextLength) || contextLength < 0) {
            throw new Error(`模型 ${id} 的 contextLength 必须是非负整数`)
          }
          record.contextLength = contextLength
        }
        nextModels.push(record)
      }
      merged.models = nextModels
    }

    // 服务商改名：同步 data/projects/<id>/project.json 里的 models.<role>.provider
    if (renames.size > 0) {
      const projectsRoot = path.join(dataDir, 'projects')
      let entries: Array<{ isDirectory(): boolean; name: string }> = []
      try {
        entries = await fs.readdir(projectsRoot, { withFileTypes: true })
      } catch {
        entries = []
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const projectPath = path.join(projectsRoot, entry.name, 'project.json')
        let projectRaw: Record<string, unknown>
        try {
          projectRaw = await readJsonIfExists(projectPath)
        } catch {
          continue
        }
        const roles = isRecord(projectRaw.models) ? projectRaw.models : undefined
        if (!roles) continue
        let changed = false
        for (const role of Object.keys(roles)) {
          const cfg = roles[role]
          if (!isRecord(cfg)) continue
          const provider = cfg.provider
          if (typeof provider === 'string' && renames.has(provider)) {
            cfg.provider = renames.get(provider)!
            changed = true
          }
        }
        if (changed) planned.push({ filePath: projectPath, value: projectRaw })
      }
    }

    const defaultId = getPath(merged, 'defaultProjectId')
    // 空串 = 首次初始化还没建项目，允许保存（与 validateSection 保持一致）；
    // 否则「服务商 → 模型 → 新建项目 → 默认项目」的第一步就过不去。
    if (typeof defaultId !== 'string') {
      throw new Error('config.json 缺少 defaultProjectId')
    }
    if (existingPlanned) existingPlanned.value = merged
    else planned.push({ filePath, value: merged })
  }

  // 4. 落盘
  const written: string[] = []
  for (const item of planned) {
    await writeJsonAtomic(item.filePath, item.value)
    written.push(path.relative(dataDir, item.filePath))
  }

  revision += 1
  return { ok: true, revision, written, ignoredSections }
}
