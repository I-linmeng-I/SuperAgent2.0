/**
 * ZCode `app-server --stdio` NDJSON JSON-RPC 传输层。
 *
 * 职责：
 * - spawn 子进程并维护生命周期（启动探活、异常退出清理、优雅关闭）；
 * - NDJSON 逐行收发（ZCode 协议帧不带 `jsonrpc` 字段）；
 * - client → server 请求/响应关联与超时控制；
 * - server → client 反向请求路由；
 * - notification 分发与 stderr 尾部收集。
 */

import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface, type Interface } from 'node:readline'

import { HarnessError } from '../types.js'
import { ZCodeRpcError, toZCodeHarnessError } from './errors.js'
import { ZCODE_METHODS, type ZCodeErrorBody } from './protocol.js'

export interface ZCodeLaunchSpec {
  command: string
  args: string[]
  builtinConfigPath?: string
}

export type ZCodeServerRequestHandler = (
  method: string,
  params: unknown,
) => Promise<unknown> | unknown

export type ZCodeNotificationListener = (method: string, params: unknown) => void

export interface ZCodeTransportOptions {
  /** 可选自定义启动命令（测试注入 fake server 用） */
  launch?: ZCodeLaunchSpec
  /** 传给子进程的额外环境变量（如 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`） */
  env?: Record<string, string | undefined>
  /** 子进程 cwd */
  cwd?: string
  /** server → client 反向请求处理器 */
  onServerRequest?: ZCodeServerRequestHandler
  /** 首次启动探活超时（毫秒），缺省 60s（本地冷启动实测约 24s） */
  startupTimeoutMs?: number
  /** 普通 RPC 请求默认超时（毫秒），缺省 30s */
  requestTimeoutMs?: number
}

const STDERR_TAIL_MAX = 8_192

export interface ResolveZCodeLaunchOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  /** 测试可注入进程路径探测结果，避免真查系统进程 */
  detectRunningProcessPaths?: () => string[]
  /** 测试可注入文件存在判定 */
  pathExists?: (target: string) => boolean
}

function defaultResourcesDirs(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
  if (platform === 'win32') {
    const roots = [
      env.ProgramFiles ? join(env.ProgramFiles, 'ZCode') : undefined,
      'C:\\Program Files\\ZCode',
      env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs', 'ZCode') : undefined,
      env['ProgramFiles(x86)'] ? join(env['ProgramFiles(x86)'], 'ZCode') : undefined,
    ].filter((item): item is string => Boolean(item))
    return [...new Set(roots.map((root) => join(root, 'resources')))]
  }
  if (platform === 'darwin') {
    return [
      '/Applications/ZCode.app/Contents/Resources',
      join(home, 'Applications', 'ZCode.app', 'Contents', 'Resources'),
    ]
  }
  return [
    '/opt/ZCode/resources',
    '/usr/lib/zcode/resources',
    '/usr/local/lib/zcode/resources',
    join(home, '.local', 'share', 'zcode', 'resources'),
  ]
}

/** 根据某条正在运行的 ZCode 进程路径（或命令行里的路径）推导其 `resources` 目录。 */
export function deriveZCodeResourcesDirFromProcessPath(
  rawPath: string,
  pathExists: (target: string) => boolean = existsSync,
): string | undefined {
  const cleaned = rawPath.trim().replace(/^["']|["']$/g, '')
  if (!cleaned) return undefined

  // 1. 直接命中 .../glm/zcode.cjs
  if (/[\\/]glm[\\/]zcode\.cjs$/i.test(cleaned)) {
    const resDir = dirname(dirname(cleaned))
    if (pathExists(join(resDir, 'glm', 'zcode.cjs'))) return resDir
  }

  // 2. macOS .app 包：.../ZCode.app/Contents/MacOS/ZCode -> .../ZCode.app/Contents/Resources
  const macMatch = /^(.+?\.app)[\\/]Contents[\\/]/i.exec(cleaned)
  if (macMatch?.[1]) {
    const resDir = join(macMatch[1], 'Contents', 'Resources')
    if (pathExists(join(resDir, 'glm', 'zcode.cjs'))) return resDir
  }

  // 3. Windows / Linux：从可执行文件所在目录向上最多 4 层找 `resources/glm/zcode.cjs` 或 `glm/zcode.cjs`
  let dir = dirname(cleaned)
  for (let depth = 0; depth < 4; depth += 1) {
    const nested = join(dir, 'resources')
    if (pathExists(join(nested, 'glm', 'zcode.cjs'))) return nested
    if (pathExists(join(dir, 'glm', 'zcode.cjs'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

/** 探测当前正在运行的 ZCode 进程路径（跨平台，失败静默返回空数组）。 */
export function detectRunningZCodeProcessPaths(
  platform: NodeJS.Platform = process.platform,
): string[] {
  try {
    if (platform === 'win32') {
      const out = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Get-Process -Name ZCode -ErrorAction SilentlyContinue | ForEach-Object { $_.Path } | Where-Object { $_ } | Select-Object -Unique',
        ],
        { encoding: 'utf8', timeout: 3_000, windowsHide: true },
      )
      return out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    }

    const out = execFileSync('ps', ['-ax', '-o', 'args='], {
      encoding: 'utf8',
      timeout: 2_000,
    })
    const results: string[] = []
    for (const line of out.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const cjsMatch = /([^\s"']+?[\\/]glm[\\/]zcode\.cjs)/i.exec(trimmed)
      if (cjsMatch?.[1]) {
        results.push(cjsMatch[1])
        continue
      }
      const appMatch = /(\/[^\s"']+?ZCode\.app\/Contents\/MacOS\/[^\s"']+)/i.exec(trimmed)
      if (appMatch?.[1]) {
        results.push(appMatch[1])
        continue
      }
      if (/zcode/i.test(trimmed)) {
        const firstToken = trimmed.split(/\s+/)[0]
        if (firstToken && firstToken.includes('/')) results.push(firstToken)
      }
    }
    return [...new Set(results)]
  } catch {
    return []
  }
}

function buildLaunchFromResourcesDir(
  resourcesDir: string,
  pathExists: (target: string) => boolean,
  explicitBuiltin?: string,
): ZCodeLaunchSpec | undefined {
  const cjsPath = join(resourcesDir, 'glm', 'zcode.cjs')
  if (!pathExists(cjsPath)) return undefined
  const builtinCandidate = join(resourcesDir, 'config', 'provider', 'zcode-builtin.json')
  const builtinConfigPath = pathExists(builtinCandidate) ? builtinCandidate : explicitBuiltin
  return {
    command: process.execPath,
    args: [cjsPath, 'app-server', '--stdio'],
    ...(builtinConfigPath ? { builtinConfigPath } : {}),
  }
}

/**
 * 定位本地 ZCode CLI 启动方式与 builtin provider 配置文件路径。
 *
 * 优先级：
 * 1. 当前正在运行的 ZCode 进程目录（最高优先级，以进程实际路径为准，防止乱改环境变量）；
 * 2. 显式环境变量 `ZCODE_CLI_PATH` / `ZCODE_BIN`（及 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`）；
 * 3. 各平台常见默认安装目录；
 * 4. 兜底 `PATH` 中的 `zcode`。
 */
export function resolveZCodeLaunch(
  envOrOptions: NodeJS.ProcessEnv | ResolveZCodeLaunchOptions = process.env,
): ZCodeLaunchSpec {
  const isOptions =
    'detectRunningProcessPaths' in envOrOptions ||
    'pathExists' in envOrOptions ||
    'platform' in envOrOptions ||
    'env' in envOrOptions
  const opts: ResolveZCodeLaunchOptions = isOptions
    ? (envOrOptions as ResolveZCodeLaunchOptions)
    : { env: envOrOptions as NodeJS.ProcessEnv }

  const env = opts.env ?? process.env
  const platform = opts.platform ?? process.platform
  const pathExists = opts.pathExists ?? existsSync
  const detectPaths =
    opts.detectRunningProcessPaths ?? (() => detectRunningZCodeProcessPaths(platform))

  const explicitBuiltin = env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE?.trim()

  // 1. 优先以当前正在运行的 ZCode 进程目录为准（覆盖环境变量，避免误配）
  for (const procPath of detectPaths()) {
    const resDir = deriveZCodeResourcesDirFromProcessPath(procPath, pathExists)
    if (!resDir) continue
    const fromProcess = buildLaunchFromResourcesDir(resDir, pathExists)
    if (fromProcess) return fromProcess
  }

  // 2. 显式环境变量
  const explicitCli = env.ZCODE_CLI_PATH?.trim() || env.ZCODE_BIN?.trim()
  if (explicitCli) {
    const isJs = /\.(?:cjs|mjs|js)$/i.test(explicitCli)
    const siblingBuiltin = join(dirname(explicitCli), '..', 'config', 'provider', 'zcode-builtin.json')
    const builtinConfigPath =
      explicitBuiltin || (pathExists(siblingBuiltin) ? siblingBuiltin : undefined)
    return {
      command: isJs ? process.execPath : explicitCli,
      args: isJs ? [explicitCli, 'app-server', '--stdio'] : ['app-server', '--stdio'],
      ...(builtinConfigPath ? { builtinConfigPath } : {}),
    }
  }

  // 3. 各平台常见默认安装目录
  for (const resDir of defaultResourcesDirs(platform, env)) {
    const fromDefault = buildLaunchFromResourcesDir(resDir, pathExists, explicitBuiltin)
    if (fromDefault) return fromDefault
  }

  // 4. 兜底 PATH 中的 zcode
  return {
    command: 'zcode',
    args: ['app-server', '--stdio'],
    ...(explicitBuiltin ? { builtinConfigPath: explicitBuiltin } : {}),
  }
}

interface PendingRequest {
  method: string
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timer?: ReturnType<typeof setTimeout>
}

export class ZCodeTransport {
  private readonly launch: ZCodeLaunchSpec
  private readonly extraEnv: Record<string, string | undefined>
  private readonly cwd?: string
  private readonly startupTimeoutMs: number
  private readonly requestTimeoutMs: number
  private onServerRequest?: ZCodeServerRequestHandler

  private child: ChildProcessWithoutNullStreams | undefined
  private rl: Interface | undefined
  private started = false
  private starting: Promise<void> | undefined
  private stopped = false
  private nextId = 0
  private readonly pending = new Map<string, PendingRequest>()
  private readonly listeners = new Set<ZCodeNotificationListener>()
  private stderrTail = ''

  constructor(options: ZCodeTransportOptions = {}) {
    this.launch = options.launch ?? resolveZCodeLaunch()
    this.extraEnv = options.env ?? {}
    this.cwd = options.cwd
    this.onServerRequest = options.onServerRequest
    this.startupTimeoutMs = options.startupTimeoutMs ?? 60_000
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000
  }

  get builtinConfigPath(): string | undefined {
    return this.launch.builtinConfigPath
  }

  get isRunning(): boolean {
    return this.started && !this.stopped && this.child !== undefined && this.child.exitCode === null
  }

  getStderrTail(): string {
    return this.stderrTail
  }

  setServerRequestHandler(handler: ZCodeServerRequestHandler): void {
    this.onServerRequest = handler
  }

  onNotification(listener: ZCodeNotificationListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async start(): Promise<void> {
    if (this.started && !this.stopped) return
    if (this.starting) return this.starting
    this.stopped = false
    this.starting = this.doStart().finally(() => {
      this.starting = undefined
    })
    return this.starting
  }

  private async doStart(): Promise<void> {
    const env: NodeJS.ProcessEnv = { ...process.env }
    if (this.launch.builtinConfigPath) {
      env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = this.launch.builtinConfigPath
    }
    for (const [k, v] of Object.entries(this.extraEnv)) {
      if (v === undefined) delete env[k]
      else env[k] = v
    }

    const child = spawn(this.launch.command, this.launch.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
      ...(this.cwd ? { cwd: this.cwd } : {}),
    })
    this.child = child

    child.stderr.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      this.stderrTail = (this.stderrTail + text).slice(-STDERR_TAIL_MAX)
    })

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
    this.rl = rl
    rl.on('line', (line) => this.handleLine(line))

    child.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code
      const hint =
        code === 'ENOENT'
          ? '。未找到 ZCode 可执行文件：最简单的方法是先打开 ZCode 桌面端（会自动识别其运行目录）；或在启动脚本（start.bat / start.sh）与系统环境变量中设置 ZCODE_CLI_PATH（指向 zcode.cjs 或 zcode 可执行文件），如配置文件不在同级目录还需设置 ZCODE_BUILTIN_PROVIDER_CONFIG_FILE（指向 zcode-builtin.json）。'
          : ''
      this.failAllPending(
        new HarnessError(
          'connection',
          `ZCode 进程启动失败: ${err.message}${hint}${this.stderrSuffix()}`,
          err,
        ),
      )
    })

    child.on('exit', (code, signal) => {
      this.started = false
      const reason =
        signal !== null
          ? `ZCode 进程被信号 ${signal} 终止`
          : `ZCode 进程已退出（code=${String(code)}）`
      this.failAllPending(new HarnessError('connection', `${reason}${this.stderrSuffix()}`))
    })

    // 发送一次 runtime/capabilities 作为就绪探活，确认 stdio RPC 管道已就绪。
    try {
      await this.sendRequestRaw(ZCODE_METHODS.runtimeCapabilities, {}, this.startupTimeoutMs)
      this.started = true
    } catch (error) {
      await this.stop().catch(() => undefined)
      throw toZCodeHarnessError(error)
    }
  }

  async request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs: number = this.requestTimeoutMs,
  ): Promise<T> {
    if (!this.started) {
      await this.start()
    }
    return (await this.sendRequestRaw(method, params, timeoutMs)) as T
  }

  private sendRequestRaw(
    method: string,
    params: unknown,
    timeoutMs: number,
  ): Promise<unknown> {
    const child = this.child
    if (!child || child.exitCode !== null || child.stdin.destroyed) {
      return Promise.reject(
        new HarnessError('connection', `ZCode 进程未运行，无法发送 ${method}${this.stderrSuffix()}`),
      )
    }

    const id = String(++this.nextId)
    const frame: Record<string, unknown> = { id, method }
    if (params !== undefined) frame.params = params

    return new Promise<unknown>((resolve, reject) => {
      const entry: PendingRequest = { method, resolve, reject }
      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id)
          reject(
            new HarnessError(
              'timeout',
              `ZCode RPC ${method} 超时（${timeoutMs}ms）${this.stderrSuffix()}`,
            ),
          )
        }, timeoutMs)
        entry.timer.unref?.()
      }
      this.pending.set(id, entry)

      try {
        this.writeFrame(frame)
      } catch (error) {
        if (entry.timer) clearTimeout(entry.timer)
        this.pending.delete(id)
        reject(toZCodeHarnessError(error))
      }
    })
  }

  private writeFrame(frame: Record<string, unknown>): void {
    const child = this.child
    if (!child || child.stdin.destroyed) {
      throw new HarnessError('connection', 'ZCode stdin 已关闭')
    }
    child.stdin.write(`${JSON.stringify(frame)}\n`)
  }

  private handleLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed) return

    let msg: Record<string, unknown>
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
      msg = parsed as Record<string, unknown>
    } catch {
      return
    }

    const hasId = typeof msg.id === 'string' || typeof msg.id === 'number'
    const hasMethod = typeof msg.method === 'string'

    // 1. Server -> Client 反向请求
    if (hasId && hasMethod) {
      void this.handleServerRequest(String(msg.id), msg.method as string, msg.params)
      return
    }

    // 2. Client -> Server 响应
    if (hasId) {
      const key = String(msg.id)
      const pending = this.pending.get(key)
      if (!pending) return
      this.pending.delete(key)
      if (pending.timer) clearTimeout(pending.timer)

      if (msg.error && typeof msg.error === 'object') {
        const err = msg.error as ZCodeErrorBody
        pending.reject(
          new ZCodeRpcError(
            {
              code: typeof err.code === 'number' ? err.code : -32603,
              message: typeof err.message === 'string' ? err.message : 'ZCode RPC error',
              ...(err.data !== undefined ? { data: err.data } : {}),
            },
            pending.method,
          ),
        )
      } else {
        pending.resolve(msg.result)
      }
      return
    }

    // 3. Server -> Client 通知
    if (hasMethod) {
      const method = msg.method as string
      for (const listener of this.listeners) {
        try {
          listener(method, msg.params)
        } catch {
          // 单个监听器异常不拖垮主分发循环
        }
      }
    }
  }

  private async handleServerRequest(id: string, method: string, params: unknown): Promise<void> {
    try {
      const result = this.onServerRequest ? await this.onServerRequest(method, params) : {}
      this.writeFrame({ id, result: result ?? {} })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      try {
        this.writeFrame({ id, error: { code: -32603, message } })
      } catch {
        // 进程已退出时静默忽略
      }
    }
  }

  private failAllPending(error: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id)
      if (entry.timer) clearTimeout(entry.timer)
      entry.reject(error)
    }
  }

  private stderrSuffix(): string {
    const tail = this.stderrTail.trim()
    return tail ? ` | stderr: ${tail.slice(-400)}` : ''
  }

  async stop(): Promise<void> {
    if (this.stopped && !this.child) return
    this.stopped = true
    this.started = false

    const child = this.child
    this.child = undefined
    if (this.rl) {
      this.rl.close()
      this.rl = undefined
    }

    this.failAllPending(new HarnessError('connection', 'ZCode transport 已关闭'))

    if (!child || child.exitCode !== null) return

    await new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        resolve()
      }

      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // 忽略已退出
        }
        done()
      }, 3_000)
      killTimer.unref?.()

      child.once('exit', done)
      try {
        child.stdin.end()
      } catch {
        // 忽略
      }
      try {
        child.kill()
      } catch {
        done()
      }
    })
  }
}
