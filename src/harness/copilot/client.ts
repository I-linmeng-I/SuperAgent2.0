/**
 * CopilotClient 生命周期包装。
 * 设计见 docs/framework.md §4.5。
 *
 * 边界：只负责「起一个客户端、关一个客户端、删一个会话」。
 * 不创建会话、不发消息、不解析事件 —— 那些在 session.ts。
 */

import { CopilotClient, RuntimeConnection } from '@microsoft/copilot-sdk'

import { HarnessError, type HarnessClientOptions, type HarnessModelInfo, type McpServerInfo, type SessionMode } from '../types.js'
import { toHarnessError } from './errors.js'
import { validateHomePath } from './home.js'

/** 客户端句柄。 */
export interface CopilotClientHandle {
  /** 底层 SDK 客户端，供 session.ts 创建会话。 */
  readonly raw: CopilotClient
  /** 客户端的容量模式（`empty` / `coding-agent`），决定会话是否必须显式给工具集。 */
  readonly mode: SessionMode
  /** 显式启动；不调用时首次 `createSession` 会自动启动。 */
  start(): Promise<void>
  /** 关闭全部会话与运行时，返回清理错误数组。 */
  stop(): Promise<Error[]>
  /** 永久删除会话及其磁盘数据。 */
  deleteSession(sessionId: string): Promise<void>
  /** 等价 `stop()`，供 `await using` 使用。 */
  [Symbol.asyncDispose](): Promise<void>
  /**
   * 列出可发现的 MCP server（SDK `rpc.mcp.discover`）。
   *
   * 不建会话、不启动任何 server；首次调用会自动 `start()` 运行时。
   */
  listMcpServers(options?: { workingDirectory?: string }): Promise<McpServerInfo[]>
  /**
   * 列出当前 Copilot 订阅可用的模型（SDK `listModels`）。
   *
   * 未登录 / 无订阅时 SDK 会报错，调用方据此展示原因；`auto` 始终补在最前。
   */
  listSubscriptionModels(): Promise<HarnessModelInfo[]>
}

/**
 * 构造客户端。
 *
 * 固定 `mode: "empty"`（关闭全部可选能力，避免污染）。
 * 运行时固定 `forInProcess`，`baseDirectory` 落到 `COPILOT_HOME`。
 *
 * 注意：SDK 不接受客户端级 `env` 与 `workingDirectory`。
 * 这里显式拒绝而不是静默忽略，避免调用方以为设置生效了。
 */
export function createClient(options: HarnessClientOptions): CopilotClientHandle {
  validateHomePath(options.baseDirectory)

  const unsupported = options as unknown as Record<string, unknown>
  if ('env' in unsupported) {
    throw new HarnessError('invalid-options', 'SDK 不支持客户端级 env，请改用 provider 级配置')
  }
  if ('workingDirectory' in unsupported) {
    throw new HarnessError(
      'invalid-options',
      'SDK 不支持客户端级 workingDirectory，请改用 SessionSpec.workingDirectory',
    )
  }

  const connection = options.connection ?? 'in-process'
  const mode: SessionMode = options.mode ?? 'empty'
  const runtime =
    connection === 'stdio'
      ? RuntimeConnection.forSpawnedStdio({ baseDirectory: options.baseDirectory })
      : RuntimeConnection.forInProcess({
          baseDirectory: options.baseDirectory,
          ...(options.sessionIdleTimeoutSeconds === undefined
            ? {}
            : { sessionIdleTimeoutSeconds: options.sessionIdleTimeoutSeconds }),
        })

  let raw: CopilotClient
  try {
    // SDK 在客户端级要求显式给出 mode；空串或非法值由 SDK 自己拒绝。
    raw = new CopilotClient({ mode, runtime })
  } catch (error) {
    throw toHarnessError(error)
  }

  let started = false
  let stopped = false

  return {
    raw,
    mode,

    async start(): Promise<void> {
      if (started) return
      try {
        await raw.start()
        started = true
      } catch (error) {
        throw toHarnessError(error)
      }
    },

    async stop(): Promise<Error[]> {
      if (stopped) return []
      // 只有 stop 真正成功才置位：失败时允许调用方重试，否则资源泄漏无法回收。
      let cleanupErrors: Error[]
      try {
        cleanupErrors = await raw.stop()
      } catch (error) {
        throw toHarnessError(error)
      }
      stopped = true
      return cleanupErrors
    },

    async deleteSession(sessionId: string): Promise<void> {
      if (!sessionId || sessionId.trim() === '') {
        throw new HarnessError('invalid-options', 'sessionId 不能为空')
      }
      try {
        await raw.deleteSession(sessionId)
      } catch (error) {
        throw toHarnessError(error)
      }
    },

    async [Symbol.asyncDispose](): Promise<void> {
      await this.stop()
    },

    async listMcpServers(options?: { workingDirectory?: string }): Promise<McpServerInfo[]> {
      if (!started) {
        try {
          await raw.start()
          started = true
        } catch (error) {
          throw toHarnessError(error)
        }
      }
      let servers: readonly {
        name: string
        source?: unknown
        type?: unknown
        enabled?: unknown
      }[]
      try {
        const discovered = await raw.rpc.mcp.discover(
          options?.workingDirectory ? { workingDirectory: options.workingDirectory } : {},
        )
        servers = discovered.servers
      } catch (error) {
        throw toHarnessError(error)
      }
      return servers.map((server) => ({
        name: server.name,
        ...(typeof server.source === 'string' ? { source: server.source } : {}),
        ...(typeof server.type === 'string' ? { type: server.type } : {}),
        ...(typeof server.enabled === 'boolean' ? { enabled: server.enabled } : {}),
      }))
    },

    async listSubscriptionModels(): Promise<HarnessModelInfo[]> {
      if (!started) {
        try {
          await raw.start()
          started = true
        } catch (error) {
          throw toHarnessError(error)
        }
      }
      let models: Awaited<ReturnType<CopilotClient['listModels']>>
      try {
        models = await raw.listModels()
      } catch {
        // 未登录 / 未订阅时仍让用户能选 Auto（Copilot 的自动选模不需要额外凭据清单）
        return [{ id: 'auto', name: 'Auto' }]
      }
      const list: HarnessModelInfo[] = models.map((model) => ({
        id: model.id,
        ...(model.name ? { name: model.name } : {}),
      }))
      // Copilot 的 Auto 不是普通模型条目，但用户明确要求下拉里始终包含它
      if (!list.some((model) => model.id === 'auto')) list.unshift({ id: 'auto', name: 'Auto' })
      return list
    },
  }
}
