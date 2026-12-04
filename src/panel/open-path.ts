/**
 * 在系统文件管理器里打开一个文件夹（任务 worktree 的一键入口）。
 *
 * 与 `pick-dir.ts` 同一套平台取舍，方向相反：不选，只打开。
 *
 * 硬边界：
 * - 只接受**绝对路径**，且必须存在、必须是目录（不打开文件、不猜路径）；
 * - 路径作为 `execFile` 的 argv，**绝不拼 shell 字符串**；
 * - 是否允许调用由 `server.ts` 用回环地址判定（同 `pick-dir`）。
 */

import { execFile } from 'node:child_process'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import type { OpenDirResult } from './types.js'

export interface OpenDirSpec {
  command: string
  args: string[]
  /**
   * 非 0 退出码是否算失败。
   *
   * Windows 的 `explorer.exe` 即使成功也常返回 1，不能据此报错；macOS / Linux 的
   * `open` / `xdg-open` 会如实返回错误码。
   */
  checkExitCode: boolean
}

export interface OpenDirSpecOptions {
  platform?: NodeJS.Platform
}

/** 平台命令描述（纯数据，便于单测）；不支持的平台返回 `undefined` */
export function openDirSpec(
  target: string,
  options: OpenDirSpecOptions = {},
): OpenDirSpec | undefined {
  const platform = options.platform ?? process.platform
  if (platform === 'win32') {
    return { command: 'explorer.exe', args: [target], checkExitCode: false }
  }
  if (platform === 'darwin') {
    return { command: 'open', args: [target], checkExitCode: true }
  }
  if (platform === 'linux') {
    return { command: 'xdg-open', args: [target], checkExitCode: true }
  }
  return undefined
}

export interface OpenDirRunner {
  (command: string, args: string[]): Promise<{ code: number; stderr: string }>
}

/** 默认执行器：不经过 shell，Windows 下不弹控制台窗口 */
const execFileRunner: OpenDirRunner = (command, args) =>
  new Promise((resolve) => {
    execFile(command, args, { windowsHide: true }, (error, _stdout, stderr) => {
      if (!error) {
        resolve({ code: 0, stderr: '' })
        return
      }
      const code = typeof error.code === 'number' ? error.code : 1
      resolve({ code, stderr: stderr || error.message })
    })
  })

export interface OpenDirOptions extends OpenDirSpecOptions {
  /** 测试注入：替代真实 execFile */
  run?: OpenDirRunner
}

/** 校验并打开文件夹 */
export async function openDirectoryInSystem(
  target: string,
  options: OpenDirOptions = {},
): Promise<OpenDirResult> {
  const trimmed = target.trim()
  if (trimmed === '' || !path.isAbsolute(trimmed)) {
    return { ok: false, reason: '路径必须是绝对路径' }
  }
  let stat
  try {
    stat = await fs.stat(trimmed)
  } catch {
    return { ok: false, reason: '目录不存在' }
  }
  if (!stat.isDirectory()) return { ok: false, reason: '目标不是目录' }

  const spec = openDirSpec(trimmed, options)
  if (!spec) {
    return { ok: false, reason: `不支持的平台：${options.platform ?? process.platform}` }
  }

  const run = options.run ?? execFileRunner
  const result = await run(spec.command, spec.args)
  if (spec.checkExitCode && result.code !== 0) {
    return { ok: false, reason: result.stderr.trim() || `打开失败（exit ${result.code}）` }
  }
  return { ok: true }
}
