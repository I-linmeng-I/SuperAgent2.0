/**
 * ZCode 客户端生命周期包装。
 *
 * 职责：
 * - 管理 `ZCodeTransport` 进程生命周期与临时 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`；
 * - 统一处理 ZCode server → client 反向请求；
 * - 提供 `createSession` / `resumeSession` / `deleteSession`（降级 close）/
 *   `releaseUnderDirectory` / `listMcpServers` / `stop`。
 */

import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  HarnessError,
  type HarnessClient,
  type HarnessClientOptions,
  type HarnessModelInfo,
  type InferenceSpec,
  type McpServerInfo,
  type PermissionMode,
  type SessionHandle,
  type SessionMode,
  type SessionSpec,
} from '../types.js'
import { toZCodeHarnessError } from './errors.js'
import { transformZCodeCredential, zcodeRuntimeAuth } from './credentials.js'
import {
  buildPersonalProviderConfig,
  buildWorkspace,
  buildZCodeCreateParams,
  buildZCodeResumeParams,
  listBuiltinSubscriptionModels,
  matchedProviderRules,
  rememberProbedSubscriptionProviders,
  buildAccountProviderRegistration,
} from './options.js'
import {
  ZCODE_METHODS,
  ZCODE_RUNTIME_PREFERENCES,
  type ZCodeMcpListResult,
  type ZCodeMcpServerSpec,
  type ZCodeSessionSnapshot,
} from './protocol.js'
import { wrapZCodeSession } from './session.js'
import {
  ZCodeTransport,
  resolveZCodeLaunch,
  type ZCodeLaunchSpec,
} from './transport.js'

/** 探测账号 provider 是否注册成功用的假模型 id；ZCode 校验它会本地报「Model 不存在」而不联网。 */
const ZCODE_PROBE_MODEL_ID = '__superagent_probe__'

export interface ZCodeClientOptions extends HarnessClientOptions {
  /** 测试可注入自定义启动命令（如 fake app-server） */
  launch?: ZCodeLaunchSpec
  /** 自定义 MCP server 列表（强制 `scope: 'user'`） */
  mcpServers?: readonly ZCodeMcpServerSpec[]
  startupTimeoutMs?: number
  requestTimeoutMs?: number
}

/** 必答反向请求的统一处理器。 */
export function createZCodeServerRequestHandler(
  getPermissionMode: (sessionId?: string) => PermissionMode | undefined,
): (method: string, params: unknown) => unknown {
  return (method: string, params: unknown) => {
    switch (method) {
      case ZCODE_METHODS.requestRuntimePreferences:
        return ZCODE_RUNTIME_PREFERENCES
      case ZCODE_METHODS.readReplyLanguage:
        return { language: null }
      case ZCODE_METHODS.requestPermission: {
        const sid =
          typeof params === 'object' && params !== null
            ? (params as { sessionId?: string }).sessionId
            : undefined
        const mode = getPermissionMode(sid)
        return { decision: mode === 'allow-all' ? 'allow' : 'deny' }
      }
      case ZCODE_METHODS.requestUserInput:
        return { action: 'decline' }
      case ZCODE_METHODS.requestProviderRuntimeHeaders: {
        // start-plan / offpeak / highspeed 模式不需要 API key，只需注入 ZCode 登录 jwt 与标识头
        const auth = zcodeRuntimeAuth()
        return auth ? { headersApplied: true, requestAuth: auth } : { headersApplied: false }
      }
      case ZCODE_METHODS.requestOfficialMcpAuthHeaders:
        return { ok: false, reason: 'official_auth_unavailable' }
      case ZCODE_METHODS.requestCredentialCipher: {
        const record = (params ?? {}) as { requestId?: unknown; operation?: unknown; value?: unknown }
        const requestId = typeof record.requestId === 'string' ? record.requestId : ''
        const operation = typeof record.operation === 'string' ? record.operation : ''
        const value = typeof record.value === 'string' ? record.value : ''
        try {
          return { requestId, result: { ok: true, value: transformZCodeCredential(operation, value) } }
        } catch (error) {
          return {
            requestId,
            result: {
              ok: false,
              error: {
                code: 'CREDENTIAL_SECURE_STORAGE_UNAVAILABLE',
                message: error instanceof Error ? error.message : String(error),
              },
            },
          }
        }
      }
      default:
        return {}
    }
  }
}

export function createZCodeClient(options: ZCodeClientOptions): HarnessClient {
  const mode: SessionMode = options.mode ?? 'empty'
  const sessionPermissions = new Map<string, PermissionMode>()

  let resolvedLaunch: ZCodeLaunchSpec | undefined = options.launch
  const getLaunch = (): ZCodeLaunchSpec => {
    if (options.launch) return options.launch
    // 若尚未启动过 transport，每次动态解析，方便用户打开 ZCode 桌面端后直接重试生效
    if (!transport || !transport.isRunning) {
      resolvedLaunch = resolveZCodeLaunch()
    }
    return resolvedLaunch ?? resolveZCodeLaunch()
  }

  let transport: ZCodeTransport | undefined
  let providerConfigPath: string | undefined
  let providerConfigJson: string | undefined

  const serverRequestHandler = createZCodeServerRequestHandler((sid) =>
    sid ? sessionPermissions.get(sid) : undefined,
  )

  const writeProviderFile = async (json: string): Promise<string> => {
    const dir = join(tmpdir(), 'superagent-zcode')
    await mkdir(dir, { recursive: true })
    const file = providerConfigPath ?? join(dir, `provider-${randomUUID()}.json`)
    await writeFile(file, json, 'utf8')
    providerConfigPath = file
    providerConfigJson = json
    return file
  }

  /** 确保 transport 启动，且其加载的 personal provider 配置与当前 `inference` 一致。 */
  const ensureTransport = async (inference?: InferenceSpec): Promise<ZCodeTransport> => {
    let nextJson: string | undefined
    if (inference !== undefined) {
      nextJson = `${JSON.stringify(buildPersonalProviderConfig(inference), null, 2)}\n`
    }

    // 配置变更时重落盘并重启 transport，确保 ZCode Provider Registry 拿到新凭证/模型
    if (nextJson !== undefined && providerConfigJson !== undefined && nextJson !== providerConfigJson) {
      await writeProviderFile(nextJson)
      if (transport) {
        await transport.stop().catch(() => undefined)
        transport = undefined
      }
    }

    if (transport && transport.isRunning) return transport

    const file =
      nextJson !== undefined
        ? await writeProviderFile(nextJson)
        : (providerConfigPath ??
          (await writeProviderFile(
            `${JSON.stringify(
              {
                schemaVersion: 1,
                config: {
                  providerConfigRules: { providerRules: [] },
                  modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
                },
              },
              null,
              2,
            )}\n`,
          )))

    const nextTransport = new ZCodeTransport({
      launch: getLaunch(),
      env: {
        ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: file,
      },
      onServerRequest: serverRequestHandler,
      ...(options.startupTimeoutMs !== undefined
        ? { startupTimeoutMs: options.startupTimeoutMs }
        : {}),
      ...(options.requestTimeoutMs !== undefined
        ? { requestTimeoutMs: options.requestTimeoutMs }
        : {}),
    })

    await nextTransport.start()
    transport = nextTransport
    await registerAccountProvider(nextTransport, getLaunch().builtinConfigPath)
    return nextTransport
  }

  /**
   * 把 ZCode 账号订阅 provider 注册进 ZCode 的 Provider Registry。
   *
   * 没有账号登录凭证、或 builtin 配置没有 revision（如测试 fixture / 老版本）时直接跳过；
   * 注册失败一律静默，后续模型探测/调用自行降级。
   */
  const registerAccountProvider = async (
    active: ZCodeTransport,
    builtinConfigPath: string | undefined,
  ): Promise<void> => {
    const params = buildAccountProviderRegistration(builtinConfigPath)
    if (!params || !zcodeRuntimeAuth()) return
    try {
      await active.request(ZCODE_METHODS.providerUpdateAccountConfig, params)
      await active.request(ZCODE_METHODS.providerRefreshRegistry, {
        reason: 'provider-connectivity',
      })
    } catch {
      // 老版本没有该接口或 ZCode 未登录：跳过注册
    }
  }

  return {
    async createSession(spec: SessionSpec, inference: InferenceSpec): Promise<SessionHandle> {
      const launch = getLaunch()
      const params = buildZCodeCreateParams(spec, inference, {
        mode,
        ...(launch.builtinConfigPath ? { builtinConfigPath: launch.builtinConfigPath } : {}),
        ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}),
      })
      const active = await ensureTransport(inference)
      try {
        const snapshot = await active.request<ZCodeSessionSnapshot>(
          ZCODE_METHODS.sessionCreate,
          params,
        )
        const sid = snapshot.session.sessionId
        if (spec.permissionMode) sessionPermissions.set(sid, spec.permissionMode)

        await active.request(ZCODE_METHODS.sessionSubscribe, {
          sessionId: sid,
          deliveryKind: 'desktop-continuous',
        })

        return wrapZCodeSession({
          transport: active,
          snapshot,
          spec,
          ...(params.model ? { modelSelection: params.model } : {}),
          createFreshSession: () => {
            const { sessionId: _dropId, ...freshParams } = params
            return active.request<ZCodeSessionSnapshot>(ZCODE_METHODS.sessionCreate, freshParams)
          },
          onSessionIdChange: (prev, next) => {
            const perm = sessionPermissions.get(prev)
            sessionPermissions.delete(prev)
            if (perm) sessionPermissions.set(next, perm)
          },
          onClosed: (closedId) => {
            sessionPermissions.delete(closedId)
          },
        })
      } catch (error) {
        throw toZCodeHarnessError(error)
      }
    },

    async resumeSession(
      sessionId: string,
      spec: SessionSpec,
      inference: InferenceSpec,
    ): Promise<SessionHandle> {
      const launch = getLaunch()
      const params = buildZCodeResumeParams(sessionId, spec, inference, {
        mode,
        ...(launch.builtinConfigPath ? { builtinConfigPath: launch.builtinConfigPath } : {}),
        ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}),
      })
      const active = await ensureTransport(inference)
      try {
        const snapshot = await active.request<ZCodeSessionSnapshot>(
          ZCODE_METHODS.sessionResume,
          params,
        )
        const sid = snapshot.session.sessionId
        if (spec.permissionMode) sessionPermissions.set(sid, spec.permissionMode)

        await active.request(ZCODE_METHODS.sessionSubscribe, {
          sessionId: sid,
          deliveryKind: 'desktop-continuous',
        })

        return wrapZCodeSession({
          transport: active,
          snapshot,
          spec,
          onSessionIdChange: (prev, next) => {
            const perm = sessionPermissions.get(prev)
            sessionPermissions.delete(prev)
            if (perm) sessionPermissions.set(next, perm)
          },
          onClosed: (closedId) => {
            sessionPermissions.delete(closedId)
          },
        })
      } catch (error) {
        throw toZCodeHarnessError(error)
      }
    },

    async deleteSession(sessionId: string): Promise<void> {
      if (!sessionId || sessionId.trim() === '') {
        throw new HarnessError('invalid-options', 'sessionId 不能为空')
      }
      sessionPermissions.delete(sessionId)
      if (!transport || !transport.isRunning) return
      // ZCode Protocol 不提供删除磁盘会话接口，降级为 close
      try {
        await transport.request(ZCODE_METHODS.sessionClose, { sessionId })
      } catch (error) {
        throw toZCodeHarnessError(error)
      }
    },

    async releaseUnderDirectory(directory: string): Promise<void> {
      if (!directory || directory.trim() === '') return
      if (!transport || !transport.isRunning) return
      try {
        await transport.request(ZCODE_METHODS.sessionReleaseUnderDirectory, {
          directory: resolve(directory),
        })
      } catch (error) {
        throw toZCodeHarnessError(error)
      }
    },

    async listMcpServers(listOptions?: { workingDirectory?: string }): Promise<McpServerInfo[]> {
      const active = await ensureTransport()
      const dir = listOptions?.workingDirectory?.trim() || options.baseDirectory || process.cwd()
      try {
        const result = await active.request<ZCodeMcpListResult>(ZCODE_METHODS.mcpList, {
          workspace: buildWorkspace(dir),
        })
        const items = result.servers ?? result.items ?? []
        return items.map((server) => {
          const source = server.source ?? server.scope
          const type = server.type ?? server.transport
          const enabled =
            typeof server.enabled === 'boolean'
              ? server.enabled
              : typeof server.configuredEnabled === 'boolean'
                ? server.configuredEnabled
                : undefined
          return {
            name: server.name,
            ...(typeof source === 'string' ? { source } : {}),
            ...(typeof type === 'string' ? { type } : {}),
            ...(enabled !== undefined ? { enabled } : {}),
          }
        })
      } catch (error) {
        throw toZCodeHarnessError(error)
      }
    },

    async listSubscriptionModels(): Promise<HarnessModelInfo[]> {
      const rules = matchedProviderRules(getLaunch().builtinConfigPath)
      const fallback = listBuiltinSubscriptionModels(getLaunch().builtinConfigPath)
      if (rules.length === 0) return fallback

      // 用不存在的哨兵模型逐个探测账号 provider：ZCode 本地校验先报「Provider 不存在」(未注册) 或
      // 「Model 不存在」(provider 已注册)，不发网络请求，因此能区分哪些订阅真的生效。
      try {
        const active = await ensureTransport()
        const workspace = buildWorkspace(options.baseDirectory || process.cwd())
        const registered: string[] = []
        for (const rule of rules) {
          try {
            await active.request(ZCODE_METHODS.providerTestModelConnectivity, {
              workspace,
              selection: { providerId: rule.providerId, modelId: ZCODE_PROBE_MODEL_ID },
            })
            registered.push(rule.providerId)
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            if (message.includes('中不存在 Provider')) continue
            if (message.includes('中不存在 Model')) registered.push(rule.providerId)
            else throw error
          }
        }
        rememberProbedSubscriptionProviders(registered)
        if (registered.length === 0) return []
        const seen = new Set<string>()
        const models: HarnessModelInfo[] = []
        for (const rule of rules) {
          if (!registered.includes(rule.providerId)) continue
          for (const id of rule.modelIds) {
            if (seen.has(id)) continue
            seen.add(id)
            models.push({ id })
          }
        }
        return models
      } catch {
        // 旧版 ZCode 没有该探测接口或启动失败：退回 builtin 静态清单
        return fallback
      }
    },

    async stop(): Promise<Error[]> {
      const errors: Error[] = []
      sessionPermissions.clear()

      if (transport) {
        const current = transport
        transport = undefined
        try {
          await current.stop()
        } catch (error) {
          errors.push(error instanceof Error ? error : new Error(String(error)))
        }
      }

      if (providerConfigPath) {
        const file = providerConfigPath
        providerConfigPath = undefined
        providerConfigJson = undefined
        try {
          await rm(file, { force: true })
        } catch (error) {
          errors.push(error instanceof Error ? error : new Error(String(error)))
        }
      }

      return errors
    },
  }
}
