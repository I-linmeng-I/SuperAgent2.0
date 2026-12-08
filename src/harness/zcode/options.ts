/**
 * ZCode 会话选项翻译与临时 Personal Provider 配置生成。
 *
 * 边界：只做领域规格 → ZCode 协议参数/配置文件的纯翻译与校验，
 * 不启动子进程、不发网络请求。
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import {
  HarnessError,
  type InferenceSpec,
  type ModelSpec,
  type ProviderSpec,
  type SessionMode,
  type SessionSpec,
} from '../types.js'
import { toToolArray, validateInference, validateSessionName } from '../copilot/options.js'
import type {
  ZCodeMcpServerSpec,
  ZCodeModelSelection,
  ZCodePermissionMode,
  ZCodeSessionCreateParams,
  ZCodeSessionResumeParams,
  ZCodeWorkspace,
} from './protocol.js'

/** Copilot 领域内建工具名 → ZCode 内建工具名映射。MCP 工具 `mcp__server__tool` 原样透传。 */
const TOOL_NAME_MAP: Readonly<Record<string, string>> = {
  view: 'Read',
  glob: 'Glob',
  grep: 'Grep',
  edit: 'Edit',
  bash: 'Bash',
}

/** ZCode 个人 provider 协议映射：仅支持 openai 与 anthropic。 */
export type ZCodeApiType = 'openai-chat-completions' | 'anthropic-messages'

export function mapProviderApiType(provider: ProviderSpec): ZCodeApiType {
  const type = provider.type ?? 'openai'
  if (type === 'openai') return 'openai-chat-completions'
  if (type === 'anthropic') return 'anthropic-messages'
  throw new HarnessError(
    'invalid-options',
    `ZCode 不支持 provider "${provider.name}" 的协议类型 "${type}"（仅支持 openai / anthropic）`,
  )
}

export function isProviderSupportedByZCode(type: string | undefined): boolean {
  return type === undefined || type === 'openai' || type === 'anthropic'
}

export function zcodeProviderId(name: string): string {
  return `superagent-${name}`
}

export function mapToolName(name: string): string {
  return TOOL_NAME_MAP[name] ?? name
}

export function mapToolList(tools: readonly string[]): string[] {
  const seen = new Set<string>()
  const mapped: string[] = []
  for (const raw of tools) {
    const next = mapToolName(raw)
    if (seen.has(next)) continue
    seen.add(next)
    mapped.push(next)
  }
  return mapped
}

/** 思考强度标准序，用于找模型允许值中最接近的一档。 */
const REASONING_SCALE: Readonly<Record<string, number>> = {
  disabled: 0,
  none: 0,
  // minimal 仍属「开启思考」，距离上应偏向 low 而非 disabled
  minimal: 1.5,
  low: 2,
  medium: 3,
  enabled: 3,
  high: 4,
  xhigh: 5,
  max: 6,
}

/**
 * 把领域 `reasoningEffort` 映射到 ZCode `thoughtLevel` / `reasoningLevel`。
 *
 * - `allowedValues` 非空时：优先精确匹配；`none` 优先落到 `disabled`/`none`；
 *   其余在允许集合里挑数值距离最近的一档（保证满足 ZCode 严格校验）。
 * - `allowedValues` 未提供时：`none` → `'disabled'`，`minimal`/`low` → `'low'`，
 *   `medium`/`high` → `'high'`，`max`/`xhigh` → `'max'`。
 * - `effort` 未提供但 `allowedValues` 非空时：选 `'low'` / `'medium'` / `'high'` / 首项，
 *   避免命中 ZCode 的 "Reasoning level is required"。
 */
export function mapReasoningLevel(
  effort: string | undefined,
  allowedValues?: readonly string[],
): string | undefined {
  const allowed = allowedValues && allowedValues.length > 0 ? allowedValues : undefined

  if (effort === undefined || effort.trim() === '') {
    if (!allowed) return undefined
    for (const preferred of ['low', 'medium', 'high', 'enabled', 'disabled']) {
      if (allowed.includes(preferred)) return preferred
    }
    return allowed[0]
  }

  const normalized = effort.trim().toLowerCase()
  if (!allowed) {
    if (normalized === 'none' || normalized === 'disabled') return 'disabled'
    if (normalized === 'minimal' || normalized === 'low') return 'low'
    if (normalized === 'medium' || normalized === 'high') return 'high'
    if (normalized === 'xhigh' || normalized === 'max') return 'max'
    return normalized
  }

  if (allowed.includes(normalized)) return normalized
  if (normalized === 'none' && allowed.includes('disabled')) return 'disabled'
  if (normalized === 'disabled' && allowed.includes('none')) return 'none'

  const targetRank = REASONING_SCALE[normalized]
  if (targetRank === undefined) return allowed[0]

  let best = allowed[0]!
  let bestDist = Number.POSITIVE_INFINITY
  for (const candidate of allowed) {
    const rank = REASONING_SCALE[candidate.toLowerCase()] ?? 3
    const dist = Math.abs(rank - targetRank)
    if (dist < bestDist) {
      bestDist = dist
      best = candidate
    }
  }
  return best
}

interface BuiltinModelRule {
  pattern: RegExp
  apiTypeMatch?: string
  reasoningValues?: string[]
}

const builtinRulesCache = new Map<string, BuiltinModelRule[]>()

/**
 * 从 `zcode-builtin.json` 读取模型对应的 `reasoningLevel.values` 规则（按路径缓存）。
 *
 * ZCode 规则按 `modelRules` → `modelApiRules` 顺序依次 overlay（后匹配的规则覆盖先匹配的，
 * `modelRules[0]` 是全局兜底 `.*`），因此必须取**最后一条**匹配的规则，而不是第一条。
 */
export function lookupBuiltinReasoningValues(
  modelId: string,
  builtinConfigPath?: string,
  apiType?: ZCodeApiType,
): readonly string[] | undefined {
  if (!builtinConfigPath || !existsSync(builtinConfigPath)) return undefined
  let rules = builtinRulesCache.get(builtinConfigPath)
  if (!rules) {
    rules = []
    try {
      const raw = JSON.parse(readFileSync(builtinConfigPath, 'utf8')) as {
        config?: {
          modelConfigRules?: {
            modelRules?: Array<{
              modelMatch?: string
              config?: { optionSpecs?: { reasoningLevel?: { values?: unknown } } }
            }>
            modelApiRules?: Array<{
              modelMatch?: string
              apiTypeMatch?: string
              config?: { optionSpecs?: { reasoningLevel?: { values?: unknown } } }
            }>
          }
        }
      }
      const appendRules = (
        entries: Array<{
          modelMatch?: string
          apiTypeMatch?: string
          config?: { optionSpecs?: { reasoningLevel?: { values?: unknown } } }
        }>,
      ): void => {
        for (const entry of entries) {
          if (typeof entry.modelMatch !== 'string') continue
          const values = entry.config?.optionSpecs?.reasoningLevel?.values
          if (!Array.isArray(values)) continue
          const clean = values.filter((v): v is string => typeof v === 'string' && v.trim() !== '')
          if (clean.length === 0) continue
          try {
            rules!.push({
              pattern: new RegExp(`^(?:${entry.modelMatch})$`, 'i'),
              ...(typeof entry.apiTypeMatch === 'string' ? { apiTypeMatch: entry.apiTypeMatch } : {}),
              reasoningValues: clean,
            })
          } catch {
            continue
          }
        }
      }
      appendRules(raw.config?.modelConfigRules?.modelRules ?? [])
      appendRules(raw.config?.modelConfigRules?.modelApiRules ?? [])
    } catch {
      rules = []
    }
    builtinRulesCache.set(builtinConfigPath, rules)
  }

  let matched: readonly string[] | undefined
  for (const rule of rules) {
    if (rule.apiTypeMatch && apiType && rule.apiTypeMatch !== apiType) continue
    if (rule.apiTypeMatch && !apiType) continue
    if (rule.pattern.test(modelId)) matched = rule.reasoningValues
  }
  return matched
}

export interface ZCodePersonalProviderConfig {
  schemaVersion: 1
  config: {
    providerConfigRules: {
      providerRules: Array<{
        providerId: string
        providerName: string
        enabled: true
        config: {
          group: 'standard-personal'
          access: {
            type: 'api-key'
            apiKey: string
          }
          api: {
            type: ZCodeApiType
            baseUrl: string
            headers?: Record<string, string>
          }
          personalModelIds: string[]
        }
      }>
    }
    modelConfigRules: {
      providerModelRules: Array<{
        providerId: string
        modelId: string
        config: {
          enabled: true
          properties?: {
            contextWindow?: number
          }
        }
      }>
      manualProviderModelRules: []
    }
  }
}

/** 把 `InferenceSpec` 翻译成 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 的 JSON 内容。 */
export function buildPersonalProviderConfig(inference: InferenceSpec): ZCodePersonalProviderConfig {
  validateInference(inference)

  const modelsByProvider = new Map<string, ModelSpec[]>()
  for (const model of inference.models) {
    const list = modelsByProvider.get(model.provider) ?? []
    list.push(model)
    modelsByProvider.set(model.provider, list)
  }

  const providerRules: ZCodePersonalProviderConfig['config']['providerConfigRules']['providerRules'] = []
  const providerModelRules: ZCodePersonalProviderConfig['config']['modelConfigRules']['providerModelRules'] = []

  for (const provider of inference.providers) {
    const apiType = mapProviderApiType(provider)
    const providerId = zcodeProviderId(provider.name)
    const models = modelsByProvider.get(provider.name) ?? []
    const modelIds = [...new Set(models.map((m) => m.wireModel ?? m.id))]

    providerRules.push({
      providerId,
      providerName: provider.name,
      enabled: true,
      config: {
        group: 'standard-personal',
        access: {
          type: 'api-key',
          apiKey: provider.apiKey ?? 'superagent-local',
        },
        api: {
          type: apiType,
          baseUrl: provider.baseUrl,
          ...(provider.headers && Object.keys(provider.headers).length > 0
            ? { headers: { ...provider.headers } }
            : {}),
        },
        personalModelIds: modelIds,
      },
    })

    for (const model of models) {
      const wireId = model.wireModel ?? model.id
      providerModelRules.push({
        providerId,
        modelId: wireId,
        config: {
          enabled: true,
          ...(model.contextLength !== undefined
            ? { properties: { contextWindow: model.contextLength } }
            : {}),
        },
      })
    }
  }

  return {
    schemaVersion: 1,
    config: {
      providerConfigRules: { providerRules },
      modelConfigRules: {
        providerModelRules,
        manualProviderModelRules: [],
      },
    },
  }
}

export function buildWorkspace(workingDirectory: string): ZCodeWorkspace {
  const abs = resolve(workingDirectory)
  return { workspaceKey: abs, workspacePath: abs }
}

function mapPermissionMode(mode: SessionSpec['permissionMode']): ZCodePermissionMode {
  if (mode === 'allow-all') return 'yolo'
  if (mode === 'manual') return 'guarded'
  return 'build'
}

export interface BuildZCodeSessionOptionsContext {
  mode: SessionMode
  builtinConfigPath?: string
  mcpServers?: readonly ZCodeMcpServerSpec[]
}

function resolveModelAndThought(
  spec: SessionSpec,
  inference: InferenceSpec,
  builtinConfigPath?: string,
): { model: ZCodeModelSelection; thoughtLevel?: string } {
  const modelId = spec.model ?? inference.models[0]?.id
  if (!modelId) {
    throw new HarnessError('invalid-options', 'inference.models 至少需要一个模型')
  }
  const entry = inference.models.find((m) => m.id === modelId) ?? inference.models[0]!
  const provider = inference.providers.find((p) => p.name === entry.provider)
  if (!provider) {
    throw new HarnessError('invalid-options', `model "${modelId}" 的 provider "${entry.provider}" 不存在`)
  }
  const apiType = mapProviderApiType(provider)

  const wireModel = entry.wireModel ?? entry.id
  const allowedReasoning = lookupBuiltinReasoningValues(wireModel, builtinConfigPath, apiType)
  const thoughtLevel = mapReasoningLevel(entry.reasoningEffort, allowedReasoning)
  const model: ZCodeModelSelection = {
    providerId: zcodeProviderId(provider.name),
    modelId: wireModel,
    ...(thoughtLevel !== undefined ? { options: { reasoningLevel: thoughtLevel } } : {}),
  }
  return {
    model,
    ...(thoughtLevel !== undefined ? { thoughtLevel } : {}),
  }
}

function resolveToolLists(
  spec: SessionSpec,
  mode: SessionMode,
): { toolAllowlist?: string[]; toolDenylist?: string[] } {
  if (mode === 'empty' && spec.availableTools === undefined) {
    throw new HarnessError(
      'invalid-options',
      'mode: "empty" 下必须显式提供 availableTools（可为空数组）',
    )
  }

  // manager (mode === 'empty') 一律显式传 toolAllowlist（默认 [] 零工具、fail-closed）
  const toolAllowlist =
    spec.availableTools !== undefined
      ? mapToolList(toToolArray(spec.availableTools))
      : mode === 'empty'
        ? []
        : undefined
  const toolDenylist =
    spec.excludedTools !== undefined ? mapToolList(toToolArray(spec.excludedTools)) : undefined

  return {
    ...(toolAllowlist !== undefined ? { toolAllowlist } : {}),
    ...(toolDenylist !== undefined && toolDenylist.length > 0 ? { toolDenylist } : {}),
  }
}

/** 为自定义 MCP server 强制落 `scope: 'user'`（workspace 级默认 untrusted）。 */
export function normalizeMcpServers(
  servers: readonly ZCodeMcpServerSpec[] | undefined,
  disabledServers: readonly string[] | undefined,
): ZCodeMcpServerSpec[] | undefined {
  if (!servers || servers.length === 0) return undefined
  const disabled = new Set(disabledServers ?? [])
  const filtered = servers
    .filter((server) => !disabled.has(server.name))
    .map((server) => ({ ...server, scope: 'user' as const }))
  return filtered.length > 0 ? filtered : undefined
}

export function buildZCodeCreateParams(
  spec: SessionSpec,
  inference: InferenceSpec,
  ctx: BuildZCodeSessionOptionsContext,
): ZCodeSessionCreateParams {
  validateInference(inference)
  if (spec.name !== undefined) validateSessionName(spec.name)

  const workingDirectory = spec.workingDirectory ?? process.cwd()
  const { model, thoughtLevel } = resolveModelAndThought(spec, inference, ctx.builtinConfigPath)
  const { toolAllowlist, toolDenylist } = resolveToolLists(spec, ctx.mode)
  const mcpServers =
    ctx.mode === 'empty' ? undefined : normalizeMcpServers(ctx.mcpServers, spec.disabledMcpServers)

  return {
    ...(spec.sessionId !== undefined ? { sessionId: spec.sessionId } : {}),
    workspace: buildWorkspace(workingDirectory),
    mode: mapPermissionMode(spec.permissionMode),
    model,
    ...(thoughtLevel !== undefined ? { thoughtLevel } : {}),
    titleGenerationEnabled: false,
    ...(mcpServers !== undefined ? { mcpServers } : {}),
    ...(toolAllowlist !== undefined ? { toolAllowlist } : {}),
    ...(toolDenylist !== undefined ? { toolDenylist } : {}),
    ...(spec.additionalDirectories && spec.additionalDirectories.length > 0
      ? { additionalDirectories: [...spec.additionalDirectories] }
      : {}),
  }
}

export function buildZCodeResumeParams(
  sessionId: string,
  spec: SessionSpec,
  inference: InferenceSpec,
  ctx: BuildZCodeSessionOptionsContext,
): ZCodeSessionResumeParams {
  if (!sessionId || sessionId.trim() === '') {
    throw new HarnessError('invalid-options', 'sessionId 不能为空')
  }
  validateInference(inference)

  const { thoughtLevel } = resolveModelAndThought(spec, inference, ctx.builtinConfigPath)
  const { toolAllowlist, toolDenylist } = resolveToolLists(spec, ctx.mode)
  const mcpServers =
    ctx.mode === 'empty' ? undefined : normalizeMcpServers(ctx.mcpServers, spec.disabledMcpServers)

  return {
    sessionId,
    ...(spec.workingDirectory ? { workspace: buildWorkspace(spec.workingDirectory) } : {}),
    ...(thoughtLevel !== undefined ? { thoughtLevel } : {}),
    ...(mcpServers !== undefined ? { mcpServers } : {}),
    ...(toolAllowlist !== undefined ? { toolAllowlist } : {}),
    ...(toolDenylist !== undefined ? { toolDenylist } : {}),
    ...(spec.additionalDirectories && spec.additionalDirectories.length > 0
      ? { additionalDirectories: [...spec.additionalDirectories] }
      : {}),
  }
}
