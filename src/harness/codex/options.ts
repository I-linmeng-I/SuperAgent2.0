/**
 * Codex 会话选项翻译、环境构造与隔离 CODEX_HOME 准备。
 *
 * 边界：只做领域规格 → Codex SDK 选项与最小隔离目录的翻译，不启动子进程、不发网络请求。
 * 实测约束见 `docs/test/harness-codex.md` §5–§6 与 `docs/harness-adapter-pitfalls.md` §8。
 */

import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

import type {
  CodexOptions,
  ModelReasoningEffort,
  SandboxMode,
  ThreadOptions,
} from '@openai/codex-sdk'

import {
  HarnessError,
  type InferenceSpec,
  type ModelSpec,
  type ProviderSpec,
  type SessionMode,
  type SessionSpec,
} from '../types.js'
import { toToolArray, validateInference, validateSessionName } from '../copilot/options.js'

const REQUIRED_NO_PROXY = ['127.0.0.1', 'localhost', '::1'] as const

const CODEX_EFFORTS = new Map<string, ModelReasoningEffort>([
  ['minimal', 'low'],
  ['minimum', 'low'],
  ['low', 'medium'],
  ['medium', 'high'],
  ['mid', 'high'],
  ['high', 'xhigh'],
  ['xhigh', 'max'],
  ['max', 'max'],
])

/** Codex 仅支持 OpenAI 兼容协议（或原生 ChatGPT 账号登录态），不支持 anthropic / google / azure / winml。 */
export function isProviderSupportedByCodex(type: string | undefined): boolean {
  return type === undefined || type === 'openai'
}

/**
 * 把领域 `reasoningEffort` 映射到 Codex `ModelReasoningEffort`。
 *
 * 已开启的推理档位统一上调一档，最高为 max；关闭或未设置时省略。
 */
export function mapCodexReasoningEffort(
  effort: string | undefined,
): ModelReasoningEffort | undefined {
  return CODEX_EFFORTS.get(effort?.trim().toLowerCase() ?? '')
}

/** 合并 `NO_PROXY` 值，确保本地回环不被代理吞掉。 */
function ensureLoopbackNoProxy(existing: string | undefined): string {
  const parts = (existing ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  const lowerSet = new Set(parts.map((item) => item.toLowerCase()))
  for (const required of REQUIRED_NO_PROXY) {
    if (!lowerSet.has(required)) {
      parts.push(required)
      lowerSet.add(required)
    }
  }
  return parts.join(',')
}

/**
 * 构造传给 `@openai/codex-sdk` `CodexOptions.env` 的完整环境变量。
 *
 * SDK 的 `env` 是**整体替换**而非合并，因此必须基于 `baseEnv` 完整复制（保留 `PATH`/`SystemRoot`/`TEMP`），
 * 覆写 `CODEX_HOME`，并保证 `NO_PROXY` / `no_proxy` 包含本地回环地址。
 */
export function buildCodexEnv(
  codexHome: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (typeof value === 'string') {
      result[key] = value
    }
  }
  result.CODEX_HOME = resolve(codexHome)
  const noProxy = ensureLoopbackNoProxy(result.NO_PROXY || result.no_proxy)
  result.NO_PROXY = noProxy
  result.no_proxy = noProxy
  return result
}

/**
 * 生成隔离 `CODEX_HOME` 的最小 `config.toml`。
 *
 * Windows 上必须自带 `[windows] sandbox = "elevated"`，否则所有命令（含只读）一律 `blocked by policy`。
 */
export function buildCodexConfigToml(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    return '[windows]\nsandbox = "elevated"\n'
  }
  return '# SuperAgent isolated CODEX_HOME\n'
}

export interface PrepareCodexHomeOptions {
  platform?: NodeJS.Platform
  /** 源 `auth.json` 路径；默认 `~/.codex/auth.json` */
  sourceAuthPath?: string
}

/**
 * 准备稳定的隔离 `CODEX_HOME` 目录（非 `%TEMP%`，避免 `Refusing to create helper binaries under temporary dir`）。
 *
 * 幂等：仅在缺失时写入最小 `config.toml` 与复制 `auth.json`。
 */
export async function prepareCodexHome(
  codexHome: string,
  options: PrepareCodexHomeOptions = {},
): Promise<string> {
  const resolved = resolve(codexHome)
  await mkdir(resolved, { recursive: true })

  const configPath = join(resolved, 'config.toml')
  if (!existsSync(configPath)) {
    await writeFile(configPath, buildCodexConfigToml(options.platform), 'utf8')
  }

  const targetAuth = join(resolved, 'auth.json')
  const sourceAuth = options.sourceAuthPath ?? join(homedir(), '.codex', 'auth.json')
  if (!existsSync(targetAuth) && existsSync(sourceAuth)) {
    await copyFile(sourceAuth, targetAuth)
  }

  return resolved
}

/**
 * `@openai/codex-sdk` `CodexOptions.config`（会展平成 CLI 的 `--config key=value`）。
 * SDK 只导出 `CodexOptions`，这里就地取它的 config 字段类型，避免自造重复契约。
 */
export type CodexSdkConfig = NonNullable<CodexOptions['config']>

/** BYOK 时在 Codex 里自建并选用的 provider id（刻意不等于内置的 `openai`）。 */
export const CODEX_BYOK_PROVIDER_ID = 'superagent'

/**
 * BYOK（第三方 OpenAI 兼容端点）下禁用 Codex 的「远程压缩 v2」，退回本地压缩。
 *
 * 内置 `openai` provider 的 display name 恰好是 `"OpenAI"`，Codex 据此把
 * `remote_compaction` 默认判为 `v2`（见 model-provider/src/capabilities.rs：
 * `if info.is_openai() … { V2 } else { Unsupported }`）。上下文超限时它会向
 * `{baseUrl}/responses` 发 `compaction_trigger` 并断言「恰好一个 compaction 输出」，
 * 第三方端点返回 0 个 →
 * `Fatal: remote compaction v2 expected exactly one compaction output item, got 0 from 2 output items`。
 *
 * 又因为 `model_providers.openai` 这个 key 在 Codex 合并配置时**只接受 `model_catalog_url`**
 * （其余字段包括 `capabilities` 被丢弃），无法用 config.toml 覆盖内置 openai 的能力，
 * 所以这里注册一个 `name` 非 `"OpenAI"` 的自定义 provider，并显式
 * `remote_compaction = "unsupported"`，让 Codex 走本地压缩路径。
 */
export function buildCodexProviderConfig(baseUrl: string): CodexSdkConfig {
  return {
    model_provider: CODEX_BYOK_PROVIDER_ID,
    model_providers: {
      [CODEX_BYOK_PROVIDER_ID]: {
        name: 'superagent-byok',
        base_url: baseUrl,
        wire_api: 'responses',
        env_key: 'CODEX_API_KEY',
        capabilities: { remote_compaction: 'unsupported' },
      },
    },
  }
}

export interface CodexCompiledSessionConfig {
  threadOptions: ThreadOptions
  /** BYOK provider 凭证；未提供时走 `auth.json` 的 ChatGPT 账号登录态 */
  baseUrl?: string
  apiKey?: string
  /** 追加给 SDK `CodexOptions.config` 的 `--config` 覆盖（BYOK 下用于关掉远程压缩） */
  sdkConfig?: CodexSdkConfig
  /** 模型声明的上下文窗口上限（用于精确上报 ContextUsage，不估算） */
  contextLength?: number
}

function resolveTargetModel(
  spec: SessionSpec,
  inference: InferenceSpec,
): { modelSpec: ModelSpec; provider: ProviderSpec } {
  const modelId = spec.model?.trim() || inference.models[0]?.id
  if (!modelId) {
    throw new HarnessError('invalid-options', 'Codex 必须显式指定模型（spec.model 或 inference.models[0]）')
  }
  const modelSpec = inference.models.find((m) => m.id === modelId)
  if (!modelSpec) {
    throw new HarnessError('invalid-options', `模型 "${modelId}" 未在 InferenceSpec.models 中声明`)
  }
  const provider = inference.providers.find((p) => p.name === modelSpec.provider)
  if (!provider) {
    throw new HarnessError('invalid-options', `模型 "${modelId}" 指向的 provider "${modelSpec.provider}" 不存在`)
  }
  if (!isProviderSupportedByCodex(provider.type)) {
    throw new HarnessError(
      'invalid-options',
      `Codex 不支持 provider "${provider.name}" 的协议类型 "${provider.type}"（仅支持 openai）`,
    )
  }
  return { modelSpec, provider }
}

/**
 * 把领域 `SessionSpec` + `InferenceSpec` + `SessionMode` 翻译为 Codex `ThreadOptions` 与 BYOK 参数。
 */
export function buildCodexSessionConfig(
  spec: SessionSpec,
  inference: InferenceSpec,
  mode: SessionMode,
): CodexCompiledSessionConfig {
  validateInference(inference)
  if (spec.name !== undefined) validateSessionName(spec.name)

  // 订阅模式：用 Codex 自己登录的账号（隔离 home 的 auth.json），不注入任何 BYOK 凭证；
  // 模型取会话显式指定，缺省用订阅声明里的模型（与 BYOK 共享同一套会话参数）。
  const subscription = inference.subscription
  let wireModel: string
  let reasoningEffort: ModelReasoningEffort | undefined
  let provider: ProviderSpec | undefined
  let contextLength: number | undefined
  if (subscription !== undefined && inference.providers.length === 0) {
    wireModel = (spec.model?.trim() || subscription.model).trim()
    if (!wireModel) {
      throw new HarnessError(
        'invalid-options',
        'Codex 订阅模式必须显式指定模型（spec.model 或 inference.subscription.model）',
      )
    }
    reasoningEffort = mapCodexReasoningEffort(subscription.reasoningEffort)
  } else {
    const resolved = resolveTargetModel(spec, inference)
    provider = resolved.provider
    wireModel = resolved.modelSpec.wireModel?.trim() || resolved.modelSpec.id
    reasoningEffort = mapCodexReasoningEffort(resolved.modelSpec.reasoningEffort)
    contextLength = resolved.modelSpec.contextLength
  }

  // Manager（empty）：OS 级 read-only + 禁网 + 禁搜索 + never 审批（零人工交互挂起）
  // Worker（coding-agent）：allow-all 下开 workspace-write，否则保守 read-only；approval 恒为 never 防卡死
  const sandboxMode: SandboxMode =
    mode === 'coding-agent' && spec.permissionMode === 'allow-all'
      ? 'workspace-write'
      : 'read-only'

  const workingDirectory = spec.workingDirectory ? resolve(spec.workingDirectory) : undefined
  const additionalDirectories =
    mode === 'coding-agent' && spec.additionalDirectories && spec.additionalDirectories.length > 0
      ? spec.additionalDirectories.map((dir) => resolve(dir))
      : undefined

  const threadOptions: ThreadOptions = {
    model: wireModel,
    sandboxMode,
    approvalPolicy: 'never',
    networkAccessEnabled: sandboxMode === 'workspace-write',
    webSearchMode: sandboxMode === 'workspace-write' ? 'live' : 'disabled',
    skipGitRepoCheck: true,
    ...(workingDirectory ? { workingDirectory } : {}),
    ...(additionalDirectories ? { additionalDirectories } : {}),
    ...(reasoningEffort ? { modelReasoningEffort: reasoningEffort } : {}),
  }

  // 仅当 provider 同时给出 apiKey 与 baseUrl 时才启用 BYOK；订阅态留空走 auth.json ChatGPT 账号
  const apiKey = provider?.apiKey?.trim() || undefined
  const baseUrl = apiKey && provider?.baseUrl?.trim() ? provider.baseUrl.trim() : undefined

  // BYOK 端点都是第三方 OpenAI 兼容服务，不支持 Responses 的远程压缩，显式退回本地压缩
  const providerConfig = baseUrl ? buildCodexProviderConfig(baseUrl) : undefined
  const sdkConfig = mode === 'empty' && spec.availableTools !== undefined && toToolArray(spec.availableTools).length === 0
    ? {
        ...providerConfig,
        project_doc_max_bytes: 0,
        features: {
          shell_tool: false,
          unified_exec: false,
          apps: false,
          plugins: false,
          multi_agent: false,
          multi_agent_v2: false,
          view_image: false,
          image_generation: false,
          sleep_tool: false,
          goals: false,
          default_mode_request_user_input: false,
        },
      }
    : providerConfig

  return {
    threadOptions,
    ...(baseUrl ? { baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(sdkConfig ? { sdkConfig } : {}),
    ...(contextLength !== undefined ? { contextLength } : {}),
  }
}
