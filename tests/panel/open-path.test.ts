/**
 * 系统文件管理器打开文件夹（面板「Active 任务」里的路径链接）。
 *
 * 这里只验纯逻辑：平台命令、路径校验、参数传递方式。真实的窗口不弹（`run` 注入）。
 */

import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { openDirSpec, openDirectoryInSystem, type OpenDirRunner } from '../../src/panel/open-path.js'

/**
 * 默认执行器会调 `node:child_process` 的 `execFile`；换掉它才好断言「传了什么选项」。
 * 盯住的回归：**不能**给 `explorer.exe` 传 `windowsHide: true` —— 那会把文件夹窗口
 * 建成隐藏窗口，接口回 200 但用户什么都看不到（实测窗口 `Visible = False`）。
 */
const spawned = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; args: string[]; options: unknown }>,
}))

vi.mock('node:child_process', () => ({
  execFile: (
    command: string,
    args: string[],
    optionsOrCallback: unknown,
    maybeCallback?: (error: unknown, stdout: string, stderr: string) => void,
  ) => {
    const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback
    const options = typeof optionsOrCallback === 'function' ? undefined : optionsOrCallback
    spawned.calls.push({ command, args, options })
    callback?.(null, '', '')
  },
}))

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

async function makeDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'sa-open-dir-'))
  tempDirs.push(dir)
  return dir
}

function recorder(): { run: OpenDirRunner; calls: Array<{ command: string; args: string[] }> } {
  const calls: Array<{ command: string; args: string[] }> = []
  return {
    calls,
    run: async (command, args) => {
      calls.push({ command, args })
      return { code: 0, stderr: '' }
    },
  }
}

describe('OPEN 系统打开文件夹', () => {
  it('OPEN-01 平台命令：Windows explorer（不看退出码）/ macOS open / Linux xdg-open', () => {
    expect(openDirSpec('D:\\a b', { platform: 'win32' })).toEqual({
      command: 'explorer.exe',
      args: ['D:\\a b'],
      checkExitCode: false,
    })
    expect(openDirSpec('/tmp/wt', { platform: 'darwin' })?.command).toBe('open')
    expect(openDirSpec('/tmp/wt', { platform: 'linux' })?.command).toBe('xdg-open')
    expect(openDirSpec('/tmp/wt', { platform: 'aix' })).toBeUndefined()
  })

  it('OPEN-02 拒绝相对路径、不存在的目录、文件', async () => {
    const dir = await makeDir()
    const file = path.join(dir, 'a.txt')
    await writeFile(file, 'x')

    expect(await openDirectoryInSystem('relative/wt', { platform: 'linux' })).toEqual({
      ok: false,
      reason: '路径必须是绝对路径',
    })
    expect(await openDirectoryInSystem(path.join(dir, 'missing'), { platform: 'linux' })).toEqual({
      ok: false,
      reason: '目录不存在',
    })
    expect(await openDirectoryInSystem(file, { platform: 'linux' })).toEqual({
      ok: false,
      reason: '目标不是目录',
    })
  })

  it('OPEN-03 路径作为 argv 传入，带空格也不拼 shell', async () => {
    const dir = await makeDir()
    const spaced = `${dir}${path.sep}带 空格`
    await mkdir(spaced)
    const rec = recorder()

    const result = await openDirectoryInSystem(spaced, { platform: 'linux', run: rec.run })

    expect(result).toEqual({ ok: true })
    expect(rec.calls).toEqual([{ command: 'xdg-open', args: [spaced] }])
  })

  it('OPEN-04 Windows 退出码 1 仍算成功；Linux 非 0 返回 stderr', async () => {
    const dir = await makeDir()

    const win = await openDirectoryInSystem(dir, {
      platform: 'win32',
      run: async () => ({ code: 1, stderr: '' }),
    })
    expect(win).toEqual({ ok: true })

    const linux = await openDirectoryInSystem(dir, {
      platform: 'linux',
      run: async () => ({ code: 4, stderr: 'no method available' }),
    })
    expect(linux).toEqual({ ok: false, reason: 'no method available' })
  })

  it('OPEN-05 默认执行器不隐藏窗口（windowsHide 会把 explorer 的文件夹窗口建成隐藏窗口）', async () => {
    const dir = await makeDir()
    spawned.calls.length = 0

    const result = await openDirectoryInSystem(dir, { platform: 'win32' })

    expect(result).toEqual({ ok: true })
    expect(spawned.calls).toHaveLength(1)
    const call = spawned.calls[0]!
    expect(call.command).toBe('explorer.exe')
    expect(call.args).toEqual([dir])
    expect((call.options as { windowsHide?: boolean } | undefined)?.windowsHide).not.toBe(true)
  })
})
