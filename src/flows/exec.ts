/**
 * `CommandPort` 的生产实现（docs/orchestration.md §8.2）。
 *
 * 硬边界：`spawn(cmd, args)` **不经 shell** —— `args` 里的 `;` / `&&` / `|` 不会被解释。
 * 白名单不做（§14.3-4）；`rejected` 通道保留，目前只用于 `spawn-failed`。
 */

import { spawn } from 'node:child_process'

import { DEFAULT_ORCHESTRATION_CONFIG } from '../config/defaults.js'
import type { CommandPort, CommandResult } from './ports.js'

export interface ExecOptions {
  /** 每路输出保留的末尾字节数（默认 4 KB） */
  maxTailBytes?: number
}

const DEFAULT_TAIL = DEFAULT_ORCHESTRATION_CONFIG.exec.tailBytes

function tail(buffer: string, limit: number): string {
  if (buffer.length <= limit) return buffer
  return buffer.slice(buffer.length - limit)
}

/** 杀进程树：Windows 用 `taskkill /T`，其他平台杀进程组 */
function killTree(pid: number | undefined): void {
  if (pid === undefined) return
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // 进程已退出
    }
  }
}

/**
 * Windows 上 `npm` / `npx` / `tsc` 是 `.cmd` 脚本，`spawn(..., { shell: false })`
 * 会直接 ENOENT。回退交给 ComSpec 执行一次：命令来自 `gates.json` 的机械校验，
 * 参数逐项加引号，避免空格把参数拆开。
 */
function quoteWinArg(arg: string): string {
  return /[\s"]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg
}

export function createCommandPort(options: ExecOptions = {}): CommandPort {
  const limit = options.maxTailBytes ?? DEFAULT_TAIL

  const runSpec = (
    cmd: string,
    args: string[],
    spec: { cwd: string; timeoutMs: number; env?: Record<string, string> },
  ): Promise<CommandResult> => {
    return new Promise((resolve) => {
      let child
      try {
        child = spawn(cmd, args, {
          cwd: spec.cwd,
          ...(spec.env ? { env: { ...process.env, ...spec.env } } : {}),
          shell: false,
          windowsHide: true,
          detached: process.platform !== 'win32',
        })
      } catch {
        resolve({
          exitCode: null,
          stdoutTail: '',
          stderrTail: '',
          timedOut: false,
          rejected: 'spawn-failed',
        })
        return
      }

      let stdout = ''
      let stderr = ''
      let timedOut = false
      let settled = false

      const finish = (result: CommandResult): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(result)
      }

      const timer = setTimeout(() => {
        timedOut = true
        killTree(child.pid)
      }, spec.timeoutMs)

      child.stdout?.on('data', (chunk: Buffer) => {
        stdout = tail(stdout + chunk.toString('utf8'), limit * 4)
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr = tail(stderr + chunk.toString('utf8'), limit * 4)
      })

      child.on('error', () => {
        finish({
          exitCode: null,
          stdoutTail: tail(stdout, limit),
          stderrTail: tail(stderr, limit),
          timedOut,
          rejected: 'spawn-failed',
        })
      })

      child.on('close', (code) => {
        finish({
          exitCode: timedOut ? null : code,
          stdoutTail: tail(stdout, limit),
          stderrTail: tail(stderr, limit),
          timedOut,
        })
      })
    })
  }

  return {
    async run(spec): Promise<CommandResult> {
      const result = await runSpec(spec.cmd, spec.args, spec)
      if (process.platform !== 'win32' || result.rejected !== 'spawn-failed') return result
      const comspec = process.env.ComSpec ?? 'cmd.exe'
      const line = [spec.cmd, ...spec.args].map(quoteWinArg).join(' ')
      return runSpec(comspec, ['/d', '/s', '/c', line], spec)
    },
  }
}
