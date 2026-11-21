/**
 * 真实 copilot 调用辅助器（仅 live 测试用）。
 *
 * 直接 spawn，不经过 createCliPort：这样可以在不等待实现的前提下
 * 验证 CLI 层契约（隔离、agent、session、长 prompt、MCP）。
 *
 * 默认关闭全部用户级 MCP：实测启动 80s → 6s，且不影响被测行为。
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export const REPO = path.resolve(import.meta.dirname, '../..')
export const LIVE = process.env.SUPERAGENT_LIVE === '1'

export interface Provider {
  baseUrl: string
  type: string
  apiKey: string
}

export function loadProvider(): Provider {
  const cfg = JSON.parse(fs.readFileSync(path.join(REPO, 'data/config.json'), 'utf8')) as {
    providers: Record<string, Provider>
  }
  const first = Object.values(cfg.providers)[0]
  if (first === undefined) throw new Error('data/config.json 里没有 provider')
  return first
}

/** 本机 copilot 的 npm loader；Windows 无 shell 启动 .cmd 垫片用 */
export function copilotLoader(): string {
  const appdata = process.env.APPDATA ?? ''
  const loader = path.join(appdata, 'npm', 'node_modules', '@github', 'copilot', 'npm-loader.js')
  if (!fs.existsSync(loader)) throw new Error(`找不到 copilot loader：${loader}`)
  return loader
}

/** ~/.copilot/mcp-config.json 里的服务名清单 */
export function userMcpServerNames(): string[] {
  const file = path.join(process.env.USERPROFILE ?? '', '.copilot', 'mcp-config.json')
  if (!fs.existsSync(file)) return []
  const cfg = JSON.parse(fs.readFileSync(file, 'utf8')) as { mcpServers?: Record<string, unknown> }
  return Object.keys(cfg.mcpServers ?? {})
}

export interface LiveRunOptions {
  cwd: string
  args?: string[]
  prompt?: string
  env?: Record<string, string | undefined>
  timeoutMs?: number
  /** 是否禁用用户级 MCP，默认 true */
  disableUserMcp?: boolean
  model?: string
}

export interface LiveRunResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  durationMs: number
  stderr: string
  stdout: string
  events: Array<{ type: string; data?: Record<string, unknown> }>
  badLines: string[]
  /** 无 data 信封的事件也收进来，便于断言 result */
  allEvents: Array<Record<string, unknown>>
  text: string
}

export function providerEnv(provider: Provider, overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const key of Object.keys(env)) if (key.startsWith('COPILOT_')) delete env[key]
  Object.assign(env, {
    COPILOT_PROVIDER_BASE_URL: provider.baseUrl,
    COPILOT_PROVIDER_TYPE: provider.type,
    COPILOT_PROVIDER_API_KEY: provider.apiKey,
    COPILOT_MODEL: 'deepseek-flash',
  })
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete env[k]
    else env[k] = v
  }
  return env
}

export async function runCopilot(options: LiveRunOptions): Promise<LiveRunResult> {
  const provider = loadProvider()
  const model = options.model ?? 'deepseek-flash'
  const disableUserMcp = options.disableUserMcp !== false
  const mcpArgs = disableUserMcp ? userMcpServerNames().flatMap((n) => ['--disable-mcp-server', n]) : []

  const args = [
    copilotLoader(),
    '--output-format',
    'json',
    '--no-color',
    '--no-auto-update',
    '--no-ask-user',
    '--disable-builtin-mcps',
    ...mcpArgs,
    '--model',
    model,
    ...(options.args ?? []),
  ]

  const started = Date.now()
  return new Promise<LiveRunResult>((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: options.cwd,
      env: providerEnv(provider, { COPILOT_MODEL: model, ...options.env }),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    }, options.timeoutMs ?? 180_000)

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (c: string) => (stdout += c))
    child.stderr.on('data', (c: string) => (stderr += c))
    child.stdin.on('error', () => {})
    child.stdin.end(options.prompt ?? 'Reply with exactly: ok', 'utf8')

    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({
        exitCode: null,
        signal: null,
        timedOut,
        durationMs: Date.now() - started,
        stderr: stderr + '\n[spawn error] ' + error.message,
        stdout,
        events: [],
        badLines: [],
        allEvents: [],
        text: '',
      })
    })

    child.on('close', (code, signal) => {
      clearTimeout(timer)
      const allEvents: Array<Record<string, unknown>> = []
      const badLines: string[] = []
      for (const line of stdout.split(/\r?\n/)) {
        if (!line.trim()) continue
        try {
          allEvents.push(JSON.parse(line) as Record<string, unknown>)
        } catch {
          badLines.push(line.slice(0, 160))
        }
      }
      const events = allEvents.filter(
        (e): e is { type: string; data?: Record<string, unknown> } => typeof e['type'] === 'string',
      )
      const text = events
        .filter((e) => e.type === 'assistant.message')
        .map((e) => String(e.data?.['content'] ?? ''))
        .join('')
      resolve({
        exitCode: code,
        signal,
        timedOut,
        durationMs: Date.now() - started,
        stderr,
        stdout,
        events,
        badLines,
        allEvents,
        text,
      })
    })
  })
}

/** 断言辅助：取某一类事件 */
export function ofType(result: LiveRunResult, type: string): Array<Record<string, unknown>> {
  return result.events.filter((e) => e.type === type).map((e) => e.data ?? {})
}
