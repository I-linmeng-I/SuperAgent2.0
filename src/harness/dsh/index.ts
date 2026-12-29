import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile, copyFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve, relative, isAbsolute } from 'node:path'
import type { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client'
import { attachRawStructuredText, tryParseStructuredText } from '../json-repair.js'
import { HarnessError, type HarnessClient, type HarnessClientOptions, type HarnessEvent, type HarnessEventHandler, type InferenceSpec, type RewindPoint, type SessionHandle, type SessionSpec, type ToolFilter, type WatchdogReason } from '../types.js'

function tools(filter?: ToolFilter) {
  if (!filter) return undefined
  return ('toArray' in filter ? filter.toArray() : filter).map(name => name === 'view' ? 'read' : name === 'powershell' ? 'pwsh' : name)
}

async function mcp(base: string) {
  try {
    const data = JSON.parse(await readFile(join(base, 'mcp-config.json'), 'utf8'))
    return Object.entries<Record<string, unknown>>(data.mcpServers ?? {}).filter(([, item]) => item && !item.disabled && (item.command || item.url))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

function request(pipe: string, token: string, target?: string) {
  return new Promise<{ points: Pick<RewindPoint, 'eventId' | 'timestamp' | 'userMessage'>[]; eventsRemoved: number }>((accept, reject) => {
    const socket = createConnection(pipe, () => socket.write(JSON.stringify({ token, target }) + '\n'))
    let response = ''
    socket.setTimeout(15000, () => socket.destroy(new Error('DSH 回退桥接超时')))
    socket.setEncoding('utf8').on('data', chunk => { response += chunk }).on('error', reject).on('end', () => {
      try {
        const result = JSON.parse(response)
        if (result.error) reject(new Error(result.error))
        else accept(result)
      } catch (error) { reject(error) }
    })
  })
}

export function createDshClient(options: HarnessClientOptions): HarnessClient {
  const sessions = new Map<string, { handle: SessionHandle; cwd: string }>()
  const home = (id: string) => resolve(options.baseDirectory, 'superagent-dsh', createHash('sha256').update(id).digest('hex'))

  async function open(id: string, spec: SessionSpec, inference: InferenceSpec, resume: boolean): Promise<SessionHandle> {
    const provider = inference.providers.find(item => item.name === inference.defaultProvider)
    const model = inference.models.find(item => item.provider === provider?.name && (!spec.model || item.id === spec.model))
    if (inference.subscription || !provider?.apiKey || (provider.type && provider.type !== 'openai') || !model) {
      throw new HarnessError('invalid-options', 'DSH 需要配置 OpenAI 兼容服务商、密钥和模型')
    }
    if (sessions.has(id)) throw new Error('DSH 会话已打开')
    const cwd = resolve(spec.workingDirectory ?? process.cwd())
    const directory = home(id)
    const wire = model.wireModel || model.id
    const allow = tools(spec.availableTools) ?? (options.mode === 'coding-agent' ? undefined : [])
    const deny = new Set(tools(spec.excludedTools))
    if (deny.size && !allow) throw new HarnessError('invalid-options', 'DSH 排除工具时需指定白名单')
    const servers = spec.enableConfigDiscovery && !allow ? (await mcp(options.baseDirectory)).filter(([name]) => !spec.disabledMcpServers?.includes(name)) : []
    const patch = [
      { id: 'session-title-llm', disabled: true },
      { id: 'system-prompt', config: { personaSuffix: spec.systemMessage?.content ?? '', ...(spec.systemMessage?.mode === 'replace' ? { includeHarnessIdentity: false, includeRuntimeContext: false } : {}) } },
      { id: 'llm-pi-ai', disabled: false, config: { providers: { superagent: {
        apiKeyEnv: 'SA_DSH_KEY', api: 'openai-completions', baseURL: provider.baseUrl,
        models: [{ id: wire, name: model.name ?? wire, contextWindow: model.contextLength ?? 131072 }],
      } } } },
      ...(allow ? [{ id: 'tool-registry-native', config: { allow: allow.filter(name => !deny.has(name)) } }] : []),
      { insert: [ { id: 'redo', name: createRequire(import.meta.url).resolve('dsh-redo').replaceAll('\\', '/') }, { id: 'sa-bridge', name: './bridge.cjs' },
        ...servers.map(([name, entry], index) => ({ id: `sa-mcp-${index}`, name: '@deepseek-ai/dsh-mcp-client', config: {
          serverName: name, ...(entry.command ? { transport: 'stdio', command: entry.command, args: entry.args, env: entry.env } : { transport: 'streamable-http', url: entry.url, headers: entry.headers }),
        } })),
      ] },
    ]
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const path = join(directory, 'session.patch.yml')
    await copyFile(new URL('./bridge/index.cjs', import.meta.url), join(directory, 'bridge.cjs'))
    await writeFile(path, JSON.stringify(patch), { mode: 0o600 })
    const { DeepSeekHarness } = await import('@deepseek-ai/dsh-sdk-client')
    const listeners = new Set<HarnessEventHandler>()
    const emit = (event: HarnessEvent) => listeners.forEach(handler => handler(event))
    let runtime: DeepSeekHarness | undefined
    let busy = false
    let closed = false
    let pipe = ''
    let token = ''
    async function stop() {
      const previous = runtime
      runtime = undefined
      await previous?.close()
    }
    async function connect() {
      if (closed) throw new Error('DSH 会话已断开')
      if (runtime) return runtime.session(id)
      const name = `sa-dsh-${randomUUID()}`
      pipe = process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : join(tmpdir(), name)
      token = randomUUID()
      const instance = new DeepSeekHarness({ cwd, profile: 'sdk', initializeTimeoutMs: 30000, dshHome: directory, patches: [path], provider: 'superagent', model: wire,
        env: { ...process.env, SA_DSH_SESSION: id, SA_DSH_PIPE: pipe, SA_DSH_TOKEN: token, SA_DSH_KEY: provider!.apiKey! } })
      runtime = instance
      try {
        const session = resume ? await instance.resumeSession(id) : instance.session(id)
        if (!resume) await session.getWorkingDirectory()
        await request(pipe, token)
        resume = true
        return session
      } catch (error) { await stop(); throw error }
    }
    const handle: SessionHandle = {
      sessionId: id, name: spec.name,
      on(handler) { listeners.add(handler); return () => listeners.delete(handler) },
      abort: stop,
      async disconnect() { closed = true; await stop(); sessions.delete(id); listeners.clear() },
      async send(prompt, turn) {
        if (busy) throw new Error('DSH 会话忙')
        busy = true
        const start = Date.now()
        let toolCallCount = 0
        let timedOut = false
        let reason: WatchdogReason | undefined
        let tokens = 0
        let previous = ''
        let repeats = 0
        const watchdog = turn?.watchdog
        const timeout = turn?.timeoutMs || Infinity
        const limit = Math.min(timeout, watchdog?.maxElapsedMs ?? Infinity)
        let stopping: Promise<void> | undefined
        const cancel = (why?: WatchdogReason) => {
          if (stopping) return
          reason = why
          timedOut = !why
          stopping = stop()
        }
        const timer = Number.isFinite(limit) ? setTimeout(() => cancel(limit === timeout ? undefined : 'elapsed'), limit) : undefined
        try {
          const session = await connect()
          const result = await session.run(prompt, { onNotification(notification) {
            if (notification.method !== 'session.event') return
            const event = notification.params.event as { type: string; data: { name?: string; arguments?: string; usage?: { inputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number; outputTokens: number } } }
            if (event.type === 'tool/call') {
              const name = event.data.name ?? 'tool'
              const key = JSON.stringify([name, event.data.arguments])
              repeats = key === previous ? repeats + 1 : 1
              previous = key
              toolCallCount++
              emit({ type: 'tool-call', name })
              if (toolCallCount >= (watchdog?.maxToolCalls ?? Infinity)) cancel('tool-calls')
              if (repeats >= (watchdog?.maxIdenticalToolCalls ?? Infinity)) cancel('identical-tool-calls')
            }
            const usage = event.data.usage
            if (usage) tokens = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) + usage.outputTokens
            emit({ type: 'raw', payload: event })
          } })
          if (result.finishReason === 'error') throw new Error('DSH 模型请求失败')
          let text = result.finalResponse ?? ''
          if (turn?.responseSchema) {
            const parsed = tryParseStructuredText(text, turn.responseSchema)
            if (!parsed.ok) throw attachRawStructuredText(new HarnessError('invalid-options', parsed.reason), text)
            text = parsed.text
          }
          emit({ type: 'message', text })
          return { text, timedOut: false, elapsedMs: Date.now() - start, toolCallCount, ...(tokens ? { contextUsage: { tokens, limit: model?.contextLength } } : {}) }
        } catch (error) {
          if (!stopping) throw error
          await stopping
          return { timedOut, elapsedMs: Date.now() - start, toolCallCount, ...(reason ? { nudged: true, nudgeReason: reason } : { abortedOnTimeout: true }) }
        } finally { clearTimeout(timer); busy = false; emit({ type: 'idle', aborted: !runtime }) }
      },
      async listRewindPoints() {
        if (busy) return { fileChangeTrackingEnabled: false, unavailableReason: 'session-busy', points: [] }
        await connect()
        const { points } = await request(pipe, token)
        return { fileChangeTrackingEnabled: false, points: points.map(point => ({ ...point, canRestoreFiles: false, fileCount: 0, turnChangedFiles: false, linesAdded: 0, linesRemoved: 0, isAutopilotContinuation: false })) }
      },
      async previewRewind() { return { available: false, reason: 'file-change-tracking-disabled', fileCount: 0, files: [] } },
      async truncate(target) {
        if (busy) throw new Error('DSH 会话忙')
        busy = true
        try { await connect(); return { eventsRemoved: (await request(pipe, token, target)).eventsRemoved } } finally { busy = false }
      },
      async rewind(target, mode) {
        const files = { restoredFiles: [], skippedFiles: [] }
        if (mode === 'conversation-and-files') return { ...files, outcome: 'file-change-tracking-disabled' }
        if (busy) return { ...files, outcome: 'session-busy' }
        try { return { ...files, ...await handle.truncate(target), outcome: 'success' } }
        catch (error) { return { ...files, outcome: 'truncation-failed', error: String(error) } }
      },
    }
    sessions.set(id, { handle, cwd })
    try { await connect(); return handle } catch (error) { sessions.delete(id); throw error }
  }
  return {
    createSession: (spec, inference) => open(spec.sessionId ?? randomUUID(), spec, inference, false),
    async listSubscriptionModels() {
      const load = createRequire(import.meta.url)
      load.resolve('dsh-redo')
      await import('@deepseek-ai/dsh-sdk-client')
      return []
    },
    resumeSession: (id, spec, inference) => open(id, spec, inference, true),
    async deleteSession(id) { await sessions.get(id)?.handle.disconnect(); await rm(home(id), { recursive: true, force: true }) },
    async listMcpServers() { return (await mcp(options.baseDirectory)).map(([name]) => ({ name, enabled: true })) },
    async releaseUnderDirectory(directory) {
      for (const { handle, cwd } of sessions.values()) {
        const path = relative(directory, cwd)
        if (!path.startsWith('..') && !isAbsolute(path)) await handle.disconnect()
      }
    },
    async stop() {
      const results = await Promise.allSettled([...sessions.values()].map(({ handle }) => handle.disconnect()))
      return results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    },
  }
}