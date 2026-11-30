/**
 * 角色选型解析（docs/framework.md §4.1 `config/resolve.ts`）。
 *
 * `project.json models.<role>` → 可调用目标；`data/config.json providers` → `InferenceSpec`。
 * 边界：只解析与校验，不建会话、不调模型。
 */

import { HarnessError } from '../domain/errors.js'
import type { GlobalConfig } from './global.js'
import type { ProjectConfig } from './project.js'
import type { InferenceSpec, ModelSpec, ProviderSpec } from '../harness/types.js'
import type { AgentModelRef, Role } from '../agents/runtime.js'

const ROLES: readonly Role[] = ['router', 'planner', 'worker', 'memory']

export function resolveRole(project: ProjectConfig, role: Role): AgentModelRef {
  const config = project.models[role]
  if (!config) {
    throw new HarnessError('invalid-options', `project "${project.id}" has no models.${role}`)
  }
  return {
    // v0 只有 Copilot 一路；`harness` 字段在配置里尚未落地（framework.md §6 实现状态）
    harness: 'copilot',
    provider: config.provider,
    model: config.model,
    ...(config.maxTokens !== undefined ? { maxTokens: config.maxTokens } : {}),
    ...(config.reasoning !== undefined ? { reasoning: config.reasoning } : {}),
  }
}

interface RawProvider {
  baseUrl?: unknown
  type?: unknown
  apiKey?: unknown
  models?: unknown
}

function readProvider(name: string, raw: unknown): ProviderSpec {
  if (!raw || typeof raw !== 'object') {
    throw new HarnessError('invalid-options', `provider "${name}" is not an object`)
  }
  const provider = raw as RawProvider
  if (typeof provider.baseUrl !== 'string' || !provider.baseUrl.trim()) {
    throw new HarnessError('invalid-options', `provider "${name}" requires baseUrl`)
  }
  if (typeof provider.apiKey !== 'string' || !provider.apiKey.trim()) {
    throw new HarnessError('invalid-options', `provider "${name}" requires apiKey`)
  }
  const type = provider.type === undefined ? 'openai' : provider.type
  if (type !== 'openai' && type !== 'azure' && type !== 'anthropic' && type !== 'google') {
    throw new HarnessError('invalid-options', `provider "${name}" has unsupported type "${String(type)}"`)
  }
  return {
    name,
    type,
    baseUrl: provider.baseUrl,
    apiKey: provider.apiKey,
  }
}

function readModelIds(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((item): item is string => typeof item === 'string')
  if (raw && typeof raw === 'object') return Object.keys(raw as Record<string, unknown>)
  return []
}

/**
 * 只打包**项目实际用到的** provider 与模型。
 *
 * `inference` 会进每个会话的固定前缀，塞入未使用的 provider 只是白烧 token。
 */
/**
 * 顶层 `models[]` 登记表（`data/config.json`）→ `${provider}/${id}` 索引。
 *
 * 只取两个字段：显示名与输出上限。格式非法时静默跳过（登记表不是安全边界）。
 */
function modelRegistry(global: GlobalConfig): Map<string, { name?: string; maxTokens?: number }> {
  const registry = new Map<string, { name?: string; maxTokens?: number }>()
  const list = global.models
  if (!Array.isArray(list)) return registry

  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const entry = item as Record<string, unknown>
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    const provider = typeof entry.provider === 'string' ? entry.provider.trim() : ''
    if (!id || !provider) continue

    const spec: { name?: string; maxTokens?: number } = {}
    if (typeof entry.displayName === 'string' && entry.displayName.trim()) {
      spec.name = entry.displayName.trim()
    }
    if (typeof entry.maxTokens === 'number' && Number.isInteger(entry.maxTokens) && entry.maxTokens > 0) {
      spec.maxTokens = entry.maxTokens
    }
    registry.set(`${provider}/${id}`, spec)
  }
  return registry
}

/**
 * 角色选型 → `InferenceSpec`。
 *
 * `maxOutputTokens` 的两级来源（后者被前者覆盖）：
 * 1. `data/config.json` 顶层 `models[].maxTokens` —— 模型级默认；
 * 2. `project.json models.<role>.maxTokens` —— 角色级覆盖。
 *
 * 两级都没有时不写该字段，交给 SDK / provider 的默认值。
 */
export function buildInference(
  global: GlobalConfig,
  project: ProjectConfig,
  roles: readonly Role[] = ROLES,
): InferenceSpec {
  const providers = (global.providers ?? {}) as Record<string, unknown>
  const registry = modelRegistry(global)
  const used = new Map<string, Set<string>>()
  /** `${provider}/${model}` → 角色级 maxTokens 覆盖（冲突时取更小的，宁可少给） */
  const roleMaxTokens = new Map<string, number>()
  /** `${provider}/${model}` → 角色级思考强度（冲突时取先出现的） */
  const roleReasoning = new Map<string, string>()

  for (const role of roles) {
    const config = project.models[role]
    if (!config) continue
    const models = used.get(config.provider) ?? new Set<string>()
    models.add(config.model)
    used.set(config.provider, models)

    const key = `${config.provider}/${config.model}`
    if (config.maxTokens !== undefined) {
      const existing = roleMaxTokens.get(key)
      roleMaxTokens.set(
        key,
        existing === undefined ? config.maxTokens : Math.min(existing, config.maxTokens),
      )
    }
    if (config.reasoning !== undefined && !roleReasoning.has(key)) {
      roleReasoning.set(key, config.reasoning)
    }
  }

  if (used.size === 0) {
    throw new HarnessError('invalid-options', `project "${project.id}" uses no providers`)
  }

  const providerSpecs: ProviderSpec[] = []
  const modelSpecs: ModelSpec[] = []
  for (const [name, models] of used) {
    providerSpecs.push(readProvider(name, providers[name]))
    for (const model of models) {
      const registryEntry = registry.get(`${name}/${model}`)
      const maxOutputTokens = roleMaxTokens.get(`${name}/${model}`) ?? registryEntry?.maxTokens
      const reasoningEffort = roleReasoning.get(`${name}/${model}`)
      modelSpecs.push({
        id: model,
        provider: name,
        ...(registryEntry?.name === undefined ? {} : { name: registryEntry.name }),
        ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      })
    }
  }

  return {
    providers: providerSpecs,
    models: modelSpecs,
    defaultProvider: providerSpecs[0]!.name,
  }
}

/**
 * 校验配置里出现的 model 确实登记过（未登记时只告警，不阻断）。
 *
 * 登记来源优先用顶层 `models[]`（面板维护的新格式），
 * 顶层没有时才回退到旧格式 `providers.<name>.models`。
 */
export function listUnregisteredModels(global: GlobalConfig, project: ProjectConfig): string[] {
  const providers = (global.providers ?? {}) as Record<string, unknown>
  const declared = topLevelModelIds(global)
  const missing: string[] = []

  for (const role of ROLES) {
    const config = project.models[role]
    if (!config) continue

    if (declared.length > 0) {
      if (!declared.includes(config.model)) {
        missing.push(`${role}:${config.provider}/${config.model}`)
      }
      continue
    }

    const raw = providers[config.provider] as RawProvider | undefined
    const ids = readModelIds(raw?.models)
    if (ids.length > 0 && !ids.includes(config.model)) {
      missing.push(`${role}:${config.provider}/${config.model}`)
    }
  }
  return missing
}

/** 顶层 `models[]` 里的模型 id（格式非法时静默跳过，登记表不是安全边界） */
function topLevelModelIds(global: GlobalConfig): string[] {
  const list = global.models
  if (!Array.isArray(list)) return []
  const ids: string[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const id = (item as { id?: unknown }).id
    if (typeof id === 'string' && id.trim()) ids.push(id.trim())
  }
  return ids
}
