/**
 * Antigravity 会话选项翻译（纯函数）。
 *
 * 两条线的系统提示词都走**系统提示词通道**（与 Copilot 一致，不混进 user 消息）：
 * - headless 线：写自定义 agent 定义（`.agents/agents/<name>/agent.md`）——
 *   `agent.md` 正文即系统指令；`excludeDefaultComponents` 映射 `replace` / `append`：
 *   - `replace`（planner）：`excludeDefaultComponents: true` → 只保留正文（独占 system）；
 *   - `append`（router / memory）：`excludeDefaultComponents: false` → 默认 system + 正文追加。
 *   - `tools: ["finish"]`：Antigravity 的 `--json-schema` 结构化输出靠 `finish` 工具回传；
 *     没有 `finish` 时模型会卡在「请调用 finish」的循环里（实测）。`finish` 是回合终止
 *     工具，不是工作区工具，文件 / 命令 / 网络等工具仍为零。
 * - ACP 线（worker）：`session/new` 的 `_meta.antigravity.systemPrompt.append`（真正的
 *   system 追加通道，实测模型能复述注入的令牌）。
 *
 * 边界：只做领域规格 → Antigravity 参数 / 文件内容的纯翻译与校验，不 IO、不建进程。
 */

import { createHash } from 'node:crypto'

import {
  HarnessError,
  type HarnessModelInfo,
  type InferenceSpec,
  type SessionSpec,
} from '../types.js'
import { toToolArray } from '../copilot/options.js'

/** 模型 slug 尾部思考档后缀（`gemini-helium-high` → base `gemini-helium` + `high`）。 */
const MODEL_EFFORT_SUFFIX_RE = /^(.*)-(low|medium|high|xhigh|max)$/i

/** 领域工具名 → Antigravity 自定义 agent `tools` 白名单里的真实工具名。 */
const DOMAIN_TO_ANTIGRAVITY_TOOL: Readonly<Record<string, string>> = {
  view: 'view_file',
  glob: 'find_by_name',
  grep: 'grep_search',
  edit: 'replace_file_content',
  bash: 'run_command',
}

/** Antigravity 实际发出的工具名 → 编排层展示用的领域名（工具调用事件）。 */
const ANTIGRAVITY_TO_DOMAIN_TOOL: Readonly<Record<string, string>> = {
  run_command: 'bash',
  read_file: 'view',
  view_file: 'view',
  list_dir: 'view',
  read_resource: 'view',
  find_by_name: 'glob',
  grep_search: 'grep',
  write_file: 'edit',
  replace_file_content: 'edit',
  multi_replace_file_content: 'edit',
  sed_file: 'edit',
  search_web: 'web_search',
  read_url_content: 'web_search',
  read_browser_page: 'web_search',
  open_browser_url: 'web_search',
}

const SHELL_TOOLS = new Set(['run_command'])

const TOOL_DETAIL_KEYS = [
  'CommandLine',
  'command',
  'Path',
  'AbsolutePath',
  'file_path',
  'filePath',
  'path',
  'TargetFile',
  'target_file',
  'Query',
  'query',
  'Pattern',
  'pattern',
  'DirectoryPath',
  'URL',
  'url',
] as const

const TOOL_DETAIL_MAX = 80

/** Antigravity 是软件订阅型 harness（Google 账号登录 / 环境里的 Gemini API key），不支持任意 BYOK 协议。 */
export function isProviderSupportedByAntigravity(_type: string | undefined): boolean {
  return false
}

/**
 * 领域思考强度 → Antigravity `--effort` / `thought_level`。
 *
 * 这些模型有 `low | medium | high | xhigh` 四档（无 `none`）：`none` / `minimal` 落到最低档
 * `low`，避免「不思考」反而落到默认 `high`（docs/harness-adapter-pitfalls.md §3）。
 */
export function mapAntigravityReasoningEffort(effort: string | undefined): string | undefined {
  if (effort === undefined) return undefined
  const normalized = effort.trim().toLowerCase()
  if (normalized === '') return undefined
  if (normalized === 'none' || normalized === 'disabled' || normalized === 'minimal') return 'low'
  if (normalized === 'low') return 'low'
  if (normalized === 'medium') return 'medium'
  if (normalized === 'high') return 'high'
  if (normalized === 'xhigh') return 'xhigh'
  if (normalized === 'max') return 'max'
  return undefined
}

/** 把模型 id 拆成「家族名 + 思考档后缀」；无后缀时原样返回家族名。 */
export function splitAntigravityModel(model: string): { base: string; effort?: string } {
  const trimmed = model.trim()
  const match = MODEL_EFFORT_SUFFIX_RE.exec(trimmed)
  if (match?.[1]) {
    return { base: match[1], effort: match[2]!.toLowerCase() }
  }
  return { base: trimmed }
}

export interface AntigravityModelSelection {
  requestedModel: string
  /** 家族 / 模型名；`auto` 时缺省（交给 CLI 默认）。 */
  base?: string
  effort?: string
}

/**
 * 角色选型 → Antigravity 模型与思考档。
 *
 * - 模型来源：`spec.model` > `inference.subscription.model` > `inference.models[0].id`；
 * - 思考档来源：`inference.subscription.reasoningEffort`（角色级 `reasoning`）优先，
 *   否则用模型 slug 自带的后缀（`gemini-helium-high` → `high`）。
 * - `auto`（Copilot 旧配置退化值）按「不指定模型」处理，交给 CLI 默认模型。
 */
export function resolveAntigravityModel(
  spec: SessionSpec,
  inference: InferenceSpec,
): AntigravityModelSelection {
  const requestedModel =
    spec.model?.trim() ||
    inference.subscription?.model?.trim() ||
    inference.models[0]?.id?.trim() ||
    ''
  if (requestedModel === '') {
    throw new HarnessError(
      'invalid-options',
      'Antigravity 必须显式指定模型（spec.model 或 inference.subscription.model）',
    )
  }

  const matchingModel = inference.models.find((model) => model.id === requestedModel)
  const reasoning =
    inference.subscription?.reasoningEffort ?? matchingModel?.reasoningEffort
  const mappedEffort = mapAntigravityReasoningEffort(reasoning)

  if (requestedModel.toLowerCase() === 'auto') {
    return {
      requestedModel,
      ...(mappedEffort === undefined ? {} : { effort: mappedEffort }),
    }
  }

  const split = splitAntigravityModel(requestedModel)
  if (!split.base) {
    throw new HarnessError('invalid-options', `Antigravity 模型名不合法："${requestedModel}"`)
  }
  const effort = mappedEffort ?? split.effort
  return {
    requestedModel,
    base: split.base,
    ...(effort === undefined ? {} : { effort }),
  }
}

export interface AntigravityAgentDefinition {
  agentName: string
  markdown: string
}

function shortHash(input: string): string {
  return createHash('sha1').update(input).digest('hex').slice(0, 12)
}

function escapeYamlScalar(value: string): string {
  return JSON.stringify(value)
}

function renderAgentMarkdown(input: {
  name: string
  description: string
  tools: readonly string[]
  excludeDefaultComponents: boolean
  body: string
}): string {
  const lines = [
    '---',
    `name: ${input.name}`,
    `description: ${escapeYamlScalar(input.description)}`,
    `tools: ${JSON.stringify([...input.tools])}`,
    `excludeDefaultComponents: ${input.excludeDefaultComponents ? 'true' : 'false'}`,
    'mainAgent: true',
    'subagent: false',
    'commandExecutionPolicy: off',
    'model: inherit',
    '---',
    input.body,
    '',
  ]
  return lines.join('\n')
}

/**
 * headless（零工具 + 结构化输出）用的自定义 agent 定义。
 *
 * `tools: ["finish"]` 是 `--json-schema` 结构化输出的硬要求（见文件头注释）。
 */
export function buildAntigravityHeadlessAgent(spec: SessionSpec): AntigravityAgentDefinition {
  const content = spec.systemMessage?.content?.trim() ?? ''
  const replace = spec.systemMessage?.mode === 'replace'
  const body = content !== '' ? content : 'You are an assistant.'
  const agentName = `sa-${shortHash(`${replace ? 'replace' : 'append'}\n${body}`)}`
  const markdown = renderAgentMarkdown({
    name: agentName,
    description: `SuperAgent headless manager (${replace ? 'replace' : 'append'})`,
    tools: ['finish'],
    excludeDefaultComponents: replace,
    body,
  })
  return { agentName, markdown }
}

/**
 * ACP 系统提示词注入：`_meta.antigravity.systemPrompt.append`（字符串）。
 *
 * 实测（CLI 1.6.2）：模型能复述注入的令牌；ACP 只提供 append 语义（无 replace）。
 */
export function buildAntigravityAcpSystemPromptMeta(
  spec: SessionSpec,
): { antigravity: { systemPrompt: { append: string } } } | undefined {
  const content = spec.systemMessage?.content?.trim() ?? ''
  if (content === '') return undefined
  return { antigravity: { systemPrompt: { append: content } } }
}

/**
 * worker 会话声明了工具白名单（复述短轮只读 `view/glob/grep` 或 project.json `tools`）时，
 * 生成一个带 `tools` 白名单的自定义 agent 定义（走隔离 `--gemini-dir`）。
 *
 * 返回 `undefined` = 未声明 / 全开（`'*'`），直接用默认 agent（全部内建工具）。
 */
export function buildAntigravityAcpAgent(spec: SessionSpec): AntigravityAgentDefinition | undefined {
  if (spec.availableTools === undefined) return undefined
  const requested = toToolArray(spec.availableTools)
  if (requested.includes('*')) return undefined
  const tools = [...new Set([...mapAntigravityToolList(requested), 'finish'])]
  const content = spec.systemMessage?.content?.trim() ?? ''
  const body = content !== '' ? content : 'You are a helpful assistant.'
  const agentName = `sa-w-${shortHash(JSON.stringify({ tools, body }))}`
  const markdown = renderAgentMarkdown({
    name: agentName,
    description: 'SuperAgent worker (restricted toolset)',
    tools,
    excludeDefaultComponents: false,
    body,
  })
  return { agentName, markdown }
}

export function mapAntigravityToolName(name: string): string {
  return DOMAIN_TO_ANTIGRAVITY_TOOL[name] ?? name
}

export function mapAntigravityToolList(tools: readonly string[]): string[] {
  const seen = new Set<string>()
  const mapped: string[] = []
  for (const raw of tools) {
    const next = mapAntigravityToolName(raw)
    if (seen.has(next)) continue
    seen.add(next)
    mapped.push(next)
  }
  return mapped
}

/** Antigravity 线名（`run_command` / `read_file` …）→ 编排层展示名（`bash` / `view` …）。 */
export function mapAntigravityEventToolName(name: string | undefined): string {
  const raw = (name ?? '').trim() || 'unknown'
  return ANTIGRAVITY_TO_DOMAIN_TOOL[raw] ?? raw
}

export function isAntigravityShellTool(name: string | undefined): boolean {
  return name !== undefined && SHELL_TOOLS.has(name.trim())
}

function truncateDetail(raw: string): string | undefined {
  const flat = raw.trim().replace(/\s+/g, ' ')
  if (!flat) return undefined
  return flat.length <= TOOL_DETAIL_MAX ? flat : `${flat.slice(0, TOOL_DETAIL_MAX)}…`
}

export function antigravityToolCallDetail(args: unknown): string | undefined {
  if (args === null || typeof args !== 'object') return undefined
  const record = args as Record<string, unknown>
  for (const key of TOOL_DETAIL_KEYS) {
    const value = record[key]
    if (typeof value !== 'string') continue
    const detail = truncateDetail(value)
    if (detail !== undefined) return detail
  }
  return undefined
}

export function antigravityToolCommand(args: unknown): string | undefined {
  if (args === null || typeof args !== 'object') return undefined
  const record = args as Record<string, unknown>
  const value = record.CommandLine ?? record.command
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** 解析 `agy models` 的 `slug\tDisplay Name` 文本输出。解析失败返回空数组。 */
export function parseAntigravityModels(raw: string): HarnessModelInfo[] {
  const seen = new Set<string>()
  const models: HarnessModelInfo[] = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const parts = trimmed.split('\t')
    const id = (parts[0] ?? '').trim()
    if (id === '' || /\s/.test(id)) continue
    if (seen.has(id)) continue
    seen.add(id)
    const name = (parts[1] ?? '').trim()
    models.push({ id, ...(name !== '' ? { name } : {}) })
  }
  return models
}
