/**
 * 打开系统默认浏览器（跨平台，失败不致命）。
 *
 * 只做一件事：调平台自带的打开命令，**不阻塞进程**、不读取任何配置。
 * 是否该打开由调用方用 `shouldOpenBrowser` 决定。
 */

import { spawn } from 'node:child_process'

import { DEFAULT_BROWSER_OPEN_MODE, type BrowserOpenMode } from '../config/defaults.js'

/** 取平台命令：win32 `cmd /c start`、darwin `open`、其余 `xdg-open` */
function commandFor(url: string): { command: string; args: string[] } {
  if (process.platform === 'win32') {
    // start 的第一个参数是窗口标题，必须给空串，否则含引号的 URL 会被当标题
    return { command: 'cmd', args: ['/c', 'start', '', url] }
  }
  if (process.platform === 'darwin') return { command: 'open', args: [url] }
  return { command: 'xdg-open', args: [url] }
}

/** 当前是否应该自动打开面板 */
export function shouldOpenBrowser(mode: BrowserOpenMode | undefined, bootstrap: boolean): boolean {
  const effective = mode ?? DEFAULT_BROWSER_OPEN_MODE
  if (effective === 'never') return false
  if (effective === 'always') return true
  return bootstrap
}

/** 拉起浏览器；返回是否成功拉起（失败只应打日志，不影响启动） */
export function openBrowser(url: string): Promise<boolean> {
  const { command, args } = commandFor(url)
  return new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (ok: boolean): void => {
      if (settled) return
      settled = true
      resolve(ok)
    }
    try {
      const child = spawn(command, args, { detached: true, stdio: 'ignore' })
      child.once('error', () => finish(false))
      child.once('spawn', () => {
        child.unref()
        finish(true)
      })
    } catch {
      finish(false)
    }
  })
}
