/**
 * Antigravity 传输层。
 *
 * 三类通道：
 * 1. `AntigravityAcpTransport`：`agy acp` 子进程 + JSON-RPC 2.0 NDJSON（worker 长会话）；
 * 2. `AntigravityHeadlessProcess`：`agy --input-format stream-json --output-format stream-json`
 *    常驻子进程（零工具 + 结构化输出角色）；
 * 3. `execAntigravityCommand`：一次性子命令（`agy models` / `agy conversations clean`）。
 */

import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface, type Interface } from 'node:readline'

import { HarnessError } from '../types.js'
import { AntigravityRpcError, toAntigravityHarnessError } from './errors.js'
import {
  ANTIGRAVITY_INSTALL_HINT,
  resolveAntigravityLaunch,
  type AntigravityLaunchSpec,
} from './locate.js'
import {
  ANTIGRAVITY_ACP_METHODS,
  type AntigravityHeadlessEvent,
  type AntigravityRpcErrorBody,
} from './protocol.js'

const STDERR_TAIL_MAX = 8_192

export function buildAntigravityArgv(
  launch: AntigravityLaunchSpec,
  args: readonly string[],
): { command: string; args: string[] } {
  return {
    command: launch.agyPath,
    args: [...(launch.preArgs ?? []), ...args],
  }
}

function mergeEnv(extra?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (!extra) return env
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key]
    else env[key] = value
  }
  return env
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  )
}

function buildEnoentError(error: unknown): HarnessError {
  const detail = error instanceof Error ? error.message : String(error)
  return new HarnessError(
    'construction',
    `启动 Antigravity CLI 失败（ENOENT）：${ANTIGRAVITY_INSTALL_HINT} 原始错误：${detail}`,
    error,
  )
}

export type AntigravityServerRequestHandler = (
  method: string,
  params: unknown,
) => Promise<unknown> | unknown

export type AntigravityNotificationListener = (method: string, params: unknown) => void

export interface AntigravityAcpTransportOptions {
  /** 显式启动方式；省略时动态解析 */
  launch?: AntigravityLaunchSpec
  /** 追加在 `acp` 之后的参数（`--gemini-dir` / `--agent` 等） */
  acpArgs?: readonly string[]
  env?: Record<string, string | undefined>
  cwd?: string
  onServerRequest?: AntigravityServerRequestHandler
  /** 启动 + initialize 探活超时（毫秒），缺省 60s */
  startupTimeoutMs?: number
  /** 普通 RPC 默认超时（毫秒），缺省 30s；传 0 表示不设时限（session/prompt 用） */
  requestTimeoutMs?: number
}

interface PendingRequest {
  method: string
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timer?: ReturnType<typeof setTimeout>
}

/** `agy acp` JSON-RPC 2.0 传输层。 */
export class AntigravityAcpTransport {
  private readonly launch: AntigravityLaunchSpec
  private readonly acpArgs: readonly string[]
  private readonly extraEnv?: Record<string, string | undefined>
  private readonly cwd?: string
  private readonly startupTimeoutMs: number
  private readonly requestTimeoutMs: number
  private onServerRequest?: AntigravityServerRequestHandler

  private child: ChildProcessWithoutNullStreams | undefined
  private rl: Interface | undefined
  private started = false
  private starting: Promise<void> | undefined
  private stopped = false
  private nextId = 0
  private readonly pending = new Map<number, PendingRequest>()
  private readonly listeners = new Set<AntigravityNotificationListener>()
  private stderrTail = ''

  constructor(options: AntigravityAcpTransportOptions = {}) {
    this.launch = options.launch ?? resolveAntigravityLaunch()
    this.acpArgs = options.acpArgs ?? []
    this.extraEnv = options.env
    this.cwd = options.cwd
    this.onServerRequest = options.onServerRequest
    this.startupTimeoutMs = options.startupTimeoutMs ?? 60_000
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000
  }

  get isRunning(): boolean {
    return this.started && !this.stopped && this.child !== undefined && this.child.exitCode === null
  }

  getStderrTail(): string {
    return this.stderrTail
  }

  setServerRequestHandler(handler: AntigravityServerRequestHandler): void {
    this.onServerRequest = handler
  }

  onNotification(listener: AntigravityNotificationListener): () => void {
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
    const argv = buildAntigravityArgv(this.launch, ['acp', ...this.acpArgs])
    const child = spawn(argv.command, argv.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: mergeEnv(this.extraEnv),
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
      this.failAllPending(
        isEnoent(err)
          ? buildEnoentError(err)
          : new HarnessError(
              'connection',
              `Antigravity ACP 进程错误: ${err.message}${this.stderrSuffix()}`,
              err,
            ),
      )
    })

    child.on('exit', (code, signal) => {
      this.started = false
      const reason =
        signal !== null
          ? `Antigravity ACP 进程被信号 ${signal} 终止`
          : `Antigravity ACP 进程已退出（code=${String(code)}）`
      this.failAllPending(new HarnessError('connection', `${reason}${this.stderrSuffix()}`))
    })

    try {
      await this.sendRequestRaw(
        ANTIGRAVITY_ACP_METHODS.initialize,
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        },
        this.startupTimeoutMs,
      )
      this.started = true
    } catch (error) {
      await this.stop().catch(() => undefined)
      throw toAntigravityHarnessError(error)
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

  /** 发送通知（无 id、不等响应），如 `session/cancel`。 */
  notify(method: string, params?: unknown): void {
    const frame: Record<string, unknown> = { jsonrpc: '2.0', method }
    if (params !== undefined) frame.params = params
    this.writeFrame(frame)
  }

  private sendRequestRaw(
    method: string,
    params: unknown,
    timeoutMs: number,
  ): Promise<unknown> {
    const child = this.child
    if (!child || child.exitCode !== null || child.stdin.destroyed) {
      return Promise.reject(
        new HarnessError(
          'connection',
          `Antigravity ACP 进程未运行，无法发送 ${method}${this.stderrSuffix()}`,
        ),
      )
    }

    const id = ++this.nextId
    const frame: Record<string, unknown> = { jsonrpc: '2.0', id, method }
    if (params !== undefined) frame.params = params

    return new Promise<unknown>((resolve, reject) => {
      const entry: PendingRequest = { method, resolve, reject }
      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id)
          reject(
            new HarnessError(
              'timeout',
              `Antigravity ACP ${method} 超时（${timeoutMs}ms）${this.stderrSuffix()}`,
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
        reject(toAntigravityHarnessError(error))
      }
    })
  }

  private writeFrame(frame: Record<string, unknown>): void {
    const child = this.child
    if (!child || child.stdin.destroyed) {
      throw new HarnessError('connection', 'Antigravity ACP stdin 已关闭')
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

    const hasId = typeof msg.id === 'number' || typeof msg.id === 'string'
    const hasMethod = typeof msg.method === 'string'

    // 1. server -> client 反向请求
    if (hasId && hasMethod) {
      void this.handleServerRequest(msg.id as number | string, msg.method as string, msg.params)
      return
    }

    // 2. client -> server 响应
    if (hasId) {
      const key = typeof msg.id === 'number' ? msg.id : Number(msg.id)
      const pending = Number.isFinite(key) ? this.pending.get(key) : undefined
      if (!pending) return
      this.pending.delete(key)
      if (pending.timer) clearTimeout(pending.timer)

      if (msg.error && typeof msg.error === 'object') {
        const err = msg.error as AntigravityRpcErrorBody
        pending.reject(
          new AntigravityRpcError(
            {
              code: typeof err.code === 'number' ? err.code : -32603,
              message: typeof err.message === 'string' ? err.message : 'Antigravity RPC error',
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

    // 3. server -> client 通知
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

  private async handleServerRequest(
    id: number | string,
    method: string,
    params: unknown,
  ): Promise<void> {
    try {
      const result = this.onServerRequest ? await this.onServerRequest(method, params) : {}
      try {
        this.writeFrame({ jsonrpc: '2.0', id, result: result ?? {} })
      } catch {
        // 进程已退出
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      try {
        this.writeFrame({ jsonrpc: '2.0', id, error: { code: -32603, message } })
      } catch {
        // 进程已退出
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

    this.failAllPending(new HarnessError('connection', 'Antigravity ACP transport 已关闭'))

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

// ---------------------------------------------------------------------------
// 一次性子命令
// ---------------------------------------------------------------------------

export function execAntigravityCommand(
  launch: AntigravityLaunchSpec,
  args: readonly string[],
  options: { timeoutMs?: number; cwd?: string; env?: Record<string, string | undefined> } = {},
): Promise<{ stdout: string; stderr: string }> {
  const argv = buildAntigravityArgv(launch, args)
  return new Promise((resolve, reject) => {
    execFile(
      argv.command,
      argv.args,
      {
        timeout: options.timeoutMs ?? 30_000,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        ...(options.cwd ? { cwd: options.cwd } : {}),
        env: mergeEnv(options.env),
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(isEnoent(error) ? buildEnoentError(error) : error)
          return
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) })
      },
    )
  })
}

// ---------------------------------------------------------------------------
// headless 常驻进程
// ---------------------------------------------------------------------------

export interface AntigravityHeadlessProcessOptions {
  launch: AntigravityLaunchSpec
  /** 完整 CLI 参数（不含 agyPath / preArgs） */
  args: readonly string[]
  cwd: string
  env?: Record<string, string | undefined>
}

export interface AntigravityHeadlessExitInfo {
  code: number | null
  signal: NodeJS.Signals | null
  error?: Error
  stderrTail: string
}

/** headless（`--input-format stream-json --output-format stream-json`）常驻子进程。 */
export class AntigravityHeadlessProcess {
  private readonly options: AntigravityHeadlessProcessOptions
  private child: ChildProcessWithoutNullStreams | undefined
  private rl: Interface | undefined
  private stderrTail = ''
  private readonly eventListeners = new Set<(event: AntigravityHeadlessEvent) => void>()
  private readonly exitListeners = new Set<(info: AntigravityHeadlessExitInfo) => void>()
  private exited = false

  constructor(options: AntigravityHeadlessProcessOptions) {
    this.options = options
  }

  get isRunning(): boolean {
    return (
      !this.exited &&
      this.child !== undefined &&
      this.child.exitCode === null &&
      this.child.signalCode === null
    )
  }

  getStderrTail(): string {
    return this.stderrTail
  }

  onEvent(listener: (event: AntigravityHeadlessEvent) => void): () => void {
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }

  onExit(listener: (info: AntigravityHeadlessExitInfo) => void): () => void {
    this.exitListeners.add(listener)
    return () => {
      this.exitListeners.delete(listener)
    }
  }

  /** 启动并等待子进程真正 spawn（ENOENT 等错误在此抛出）。 */
  start(): Promise<void> {
    const argv = buildAntigravityArgv(this.options.launch, this.options.args)
    return new Promise<void>((resolve, reject) => {
      const child = spawn(argv.command, argv.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: mergeEnv(this.options.env),
        cwd: this.options.cwd,
        windowsHide: true,
      })
      this.child = child

      let spawned = false
      const onError = (err: Error): void => {
        this.exited = true
        const harnessError = isEnoent(err)
          ? buildEnoentError(err)
          : new HarnessError('connection', `Antigravity headless 进程错误: ${err.message}`, err)
        if (!spawned) reject(harnessError)
        this.notifyExit({ code: null, signal: null, error: harnessError, stderrTail: this.stderrTail })
      }
      child.once('spawn', () => {
        spawned = true
        resolve()
      })
      child.on('error', onError)

      child.stderr.on('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        this.stderrTail = (this.stderrTail + text).slice(-STDERR_TAIL_MAX)
      })

      const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
      this.rl = rl
      rl.on('line', (line) => this.handleLine(line))

      child.on('exit', (code, signal) => {
        this.exited = true
        this.rl?.close()
        this.rl = undefined
        this.notifyExit({ code, signal, stderrTail: this.stderrTail })
      })
    })
  }

  /** 写入一条 user 事件（prompt 走 stdin，避开 Windows 命令行 32k 长度限制）。 */
  sendUserMessage(content: string): void {
    const child = this.child
    if (!child || child.stdin.destroyed) {
      throw new HarnessError('connection', 'Antigravity headless stdin 已关闭')
    }
    child.stdin.write(
      `${JSON.stringify({ event: 'user', message: { content } })}\n`,
    )
  }

  /** 关闭 stdin 并等待进程退出（超时强杀）。 */
  async close(graceMs = 2_000): Promise<void> {
    const child = this.child
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // 已退出
        }
        done()
      }, graceMs)
      timer.unref?.()
      child.once('exit', done)
      try {
        child.stdin.end()
      } catch {
        done()
      }
    })
  }

  /** 立即终止（abort / 超时用）。 */
  kill(): void {
    const child = this.child
    if (!child || child.exitCode !== null) return
    // 先标记已退出，避免 `exit` 事件到达前 `isRunning` 仍为 true 被复用
    this.exited = true
    try {
      child.kill()
    } catch {
      // 已退出
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim()
    if (!trimmed) return
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed) as unknown
    } catch {
      return
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
    for (const listener of this.eventListeners) {
      try {
        listener(parsed as AntigravityHeadlessEvent)
      } catch {
        // 单个监听器异常不影响其他订阅方
      }
    }
  }

  private notifyExit(info: AntigravityHeadlessExitInfo): void {
    for (const listener of this.exitListeners) {
      try {
        listener(info)
      } catch {
        // 忽略
      }
    }
  }
}
