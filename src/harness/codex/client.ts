/**
 * Codex 客户端生命周期包装。
 *
 * 职责：
 * - 延迟动态解析 Codex CLI 路径（不写死在构造期，用户启动桌面端后可直接重试）；
 * - 准备非 temp 稳定隔离 `CODEX_HOME`（含 Windows `[windows] sandbox = "elevated"` 与 `auth.json`）；
 * - 提供 `createSession` / `resumeSession` / `deleteSession` / `listMcpServers` / `releaseUnderDirectory` / `stop`。
 */

import { readdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { Codex, type CodexOptions, type ThreadOptions } from '@openai/codex-sdk'

import {
  type HarnessClient,
  type HarnessClientOptions,
  type InferenceSpec,
  type McpServerInfo,
  type SessionHandle,
  type SessionMode,
  type SessionSpec,
} from '../types.js'
import { toCodexHarnessError } from './errors.js'
import {
  resolveCodexLaunch,
  type CodexLaunchSpec,
  type ResolveCodexLaunchOptions,
} from './locate.js'
import {
  buildCodexEnv,
  buildCodexSessionConfig,
  prepareCodexHome,
  type PrepareCodexHomeOptions,
} from './options.js'
import { wrapCodexSession, type CodexThreadLike } from './session.js'

/** `@openai/codex-sdk` `Codex` 构造契约（测试可注入假实现）。 */
export interface CodexSdkLike {
  startThread(options?: ThreadOptions): CodexThreadLike
  resumeThread(id: string, options?: ThreadOptions): CodexThreadLike
}

export interface CodexClientOptions extends HarnessClientOptions {
  /** 测试或自定义场景可显式注入启动路径，跳过动态探测 */
  launch?: CodexLaunchSpec
  /** 自定义动态定位选项（测试用） */
  locateOptions?: ResolveCodexLaunchOptions
  /** 自定义隔离 home 准备选项（测试用） */
  homeOptions?: PrepareCodexHomeOptions
  /** 自定义环境变量基底（测试用） */
  baseEnv?: NodeJS.ProcessEnv
  /** 测试可注入自定义 SDK 工厂，替代真实 `new Codex(...)` */
  sdkFactory?: (options: CodexOptions) => CodexSdkLike
}

interface TrackedSession {
  handle: SessionHandle
  workingDirectory?: string
}

async function removeMatchingRollouts(dir: string, sessionId: string): Promise<void> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      await removeMatchingRollouts(full, sessionId)
    } else if (entry.name.includes(sessionId)) {
      await rm(full, { force: true }).catch(() => undefined)
    }
  }
}

export function createCodexClient(options: CodexClientOptions): HarnessClient {
  const mode: SessionMode = options.mode ?? 'empty'
  // 稳定非 temp 目录：避免 Codex 报 Refusing to create helper binaries under temporary dir
  const codexHome = join(resolve(options.baseDirectory), 'codex-home')
  const sessions = new Map<string, TrackedSession>()

  const resolveLaunch = (): CodexLaunchSpec => {
    if (options.launch) return options.launch
    return resolveCodexLaunch(options.locateOptions)
  }

  const createSdk = async (config: { baseUrl?: string; apiKey?: string }): Promise<CodexSdkLike> => {
    const launch = resolveLaunch()
    const home = await prepareCodexHome(codexHome, options.homeOptions)
    const env = buildCodexEnv(home, options.baseEnv)

    const sdkOptions: CodexOptions = {
      codexPathOverride: launch.codexPath,
      env,
      ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      ...(config.apiKey ? { apiKey: config.apiKey } : {}),
    }

    if (options.sdkFactory) return options.sdkFactory(sdkOptions)
    return new Codex(sdkOptions)
  }

  const registerSession = (
    handle: SessionHandle,
    workingDirectory: string | undefined,
  ): SessionHandle => {
    sessions.set(handle.sessionId, {
      handle,
      ...(workingDirectory ? { workingDirectory } : {}),
    })
    return handle
  }

  return {
    async createSession(spec: SessionSpec, inference: InferenceSpec): Promise<SessionHandle> {
      try {
        const compiled = buildCodexSessionConfig(spec, inference, mode)
        const sdk = await createSdk(compiled)
        const thread = sdk.startThread(compiled.threadOptions)
        const handle = wrapCodexSession({
          thread,
          spec,
          codexHome,
          createFreshThread: () => sdk.startThread(compiled.threadOptions),
          ...(compiled.contextLength !== undefined ? { contextLength: compiled.contextLength } : {}),
          onSessionIdChange: (prev, next) => {
            const existing = sessions.get(prev)
            if (existing) {
              sessions.delete(prev)
              sessions.set(next, existing)
            }
          },
          onClosed: (sid) => {
            sessions.delete(sid)
          },
        })
        return registerSession(handle, compiled.threadOptions.workingDirectory)
      } catch (error) {
        throw toCodexHarnessError(error)
      }
    },

    async resumeSession(
      sessionId: string,
      spec: SessionSpec,
      inference: InferenceSpec,
    ): Promise<SessionHandle> {
      try {
        const compiled = buildCodexSessionConfig(spec, inference, mode)
        const sdk = await createSdk(compiled)
        const thread = sdk.resumeThread(sessionId, compiled.threadOptions)
        const handle = wrapCodexSession({
          thread,
          spec,
          codexHome,
          createFreshThread: () => sdk.startThread(compiled.threadOptions),
          initialSessionId: sessionId,
          ...(compiled.contextLength !== undefined ? { contextLength: compiled.contextLength } : {}),
          onSessionIdChange: (prev, next) => {
            const existing = sessions.get(prev)
            if (existing) {
              sessions.delete(prev)
              sessions.set(next, existing)
            }
          },
          onClosed: (sid) => {
            sessions.delete(sid)
          },
        })
        return registerSession(handle, compiled.threadOptions.workingDirectory)
      } catch (error) {
        throw toCodexHarnessError(error)
      }
    },

    async deleteSession(sessionId: string): Promise<void> {
      const tracked = sessions.get(sessionId)
      if (tracked) {
        await tracked.handle.disconnect().catch(() => undefined)
        sessions.delete(sessionId)
      }
      // 尽力清理隔离 home 下对应的 rollout 持久化文件（找不到静默忽略）
      await removeMatchingRollouts(join(codexHome, 'sessions'), sessionId)
    },

    async listMcpServers(): Promise<McpServerInfo[]> {
      // 隔离 CODEX_HOME 下不挂载用户 MCP server；返回空数组不阻断包工头启动
      return []
    },

    async releaseUnderDirectory(directory: string): Promise<void> {
      const target = resolve(directory).toLowerCase()
      const toClose: TrackedSession[] = []
      for (const tracked of sessions.values()) {
        if (!tracked.workingDirectory) continue
        const wd = resolve(tracked.workingDirectory).toLowerCase()
        if (wd === target || wd.startsWith(`${target}\\`) || wd.startsWith(`${target}/`)) {
          toClose.push(tracked)
        }
      }
      await Promise.all(toClose.map((item) => item.handle.disconnect().catch(() => undefined)))
    },

    async stop(): Promise<Error[]> {
      const errors: Error[] = []
      const snapshot = [...sessions.values()]
      sessions.clear()
      for (const item of snapshot) {
        try {
          await item.handle.disconnect()
        } catch (error) {
          errors.push(error instanceof Error ? error : new Error(String(error)))
        }
      }
      return errors
    },
  }
}
