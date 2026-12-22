/**
 * Antigravity 客户端生命周期包装（全部角色走 ACP）。
 *
 * 单个 `agy acp --gemini-dir <隔离目录>` 进程承载会话，按需按 agent 派生独立进程：
 * - 声明了工具白名单 / 零工具角色的会话（router / planner / memory、复述短轮的只读清单等）→
 *   生成自定义 agent（隔离 `--gemini-dir/config/agents/<name>/agent.md`），系统提示词走
 *   agent 正文（`replace` 独占 system / `append` 默认 system + 正文），`tools` 严格按白名单；
 * - 未声明工具白名单（工人默认全工具）→ 默认 agent，系统提示词走
 *   `session/new` 的 `_meta.antigravity.systemPrompt.append`；
 * - 本机自定义模型插件代理（Antigravity App，默认 `127.0.0.1:50999`）在跑时，`agy models` /
 *   `agy acp` 走代理端点（`CLOUD_CODE_URL` / `--cloud_code_endpoint`），目录与 ACP 模型选项
 *   会多出 `custom-*` 自定义模型（如 `custom-gpt-4o`）；代理不在时回退默认端点只列内置模型。
 *
 * 会话生命周期：`session/new` / `session/load`（回放历史重建回退点）/ `session/prompt` /
 * `session/fork`（按轮排除式回退，新 sessionId 交回 RuntimeRouter）/ `session/close`；
 * 权限反向请求按 `permissionMode` 自动 allow / deny；删会话用 `agy conversations clean`。
 *
 * 边界：只管会话生命周期与参数装配，不发业务判断；协议细节在 transport / session。
 */

import { mkdir, writeFile } from 'node:fs/promises'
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
  type SessionSpec,
} from '../types.js'
import { toAntigravityHarnessError } from './errors.js'
import {
  ANTIGRAVITY_CLOUD_CODE_URL_ENV,
  ANTIGRAVITY_PROXY_PROBE_TIMEOUT_MS,
  ANTIGRAVITY_PROXY_URL,
  detectAntigravityLocalProxy,
  type AntigravityLocalProxy,
} from './local-proxy.js'
import {
  resolveAntigravityLaunch,
  type AntigravityLaunchSpec,
  type ResolveAntigravityLaunchOptions,
} from './locate.js'
import {
  buildAntigravityAcpAgent,
  buildAntigravityAcpSystemPromptMeta,
  parseAntigravityModels,
  resolveAntigravityModel,
  type AntigravityModelSelection,
} from './options.js'
import {
  ANTIGRAVITY_ACP_METHODS,
  type AntigravityAcpUpdate,
  type AntigravityConfigOption,
  type AntigravitySessionNewResult,
} from './protocol.js'
import {
  createAntigravityServerRequestHandler,
  wrapAntigravityAcpSession,
} from './session.js'
import {
  AntigravityAcpTransport,
  execAntigravityCommand,
  type AntigravityAcpTransportOptions,
} from './transport.js'

export interface AntigravityClientOptions extends HarnessClientOptions {
  /** 显式启动方式（测试注入 fake CLI 用）；省略时动态解析 */
  launch?: AntigravityLaunchSpec
  locateOptions?: ResolveAntigravityLaunchOptions
  startupTimeoutMs?: number
  requestTimeoutMs?: number
  /** 本机自定义模型插件代理地址；缺省 `http://127.0.0.1:50999` */
  proxyUrl?: string
  proxyProbeTimeoutMs?: number
  /** 测试可注入本机代理探测，避免真连端口 */
  detectProxy?: () => Promise<AntigravityLocalProxy | undefined>
  /** 测试可注入 `agy models` 执行器，避免真起进程 */
  execModels?: (
    launch: AntigravityLaunchSpec,
    env?: Record<string, string>,
  ) => Promise<string>
}

interface TrackedSession {
  handle: SessionHandle
  workingDirectory: string
}

/** 把期望模型 / 思考档应用到 ACP 会话（`session/set_config_option`）。 */
async function applyAntigravityModelConfig(
  transport: AntigravityAcpTransport,
  sessionId: string,
  configOptions: readonly AntigravityConfigOption[] | undefined,
  model: AntigravityModelSelection,
): Promise<void> {
  const options = configOptions ?? []

  if (model.base !== undefined) {
    const modelOption = options.find((option) => option.id === 'model')
    if (modelOption) {
      const offered = (modelOption.options ?? []).map((option) => option.value)
      if (offered.length > 0 && !offered.includes(model.base)) {
        const customHint = model.base.startsWith('custom-')
          ? '（自定义模型需要 Antigravity App 与本机自定义模型插件代理运行）'
          : ''
        throw new HarnessError(
          'model-not-found',
          `Antigravity 当前账号没有模型 "${model.requestedModel}" 可用${customHint}（可选：${offered.join(' / ')}）`,
        )
      }
      if (modelOption.currentValue !== model.base) {
        await transport.request(ANTIGRAVITY_ACP_METHODS.sessionSetConfigOption, {
          sessionId,
          configId: 'model',
          value: model.base,
        })
      }
    }
  }

  // 自定义模型（本机插件代理）不接受 thought_level，只设 model
  if (model.effort !== undefined && !model.base?.startsWith('custom-')) {
    const effortOption = options.find((option) => option.id === 'thought_level')
    if (effortOption) {
      const offered = (effortOption.options ?? []).map((option) => option.value)
      if (offered.includes(model.effort) && effortOption.currentValue !== model.effort) {
        await transport.request(ANTIGRAVITY_ACP_METHODS.sessionSetConfigOption, {
          sessionId,
          configId: 'thought_level',
          value: model.effort,
        })
      }
    }
  }
}

export function createAntigravityClient(options: AntigravityClientOptions): HarnessClient {
  const baseDir = resolve(options.baseDirectory)
  const homeDir = join(baseDir, 'antigravity-home')
  const geminiDir = join(homeDir, 'gemini')
  const proxyUrl = options.proxyUrl ?? ANTIGRAVITY_PROXY_URL
  const proxyProbeTimeoutMs = options.proxyProbeTimeoutMs ?? ANTIGRAVITY_PROXY_PROBE_TIMEOUT_MS

  const sessions = new Map<string, TrackedSession>()
  const sessionPermissions = new Map<string, PermissionMode>()
  const transports = new Map<string, AntigravityAcpTransport>()

  const resolveLaunch = (): AntigravityLaunchSpec =>
    options.launch ?? resolveAntigravityLaunch(options.locateOptions)

  const probeProxy = () =>
    options.detectProxy
      ? options.detectProxy()
      : detectAntigravityLocalProxy({ url: proxyUrl, timeoutMs: proxyProbeTimeoutMs })

  const serverRequestHandler = createAntigravityServerRequestHandler({
    getPermissionMode: (sessionId) =>
      sessionId === undefined ? undefined : sessionPermissions.get(sessionId),
  })

  const listSubscriptionModels = async (): Promise<HarnessModelInfo[]> => {
    try {
      const launch = resolveLaunch()
      const proxy = await probeProxy()
      const execModels = async (env?: Record<string, string>): Promise<string> =>
        options.execModels
          ? options.execModels(launch, env)
          : (
              await execAntigravityCommand(launch, ['models'], {
                timeoutMs: 60_000,
                ...(env === undefined ? {} : { env }),
              })
            ).stdout
      if (proxy) {
        try {
          const withProxy = parseAntigravityModels(
            await execModels({ [ANTIGRAVITY_CLOUD_CODE_URL_ENV]: proxy.url }),
          )
          if (withProxy.length > 0) return withProxy
        } catch {
          // 代理在但目录拉取失败：退回默认端点，至少列出内置模型
        }
      }
      return parseAntigravityModels(await execModels())
    } catch {
      return []
    }
  }

  const cleanConversation = async (conversationId: string): Promise<void> => {
    if (!conversationId.trim()) return
    try {
      await execAntigravityCommand(
        resolveLaunch(),
        ['conversations', 'clean', '--yes', conversationId],
        { timeoutMs: 30_000 },
      )
    } catch {
      // 会话可能已不存在 / CLI 不支持：尽力而为
    }
  }

  /** 确保某个 agent（默认 agent / 自定义 agent）的 `agy acp` 进程在跑。 */
  const ensureTransport = async (agent?: {
    agentName: string
    markdown: string
  }): Promise<AntigravityAcpTransport> => {
    const proxy = await probeProxy()
    const key = `${agent?.agentName ?? 'default'}|${proxy?.url ?? 'default'}`
    const existing = transports.get(key)
    if (existing?.isRunning) return existing

    await mkdir(geminiDir, { recursive: true })
    if (agent) {
      const agentDir = join(geminiDir, 'config', 'agents', agent.agentName)
      await mkdir(agentDir, { recursive: true })
      await writeFile(join(agentDir, 'agent.md'), agent.markdown, 'utf8')
    }

    const transportOptions: AntigravityAcpTransportOptions = {
      launch: resolveLaunch(),
      acpArgs: [
        '--gemini-dir',
        geminiDir,
        ...(proxy ? ['--cloud_code_endpoint', proxy.url] : []),
        ...(agent ? ['--agent', agent.agentName] : []),
      ],
      cwd: baseDir,
      ...(proxy ? { env: { [ANTIGRAVITY_CLOUD_CODE_URL_ENV]: proxy.url } } : {}),
      onServerRequest: serverRequestHandler,
      ...(options.startupTimeoutMs !== undefined
        ? { startupTimeoutMs: options.startupTimeoutMs }
        : {}),
      ...(options.requestTimeoutMs !== undefined
        ? { requestTimeoutMs: options.requestTimeoutMs }
        : {}),
    }
    const transport = new AntigravityAcpTransport(transportOptions)
    transports.set(key, transport)
    try {
      await transport.start()
      return transport
    } catch (error) {
      transports.delete(key)
      await transport.stop().catch(() => undefined)
      throw toAntigravityHarnessError(error)
    }
  }

  const trackSession = (
    handle: SessionHandle,
    initialSessionId: string,
    workingDirectory: string,
  ): SessionHandle => {
    sessions.set(initialSessionId, { handle, workingDirectory })
    return handle
  }

  return {
    async createSession(spec: SessionSpec, inference: InferenceSpec): Promise<SessionHandle> {
      const workingDirectory = spec.workingDirectory?.trim()
      if (!workingDirectory) {
        throw new HarnessError('invalid-options', 'Antigravity 会话必须有 workingDirectory')
      }
      const cwd = resolve(workingDirectory)
      const model = resolveAntigravityModel(spec, inference)
      const agent = buildAntigravityAcpAgent(spec)
      const systemMeta = agent === undefined ? buildAntigravityAcpSystemPromptMeta(spec) : undefined
      const baseParams = {
        cwd,
        mcpServers: [] as unknown[],
        ...(systemMeta === undefined ? {} : { _meta: systemMeta }),
      }

      try {
        const transport = await ensureTransport(agent)
        const created = await transport.request<AntigravitySessionNewResult>(
          ANTIGRAVITY_ACP_METHODS.sessionNew,
          baseParams,
        )
        const sid = created.sessionId?.trim()
        if (!sid) throw new HarnessError('runtime', 'Antigravity session/new 未返回 sessionId')
        if (spec.permissionMode) sessionPermissions.set(sid, spec.permissionMode)
        await applyAntigravityModelConfig(transport, sid, created.configOptions, model)

        const createFreshSession = async (): Promise<{ sessionId: string }> => {
          const fresh = await transport.request<AntigravitySessionNewResult>(
            ANTIGRAVITY_ACP_METHODS.sessionNew,
            baseParams,
          )
          if (!fresh.sessionId) {
            throw new HarnessError('runtime', 'Antigravity session/new 未返回 sessionId')
          }
          if (spec.permissionMode) sessionPermissions.set(fresh.sessionId, spec.permissionMode)
          await applyAntigravityModelConfig(transport, fresh.sessionId, fresh.configOptions, model)
          return { sessionId: fresh.sessionId }
        }

        const handle = wrapAntigravityAcpSession({
          transport,
          sessionId: sid,
          spec,
          createFreshSession,
          onSessionIdChange: (previousId, nextId) => {
            const perm = sessionPermissions.get(previousId)
            sessionPermissions.delete(previousId)
            if (perm) sessionPermissions.set(nextId, perm)
            const existing = sessions.get(previousId)
            if (existing) {
              sessions.delete(previousId)
              sessions.set(nextId, existing)
            }
          },
          onClosed: (closedId) => {
            sessionPermissions.delete(closedId)
            sessions.delete(closedId)
          },
        })
        return trackSession(handle, sid, cwd)
      } catch (error) {
        throw toAntigravityHarnessError(error)
      }
    },

    async resumeSession(
      sessionId: string,
      spec: SessionSpec,
      inference: InferenceSpec,
    ): Promise<SessionHandle> {
      const workingDirectory = spec.workingDirectory?.trim()
      if (!workingDirectory) {
        throw new HarnessError('invalid-options', 'Antigravity 会话必须有 workingDirectory')
      }
      const cwd = resolve(workingDirectory)
      const model = resolveAntigravityModel(spec, inference)
      const agent = buildAntigravityAcpAgent(spec)
      const systemMeta = agent === undefined ? buildAntigravityAcpSystemPromptMeta(spec) : undefined
      const baseParams = {
        cwd,
        mcpServers: [] as unknown[],
        ...(systemMeta === undefined ? {} : { _meta: systemMeta }),
      }

      try {
        const transport = await ensureTransport(agent)
        const history: AntigravityAcpUpdate[] = []
        const offHistory = transport.onNotification((method, params) => {
          if (method !== ANTIGRAVITY_ACP_METHODS.sessionUpdate) return
          const payload = params as
            | { sessionId?: string; update?: AntigravityAcpUpdate }
            | undefined
          if (payload?.sessionId === sessionId && payload.update) {
            history.push(payload.update)
          }
        })
        let loaded: AntigravitySessionNewResult & { sessionId?: string }
        try {
          loaded = await transport.request<AntigravitySessionNewResult & { sessionId?: string }>(
            ANTIGRAVITY_ACP_METHODS.sessionLoad,
            { sessionId, cwd, mcpServers: [] },
          )
        } finally {
          offHistory()
        }
        const sid = loaded.sessionId?.trim() || sessionId
        if (spec.permissionMode) sessionPermissions.set(sid, spec.permissionMode)
        await applyAntigravityModelConfig(transport, sid, loaded.configOptions, model)

        const createFreshSession = async (): Promise<{ sessionId: string }> => {
          const fresh = await transport.request<AntigravitySessionNewResult>(
            ANTIGRAVITY_ACP_METHODS.sessionNew,
            baseParams,
          )
          if (!fresh.sessionId) {
            throw new HarnessError('runtime', 'Antigravity session/new 未返回 sessionId')
          }
          if (spec.permissionMode) sessionPermissions.set(fresh.sessionId, spec.permissionMode)
          await applyAntigravityModelConfig(transport, fresh.sessionId, fresh.configOptions, model)
          return { sessionId: fresh.sessionId }
        }

        const handle = wrapAntigravityAcpSession({
          transport,
          sessionId: sid,
          spec,
          history,
          createFreshSession,
          onSessionIdChange: (previousId, nextId) => {
            const perm = sessionPermissions.get(previousId)
            sessionPermissions.delete(previousId)
            if (perm) sessionPermissions.set(nextId, perm)
            const existing = sessions.get(previousId)
            if (existing) {
              sessions.delete(previousId)
              sessions.set(nextId, existing)
            }
          },
          onClosed: (closedId) => {
            sessionPermissions.delete(closedId)
            sessions.delete(closedId)
          },
        })
        return trackSession(handle, sid, cwd)
      } catch (error) {
        throw toAntigravityHarnessError(error)
      }
    },

    async deleteSession(sessionId: string): Promise<void> {
      if (!sessionId || sessionId.trim() === '') {
        throw new HarnessError('invalid-options', 'sessionId 不能为空')
      }
      const tracked = sessions.get(sessionId)
      sessionPermissions.delete(sessionId)
      if (tracked) {
        await tracked.handle.disconnect().catch(() => undefined)
        sessions.delete(sessionId)
      }
      await cleanConversation(sessionId)
    },

    async listMcpServers(): Promise<McpServerInfo[]> {
      // 隔离 `--gemini-dir` 下不挂载用户全局 MCP；返回空数组不阻断包工头启动
      return []
    },

    async listSubscriptionModels(): Promise<HarnessModelInfo[]> {
      return listSubscriptionModels()
    },

    async releaseUnderDirectory(directory: string): Promise<void> {
      if (!directory || directory.trim() === '') return
      const target = resolve(directory).toLowerCase()
      const closing: TrackedSession[] = []
      for (const tracked of sessions.values()) {
        const wd = resolve(tracked.workingDirectory).toLowerCase()
        if (wd === target || wd.startsWith(`${target}\\`) || wd.startsWith(`${target}/`)) {
          closing.push(tracked)
        }
      }
      await Promise.all(closing.map((item) => item.handle.disconnect().catch(() => undefined)))
    },

    async stop(): Promise<Error[]> {
      const errors: Error[] = []
      for (const tracked of [...sessions.values()]) {
        try {
          await tracked.handle.disconnect()
        } catch (error) {
          errors.push(error instanceof Error ? error : new Error(String(error)))
        }
      }
      sessions.clear()
      sessionPermissions.clear()
      for (const transport of [...transports.values()]) {
        try {
          await transport.stop()
        } catch (error) {
          errors.push(error instanceof Error ? error : new Error(String(error)))
        }
      }
      transports.clear()
      return errors
    },
  }
}
