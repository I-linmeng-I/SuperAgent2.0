/**
 * Codex 客户端生命周期包装。
 *
 * 职责：
 * - 延迟动态解析 Codex CLI 路径（不写死在构造期，用户启动桌面端后可直接重试）；
 * - 准备非 temp 稳定隔离 `CODEX_HOME`（含 Windows `[windows] sandbox = "elevated"` 与 `auth.json`）；
 * - 提供 `createSession` / `resumeSession` / `deleteSession` / `listMcpServers` / `releaseUnderDirectory` / `stop`。
 */

import { execFile } from 'node:child_process'
import { readdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { Codex, type CodexOptions, type ThreadOptions } from '@openai/codex-sdk'
import { tmpdir } from 'node:os'

import {
  type HarnessClient,
  type HarnessClientOptions,
  type HarnessModelInfo,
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
  type CodexSdkConfig,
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
  /** 测试可注入 `codex debug models` 执行器，避免真起进程 */
  execModels?: (codexPath: string) => Promise<string>
}

interface TrackedSession {
  handle: SessionHandle
  workingDirectory?: string
}

/**
 * 解析 `codex debug models` 的 JSON 输出为订阅模型清单。
 *
 * `visibility: "hide"` 是 Codex 内部模型，不对用户展示；`priority` 决定下拉顺序。
 * 任何解析失败都返回空数组，不阻断面板。
 */
export function parseCodexDebugModels(raw: string): HarnessModelInfo[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  const list = (parsed as { models?: unknown } | null)?.models
  if (!Array.isArray(list)) return []

  const seen = new Set<string>()
  const models: HarnessModelInfo[] = []
  const visible = list
    .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
    .filter((item) => typeof item.slug === 'string' && item.visibility !== 'hide')
    .sort((a, b) => Number(a.priority ?? 0) - Number(b.priority ?? 0))
  for (const item of visible) {
    const id = item.slug as string
    if (seen.has(id)) continue
    seen.add(id)
    models.push({
      id,
      ...(typeof item.display_name === 'string' ? { name: item.display_name } : {}),
    })
  }
  return models
}

/**
 * 解析 `codex debug models` 的 `models[].context_window` 为「模型 slug → 上下文窗口」。
 *
 * Codex 的 `turn.completed.usage` 只给 token 数、不给窗口上限，窗口只能在会话建立前
 * 从 CLI 自带的模型清单里取。这样用户没在「设置 → 模型」手填 `contextLength` 时，
 * 上下文余量也能像 Copilot / ZCode 一样自动显示（不按字数估算）。解析失败返回空表。
 */
export function parseCodexModelWindows(raw: string): Map<string, number> {
  const windows = new Map<string, number>()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return windows
  }
  const list = (parsed as { models?: unknown } | null)?.models
  if (!Array.isArray(list)) return windows
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const entry = item as Record<string, unknown>
    const slug = typeof entry.slug === 'string' ? entry.slug.trim() : ''
    const window = entry.context_window
    if (!slug || typeof window !== 'number' || !Number.isFinite(window) || window <= 0) continue
    if (!windows.has(slug)) windows.set(slug, window)
  }
  return windows
}

/** 跑 `codex debug models`：输出可达数百 KB（含提示词模板），只取 stdout 交给解析。 */
async function execDebugModels(codexPath: string): Promise<string> {
  return new Promise((resolveOut, rejectOut) => {
    execFile(
      codexPath,
      ['debug', 'models'],
      { maxBuffer: 32 * 1024 * 1024, timeout: 30_000, windowsHide: true },
      (error, stdout) => {
        if (error) rejectOut(error)
        else resolveOut(stdout)
      },
    )
  })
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

  /**
   * `模型 slug → 上下文窗口` 缓存（来自 `codex debug models`）。
   *
   * 只在首次需要时拉一次；只有解析出条目才落缓存（拉取失败下次重试）。
   * 取不到就当作「窗口未知」——会话照建，只是不上报上下文余量（绝不估算）。
   */
  let modelWindows: Map<string, number> | undefined
  let loadingWindows: Promise<void> | undefined
  const contextWindowFor = (model: string | undefined) => {
    if (model && !modelWindows) {
      loadingWindows ??= Promise.resolve()
        .then(() => (options.execModels ?? execDebugModels)(resolveLaunch().codexPath))
        .then(raw => {
          const parsed = parseCodexModelWindows(raw)
          if (parsed.size > 0) modelWindows = parsed
        })
        .catch(() => undefined)
        .finally(() => { loadingWindows = undefined })
    }
    return () => model ? modelWindows?.get(model) : undefined
  }

  const createSdk = async (config: {
    threadOptions: ThreadOptions
    baseUrl?: string
    apiKey?: string
    sdkConfig?: CodexSdkConfig
  }): Promise<CodexSdkLike> => {
    const launch = resolveLaunch()
    const home = await prepareCodexHome(codexHome, options.homeOptions)
    const env = buildCodexEnv(home, options.baseEnv)
    if (config.threadOptions.sandboxMode === 'workspace-write' &&
        !Object.keys(env).some(key => key.toLowerCase() === 'npm_config_cache')) {
      env.npm_config_cache = join(tmpdir(), 'superagent-codex-npm')
    }

    const sdkOptions: CodexOptions = {
      codexPathOverride: launch.codexPath,
      env,
      ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
      ...(config.apiKey ? { apiKey: config.apiKey } : {}),
      ...(config.sdkConfig ? { config: config.sdkConfig } : {}),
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
        const contextLength =
          compiled.contextLength ?? contextWindowFor(compiled.threadOptions.model)
        const sdk = await createSdk(compiled)
        const thread = sdk.startThread(compiled.threadOptions)
        const handle = wrapCodexSession({
          thread,
          spec,
          codexHome,
          createFreshThread: () => sdk.startThread(compiled.threadOptions),
          ...(contextLength !== undefined ? { contextLength } : {}),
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
        const contextLength =
          compiled.contextLength ?? contextWindowFor(compiled.threadOptions.model)
        const sdk = await createSdk(compiled)
        const thread = sdk.resumeThread(sessionId, compiled.threadOptions)
        const handle = wrapCodexSession({
          thread,
          spec,
          codexHome,
          createFreshThread: () => sdk.startThread(compiled.threadOptions),
          initialSessionId: sessionId,
          ...(contextLength !== undefined ? { contextLength } : {}),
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

    async listSubscriptionModels(): Promise<HarnessModelInfo[]> {
      // SDK 无 listModels，只能问 CLI；未装 / 未登录 / 输出异形时给空清单，由面板提示
      try {
        const raw = await (options.execModels ?? execDebugModels)(resolveLaunch().codexPath)
        return parseCodexDebugModels(raw)
      } catch {
        return []
      }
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
