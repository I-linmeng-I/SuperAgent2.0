/**
 * 角色选型解析（docs/framework.md §4.1 `config/resolve.ts`）。
 *
 * `project.json models.<role>` → 可调用目标；`data/config.json providers` → `InferenceSpec`。
 * 边界：只解析与校验，不建会话、不调模型。
 */

import { HarnessError } from '../domain/errors.js'
import type { GlobalConfig } from './global.js'
import { resolveRoleHarness, type ProjectConfig } from './project.js'
import { isSoftwareSubscriptionProvider } from './defaults.js'
import type { InferenceSpec, ModelSpec, ProviderSpec } from '../harness/types.js'
import type { Role } from '../agents/runtime.js'

const ROLES: readonly Role[] = ['router', 'planner', 'worker', 'memory']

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
 * 只取两个字段：显示名与上下文窗口。格式非法时静默跳过（登记表不是安全边界）。
 */
function modelRegistry(global: GlobalConfig): Map<string, { name?: string; contextLength?: number }> {
  const registry = new Map<string, { name?: string; contextLength?: number }>()
  const list = global.models
  if (!Array.isArray(list)) return registry

  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const entry = item as Record<string, unknown>
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    const provider = typeof entry.provider === 'string' ? entry.provider.trim() : ''
    if (!id || !provider) continue

    const spec: { name?: string; contextLength?: number } = {}
    if (typeof entry.displayName === 'string' && entry.displayName.trim()) {
      spec.name = entry.displayName.trim()
    }
    if (
      typeof entry.contextLength === 'number' &&
      Number.isInteger(entry.contextLength) &&
      entry.contextLength > 0
    ) {
      spec.contextLength = entry.contextLength
    }
    registry.set(`${provider}/${id}`, spec)
  }
  return registry
}

/**
 * 角色选型 → `InferenceSpec`。
 *
 * `contextLength` 的两级来源（后者被前者覆盖）：
 * 1. `data/config.json` 顶层 `models[].contextLength` —— 模型级默认；
 * 2. `project.json models.<role>.contextLength` —— 角色级覆盖。
 *
 * 两级都没有时不写该字段，交给 SDK / provider 的默认值。单轮输出上限不在此列（全交 provider）。
 */
export function buildInference(
  global: GlobalConfig,
  project: ProjectConfig,
  roles: readonly Role[] = ROLES,
): InferenceSpec {
  const providers = (global.providers ?? {}) as Record<string, unknown>
  const registry = modelRegistry(global)
  const used = new Map<string, Set<string>>()
  /** `${provider}/${model}` → 角色级 contextLength 覆盖（冲突时取更小的，宁可少给） */
  const roleContextLength = new Map<string, number>()
  /** `${provider}/${model}` → 角色级思考强度（冲突时取先出现的） */
  const roleReasoning = new Map<string, string>()
  /** 订阅供应商：不注入 BYOK，只记会话模型 */
  let subscription: InferenceSpec['subscription']

  for (const role of roles) {
    const config = project.models[role]
    if (!config) continue

    // Antigravity 不允许自带运营商 / API key：即便配置里残留 BYOK provider，也一律按软件订阅处理
    if (isSoftwareSubscriptionProvider(config.provider) || resolveRoleHarness(project, role) === 'antigravity') {
      subscription ??= {
        model: config.model,
        ...(config.reasoning === undefined ? {} : { reasoningEffort: config.reasoning }),
      }
      continue
    }

    const models = used.get(config.provider) ?? new Set<string>()
    models.add(config.model)
    used.set(config.provider, models)

    const key = `${config.provider}/${config.model}`
    if (config.contextLength !== undefined) {
      const existing = roleContextLength.get(key)
      roleContextLength.set(
        key,
        existing === undefined ? config.contextLength : Math.min(existing, config.contextLength),
      )
    }
    if (config.reasoning !== undefined && !roleReasoning.has(key)) {
      roleReasoning.set(key, config.reasoning)
    }
  }

  if (used.size === 0 && subscription === undefined) {
    throw new HarnessError('invalid-options', `project "${project.id}" uses no providers`)
  }

  const providerSpecs: ProviderSpec[] = []
  const modelSpecs: ModelSpec[] = []
  for (const [name, models] of used) {
    providerSpecs.push(readProvider(name, providers[name]))
    for (const model of models) {
      const registryEntry = registry.get(`${name}/${model}`)
      const contextLength = roleContextLength.get(`${name}/${model}`) ?? registryEntry?.contextLength
      const reasoningEffort = roleReasoning.get(`${name}/${model}`)
      modelSpecs.push({
        id: model,
        provider: name,
        ...(registryEntry?.name === undefined ? {} : { name: registryEntry.name }),
        ...(contextLength === undefined ? {} : { contextLength }),
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      })
    }
  }

  return {
    providers: providerSpecs,
    models: modelSpecs,
    defaultProvider: providerSpecs[0]?.name ?? '',
    ...(subscription === undefined ? {} : { subscription }),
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
  const declared = topLevelModelKeys(global)
  const missing: string[] = []

  for (const role of ROLES) {
    const config = project.models[role]
    if (!config) continue
    // 订阅模型按 harness 动态拉取，不在 `models[]` 登记表里，不能误报未登记
    if (isSoftwareSubscriptionProvider(config.provider) || resolveRoleHarness(project, role) === 'antigravity') {
      continue
    }

    if (declared.length > 0) {
      // 同一个模型 id 可以在不同供应商各登记一行，所以按 `供应商/模型` 判定
      if (!declared.includes(`${config.provider}/${config.model}`)) {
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

/**
 * 顶层 `models[]` 的 `供应商/模型` 键（格式非法时静默跳过，登记表不是安全边界）。
 *
 * 用组合键而不是裸 id：同名模型可以挂在多个供应商下，各带自己的显示名。
 */
function topLevelModelKeys(global: GlobalConfig): string[] {
  const list = global.models
  if (!Array.isArray(list)) return []
  const keys: string[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const entry = item as { id?: unknown; provider?: unknown }
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    const provider = typeof entry.provider === 'string' ? entry.provider.trim() : ''
    if (!id || !provider) continue
    keys.push(`${provider}/${id}`)
  }
  return keys
}
