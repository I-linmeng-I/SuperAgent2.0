/**
 * Antigravity 客户端生命周期包装（双线）。
 *
 * - `mode: 'empty'`（包工头 / 记忆归纳：零工具 + 结构化输出）→ **headless 线**：
 *   `agy --input-format stream-json --output-format stream-json --agent <sa-…> --json-schema …`
 *   常驻子进程；角色提示词写进 `<cwd>/.agents/agents/<name>/agent.md`（系统指令通道）；
 *   会话映射（SuperAgent sessionId → CLI conversation_id）落盘，跨进程 `resumeSession` 续接。
 * - `mode: 'coding-agent'`（工人：工具 + 按轮回退）→ **ACP 线**：
 *   `agy acp --gemini-dir <隔离目录>`，JSON-RPC `session/new` / `load` / `prompt` / `fork` / `close`；
 *   系统提示词走 `_meta.antigravity.systemPrompt.append`；权限请求按 `permissionMode` 自动 allow/deny；
 *   回退走 `session/fork`（新 sessionId 交回 RuntimeRouter）。
 *
 * 边界：只管会话生命周期与参数装配，不发业务判断；协议细节在 transport / session。
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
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
import { toAntigravityHarnessError } from './errors.js'
import {
  resolveAntigravityLaunch,
  type AntigravityLaunchSpec,
  type ResolveAntigravityLaunchOptions,
} from './locate.js'
import {
  buildAntigravityAcpAgent,
  buildAntigravityAcpSystemPromptMeta,
  buildAntigravityHeadlessAgent,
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
  createAntigravityHeadlessSession,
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
  /** 测试可注入 `agy models` 执行器，避免真起进程 */
  execModels?: (launch: AntigravityLaunchSpec) => Promise<string>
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
        throw new HarnessError(
          'model-not-found',
          `Antigravity 当前账号没有模型 "${model.requestedModel}" 可用（可选：${offered.join(' / ')}）`,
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

  if (model.effort !== undefined) {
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
  const mode: SessionMode = options.mode ?? 'empty'
  const baseDir = resolve(options.baseDirectory)
  const homeDir = join(baseDir, 'antigravity-home')
  const geminiDir = join(homeDir, 'gemini')
  const headlessDir = join(homeDir, 'headless')
  const schemaDir = join(headlessDir, 'schemas')

  const sessions = new Map<string, TrackedSession>()

  const resolveLaunch = (): AntigravityLaunchSpec =>
    options.launch ?? resolveAntigravityLaunch(options.locateOptions)

  const listSubscriptionModels = async (): Promise<HarnessModelInfo[]> => {
    try {
      const launch = resolveLaunch()
      const raw = options.execModels
        ? await options.execModels(launch)
        : (await execAntigravityCommand(launch, ['models'], { timeoutMs: 60_000 })).stdout
      return parseAntigravityModels(raw)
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

  const releaseUnderDirectory = async (directory: string): Promise<void> => {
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
  }

  // -------------------------------------------------------------------------
  // ACP 线（coding-agent：工人）
  // -------------------------------------------------------------------------
  if (mode === 'coding-agent') {
    const sessionPermissions = new Map<string, PermissionMode>()
    const transports = new Map<string, AntigravityAcpTransport>()
    const serverRequestHandler = createAntigravityServerRequestHandler({
      getPermissionMode: (sessionId) =>
        sessionId === undefined ? undefined : sessionPermissions.get(sessionId),
    })

    const ensureTransport = async (agent?: {
      agentName: string
      markdown: string
    }): Promise<AntigravityAcpTransport> => {
      const key = agent?.agentName ?? 'default'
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
        acpArgs: ['--gemini-dir', geminiDir, ...(agent ? ['--agent', agent.agentName] : [])],
        cwd: baseDir,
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

    const wrapTracking = (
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
          return wrapTracking(handle, sid, cwd)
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
          return wrapTracking(handle, sid, cwd)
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
        await releaseUnderDirectory(directory)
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

  // -------------------------------------------------------------------------
  // headless 线（empty：零工具 + 结构化输出）
  // -------------------------------------------------------------------------
  const mappingFileFor = (sessionId: string): string =>
    join(headlessDir, `${sessionId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`)

  const readConversationMapping = async (sessionId: string): Promise<string | undefined> => {
    try {
      const raw = await readFile(mappingFileFor(sessionId), 'utf8')
      const parsed = JSON.parse(raw) as { conversationId?: unknown }
      const id = typeof parsed.conversationId === 'string' ? parsed.conversationId.trim() : ''
      return id || undefined
    } catch {
      return undefined
    }
  }

  const writeConversationMapping = async (
    sessionId: string,
    conversationId: string,
  ): Promise<void> => {
    await mkdir(headlessDir, { recursive: true })
    await writeFile(
      mappingFileFor(sessionId),
      `${JSON.stringify({ conversationId, updatedAt: new Date().toISOString() }, null, 2)}\n`,
      'utf8',
    )
  }

  const ensureHeadlessAgentFile = async (
    cwd: string,
    agentName: string,
    markdown: string,
  ): Promise<void> => {
    const dir = join(cwd, '.agents', 'agents', agentName)
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'agent.md')
    try {
      const existing = await readFile(file, 'utf8')
      if (existing === markdown) return
    } catch {
      // 文件不存在：写
    }
    await writeFile(file, markdown, 'utf8')
  }

  const buildHeadlessSession = async (
    sessionId: string,
    spec: SessionSpec,
    inference: InferenceSpec,
    initialConversationId?: string,
  ): Promise<SessionHandle> => {
    const workingDirectory = spec.workingDirectory?.trim()
    if (!workingDirectory) {
      throw new HarnessError('invalid-options', 'Antigravity 会话必须有 workingDirectory')
    }
    const cwd = resolve(workingDirectory)
    const model = resolveAntigravityModel(spec, inference)
    const agent = buildAntigravityHeadlessAgent(spec)
    await ensureHeadlessAgentFile(cwd, agent.agentName, agent.markdown)

    try {
      const handle = createAntigravityHeadlessSession({
        sessionId,
        spec,
        agentName: agent.agentName,
        model,
        launch: resolveLaunch(),
        resolveLaunch,
        schemaDir,
        ...(initialConversationId ? { initialConversationId } : {}),
        onConversationId: async (conversationId) => {
          await writeConversationMapping(sessionId, conversationId)
        },
        onClosed: (closedId) => {
          sessions.delete(closedId)
        },
      })
      sessions.set(sessionId, { handle, workingDirectory: cwd })
      return handle
    } catch (error) {
      throw toAntigravityHarnessError(error)
    }
  }

  return {
    async createSession(spec: SessionSpec, inference: InferenceSpec): Promise<SessionHandle> {
      const sessionId = spec.sessionId?.trim() || `agy-${randomUUID()}`
      return buildHeadlessSession(sessionId, spec, inference)
    },

    async resumeSession(
      sessionId: string,
      spec: SessionSpec,
      inference: InferenceSpec,
    ): Promise<SessionHandle> {
      const conversationId = await readConversationMapping(sessionId)
      if (!conversationId) {
        throw new HarnessError(
          'invalid-options',
          `Antigravity 会话 ${sessionId} 不存在（会话映射缺失），需要新建会话`,
        )
      }
      return buildHeadlessSession(sessionId, spec, inference, conversationId)
    },

    async deleteSession(sessionId: string): Promise<void> {
      if (!sessionId || sessionId.trim() === '') {
        throw new HarnessError('invalid-options', 'sessionId 不能为空')
      }
      const conversationId = await readConversationMapping(sessionId)
      const tracked = sessions.get(sessionId)
      if (tracked) {
        await tracked.handle.disconnect().catch(() => undefined)
        sessions.delete(sessionId)
      }
      await rm(mappingFileFor(sessionId), { force: true }).catch(() => undefined)
      if (conversationId) await cleanConversation(conversationId)
    },

    async listMcpServers(): Promise<McpServerInfo[]> {
      return []
    },

    async listSubscriptionModels(): Promise<HarnessModelInfo[]> {
      return listSubscriptionModels()
    },

    async releaseUnderDirectory(directory: string): Promise<void> {
      await releaseUnderDirectory(directory)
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
      return errors
    },
  }
}
