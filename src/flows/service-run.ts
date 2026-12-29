/**
 * 「启动服务」按钮的进程侧实现（起进程 / 探端口 / 回收旧进程）。
 *
 * 与 `flows/exec.ts` 的区别：门禁命令是**等它跑完**（有超时、拿退出码）；
 * 服务是**起完就放手**（detached + `unref` + `stdio: ignore`），不能把主进程
 * 的事件循环挂住。同样不经 shell：`command` 与 `args` 分开，参数里的
 * `;` / `&&` / `|` 不会被解释。
 *
 * Windows 上 `npm` / `npx` 是 `.cmd` 脚本，`spawn(..., { shell: false })` 会
 * ENOENT —— 与 `exec.ts` 同一条回退：交给 ComSpec 执行一次，参数逐项加引号。
 *
 * 端口由章程 `web_port` 提供：启动时注入 `PORT` / `SUPERAGENT_PORT`，并把它
 * 作为就绪判据。重开和删除都要核对进程与任务目录的归属。
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'

import { killTaskPortOwner, probePort, rememberServiceChild } from './port-alloc.js'

export interface StartServiceInput {
  command: string
  args: readonly string[]
  cwd: string
  port?: number
}

export interface StartServiceResult {
  started: boolean
  pid?: number
  detail?: string
}

/** 服务进程侧能力（测试注 fake，生产用 `createServiceRunner`） */
export interface ServiceRunnerPort {
  worktreeExists(path: string): boolean
  isListening(port: number): Promise<boolean>
  killOwner(port: number, dir: string): Promise<void>
  start(input: StartServiceInput): Promise<StartServiceResult>
  waitListening(port: number, timeoutMs: number): Promise<boolean>
}

const SPAWN_ACK_TIMEOUT_MS = 5_000
const LISTEN_POLL_INTERVAL_MS = 400

function quoteWinArg(arg: string): string {
  return /[\s"]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg
}

type SpawnAttempt =
  | { ok: true; pid: number | undefined }
  | { ok: false; notFound: boolean; detail: string }

/**
 * 起一个 detached 子进程，等 `spawn` / `error` 事件再返回。
 *
 * 只等到「系统接受了这次 spawn」为止，不等进程退出：服务的生命周期由用户
 * 点按钮与删除时的 `killTaskPortOwner` 决定。
 */
function spawnDetached(
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<SpawnAttempt> {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, [...args], {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
      })
    } catch (error) {
      resolve({
        ok: false,
        notFound: false,
        detail: error instanceof Error ? error.message : String(error),
      })
      return
    }

    let settled = false
    const finish = (result: SpawnAttempt): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.off('spawn', onSpawn)
      child.off('error', onError)
      resolve(result)
    }
    const onSpawn = (): void => {
      rememberServiceChild(child, options.cwd)
      // 不让子进程拖住主进程退出；服务本身继续跑
      try {
        child.unref()
      } catch {
        // 已经退出
      }
      finish({ ok: true, pid: child.pid })
    }
    const onError = (error: NodeJS.ErrnoException): void => {
      finish({
        ok: false,
        notFound: error.code === 'ENOENT',
        detail: error.message,
      })
    }
    const timer = setTimeout(() => {
      // 既没 spawn 也没 error：极端环境下别把按钮点击挂死
      try {
        child.unref()
      } catch {
        // ignore
      }
      finish({ ok: true, pid: child.pid })
    }, SPAWN_ACK_TIMEOUT_MS)

    child.once('spawn', onSpawn)
    child.once('error', onError)
  })
}

/** 生产实现：真实探测端口 + 真实起子进程 */
export function createServiceRunner(): ServiceRunnerPort {
  return {
    worktreeExists: (target) => existsSync(target),

    isListening: (port) => probePort(port),

    async killOwner(port, dir) {
      await killTaskPortOwner(port, dir)
    },

    async start(input) {
      const env: NodeJS.ProcessEnv = { ...process.env }
      if (input.port !== undefined) {
        env['PORT'] = String(input.port)
        env['SUPERAGENT_PORT'] = String(input.port)
      }

      const first = await spawnDetached(input.command, input.args, { cwd: input.cwd, env })
      if (first.ok) return { started: true, ...(first.pid === undefined ? {} : { pid: first.pid }) }

      if (process.platform === 'win32' && first.notFound) {
        const comspec = process.env.ComSpec ?? 'cmd.exe'
        const line = [input.command, ...input.args].map(quoteWinArg).join(' ')
        const second = await spawnDetached(comspec, ['/d', '/s', '/c', line], {
          cwd: input.cwd,
          env,
        })
        if (second.ok) {
          return { started: true, ...(second.pid === undefined ? {} : { pid: second.pid }) }
        }
        return { started: false, detail: second.detail }
      }

      return { started: false, detail: first.detail }
    },

    async waitListening(port, timeoutMs) {
      const deadline = Date.now() + Math.max(0, timeoutMs)
      for (;;) {
        if (await probePort(port)) return true
        if (Date.now() >= deadline) return false
        await new Promise((resolve) => setTimeout(resolve, LISTEN_POLL_INTERVAL_MS))
      }
    },
  }
}
