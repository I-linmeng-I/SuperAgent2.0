/**
 * 会话选项装配与校验。
 * 设计见 docs/framework.md §4.5。
 *
 * 边界：只把领域规格翻译成 SDK 选项，并做参数合法性校验。
 * 不创建会话、不调用网络、不读磁盘。
 */

import type { CreateSessionOptions } from '@microsoft/copilot-sdk'

import {
  HarnessError,
  type InferenceSpec,
  type SessionMode,
  type SessionSpec,
  type SystemMessageSpec,
  type ToolArrayLike,
  type ToolFilter,
} from '../types.js'

/** 会话名最大长度（UTF-16 code units）。 */
const NAME_MAX_LENGTH = 100

/** 控制字符判定（C0 与 DEL）。 */
const CONTROL_CHAR = /[\u0000-\u001F\u007F]/

/** 校验 BYOK 推理配置。不合法直接抛 `HarnessError`。 */
export function validateInference(spec: InferenceSpec): void {
  if (spec.subscription !== undefined) {
    if (!spec.subscription.model || spec.subscription.model.trim() === '') {
      throw new HarnessError('invalid-options', 'inference.subscription.model 不能为空')
    }
    // 订阅模式不注入 BYOK；额外附带的 providers/models 也允许（由适配器忽略）
    if (spec.providers.length === 0 && spec.models.length === 0) return
  }
  if (spec.providers.length === 0) {
    throw new HarnessError('invalid-options', 'inference.providers 不能为空')
  }
  if (spec.models.length === 0) {
    throw new HarnessError('invalid-options', 'inference.models 不能为空')
  }
  if (!spec.defaultProvider || spec.defaultProvider.trim() === '') {
    throw new HarnessError('invalid-options', 'inference.defaultProvider 不能为空')
  }

  const providerNames = new Set<string>()
  for (const provider of spec.providers) {
    if (!provider.name || provider.name.trim() === '') {
      throw new HarnessError('invalid-options', 'provider.name 不能为空')
    }
    if (!provider.baseUrl || provider.baseUrl.trim() === '') {
      throw new HarnessError('invalid-options', `provider "${provider.name}" 缺 baseUrl`)
    }
    providerNames.add(provider.name)
  }

  if (!providerNames.has(spec.defaultProvider)) {
    throw new HarnessError(
      'invalid-options',
      `defaultProvider "${spec.defaultProvider}" 不在 providers 列表中`,
    )
  }

  for (const model of spec.models) {
    if (!model.id || model.id.trim() === '') {
      throw new HarnessError('invalid-options', 'model.id 不能为空')
    }
    if (!providerNames.has(model.provider)) {
      throw new HarnessError(
        'invalid-options',
        `model "${model.id}" 的 provider "${model.provider}" 不在 providers 列表中`,
      )
    }
  }
}

/** 校验会话名。不合法直接抛 `HarnessError`。 */
export function validateSessionName(name: string): void {
  if (name.trim() === '') {
    throw new HarnessError('invalid-options', 'session.name 不能为空')
  }
  if (name !== name.trim()) {
    throw new HarnessError('invalid-options', 'session.name 不能有首尾空白')
  }
  if (name.length > NAME_MAX_LENGTH) {
    throw new HarnessError(
      'invalid-options',
      `session.name 超过 ${NAME_MAX_LENGTH} 个 UTF-16 units`,
    )
  }
  if (CONTROL_CHAR.test(name)) {
    throw new HarnessError('invalid-options', 'session.name 不能含控制字符')
  }
  if (name.includes('"')) {
    throw new HarnessError('invalid-options', 'session.name 不能含双引号')
  }
}

/**
 * 把工具过滤声明归一化成 `string[]`。
 *
 * 裸数组原样拷贝（不重排）；带 `toArray()` 的工具集对象取其 `toArray()` 结果。
 */
export function toToolArray(filter: ToolFilter): string[] {
  if (Array.isArray(filter)) return [...filter]
  return (filter as ToolArrayLike).toArray()
}

/** 把领域系统消息规格翻译成 SDK 结构。 */
function buildSystemMessage(spec: SystemMessageSpec): Record<string, unknown> {
  const mode = spec.mode ?? 'append'
  if (mode === 'customize') {
    return { mode, sections: spec.content ?? '' }
  }
  return { mode, content: spec.content ?? '' }
}

/**
 * 构造 `CreateSessionOptions`。
 *
 * - `mode: "empty"` 下 `availableTools` 必需（可为空数组）；缺失时报 `invalid-options`。
 * - `mode: "coding-agent"` 下可不传工具集：不写 `tools` 字段即全开（docs/harness-capabilities.md §3.5）。
 */
export function buildSessionOptions(
  spec: SessionSpec,
  inference: InferenceSpec,
  mode: SessionMode = 'empty',
): CreateSessionOptions {
  validateInference(inference)

  if (mode === 'empty' && spec.availableTools === undefined) {
    throw new HarnessError(
      'invalid-options',
      'mode: "empty" 下必须显式提供 availableTools（可为空数组）',
    )
  }

  if (spec.name !== undefined) validateSessionName(spec.name)

  const subscription = inference.subscription
  // 关闭 CAPI 后运行时要求显式选模型：缺省取 `inference.models` 首个模型。
  // 订阅模式下由订阅清单决定，缺省取订阅声明里的模型。
  const model = spec.model ?? (subscription !== undefined ? subscription.model : inference.models[0]?.id)
  if (model === undefined || model.trim() === '') {
    throw new HarnessError('invalid-options', 'inference 至少需要一个模型')
  }

  // 思考强度是**会话级**字段，取所选模型声明的值（`config/resolve.ts` 按角色写入）。
  const reasoningEffort =
    subscription !== undefined
      ? subscription.reasoningEffort
      : inference.models.find((entry) => entry.id === model)?.reasoningEffort

  // 两个字段共用 SDK 的 `filesystem` 块，必须合并写，否则后写的会覆盖前写的。
  const filesystem =
    spec.additionalDirectories === undefined && spec.trackFileChanges === undefined
      ? undefined
      : {
          ...(spec.additionalDirectories === undefined
            ? {}
            : { additionalDirectories: [...spec.additionalDirectories] }),
          ...(spec.trackFileChanges === undefined
            ? {}
            : { trackFileChanges: spec.trackFileChanges }),
        }

  const tools =
    spec.availableTools === undefined && spec.excludedTools === undefined
      ? undefined
      : {
          ...(spec.availableTools === undefined
            ? {}
            : { availableTools: toToolArray(spec.availableTools) }),
          ...(spec.excludedTools === undefined
            ? {}
            : { excludedTools: toToolArray(spec.excludedTools) }),
        }

  const options: CreateSessionOptions = {
    // BYOK 会话必须显式关闭 CAPI：SDK 硬约束，`inference.defaultProvider`
    // 要求有效的 `github.capi.enabled: false`（types.d.ts:3101、rpc.d.ts:33320）。
    // 订阅模式反过来必须保留 CAPI（默认开启），否则用的是 BYOK 而不是软件订阅。
    ...(subscription !== undefined ? {} : { github: { capi: { enabled: false } } }),
    model,
    ...(spec.enableConfigDiscovery === undefined
      ? {}
      : { enableConfigDiscovery: spec.enableConfigDiscovery }),
    ...(spec.disabledMcpServers === undefined || spec.disabledMcpServers.length === 0
      ? {}
      : { mcp: { disabledServers: [...spec.disabledMcpServers] } }),
    ...(tools === undefined ? {} : { tools }),
    ...(subscription !== undefined
      ? reasoningEffort === undefined
        ? {}
        : { inference: { reasoningEffort } }
      : {
          inference: {
            providers: inference.providers.map((provider) => ({
              name: provider.name,
              baseUrl: provider.baseUrl,
              ...(provider.type === undefined ? {} : { type: provider.type }),
              ...(provider.apiKey === undefined ? {} : { apiKey: provider.apiKey }),
              ...(provider.headers === undefined ? {} : { headers: provider.headers }),
            })),
            models: inference.models.map((entry) => ({
              id: entry.id,
              provider: entry.provider,
              ...(entry.name === undefined ? {} : { name: entry.name }),
              ...(entry.wireModel === undefined ? {} : { wireModel: entry.wireModel }),
              // 上下文窗口同值写两个字段：CLI 的压缩阈值优先取 maxPromptTokens，
              // 只写 maxContextWindowTokens 的话压缩仍按默认 128K 触发。单轮输出上限不声明，全交 provider。
              ...(entry.contextLength === undefined
                ? {}
                : {
                    maxContextWindowTokens: entry.contextLength,
                    maxPromptTokens: entry.contextLength,
                  }),
              // BYOK 模型默认不支持推理力度：不声明的话 SDK 会把这个值当无效丢掉。
              ...(entry.reasoningEffort === undefined
                ? {}
                : { capabilities: { supports: { reasoningEffort: true } } }),
            })),
            defaultProvider: inference.defaultProvider,
            ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
          },
        }),
    instructions: {
      skipCustomInstructions: spec.skipCustomInstructions ?? true,
    },
    ...(spec.sessionId === undefined ? {} : { sessionId: spec.sessionId }),
    ...(spec.name === undefined ? {} : { name: spec.name }),
    ...(spec.workingDirectory === undefined ? {} : { workingDirectory: spec.workingDirectory }),
    ...(spec.permissionMode === undefined
      ? {}
      : { permissions: { mode: spec.permissionMode } }),
    ...(spec.systemMessage === undefined
      ? {}
      : { systemMessage: buildSystemMessage(spec.systemMessage) }),
    ...(filesystem === undefined ? {} : { filesystem }),
  }

  return options
}
