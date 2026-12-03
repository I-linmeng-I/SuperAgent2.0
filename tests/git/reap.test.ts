/**
 * GIT. reapProcessesUnder —— 按目录回收锁住 worktree 的进程。
 *
 * 工人把 dev server 起在章程 `web_port` 之外时，`killPortOwner` 抓不到它，而它的
 * cwd 停在 worktree 里 —— Windows 上目录删不掉。这里按命令行里的绝对路径兜底。
 *
 * 全程注入 exec，不起真进程：要验的是「匹配/不匹配、失败吞掉、不杀自己」这四条
 * 判定逻辑，真机行为由 `tests/live/worktree-release-probe.ts` 覆盖。
 */

import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import { reapProcessesUnder } from '../../src/git/reap.js'
import type { ReapExec } from '../../src/git/reap.js'

const DIR = resolve('sa-reap-fixture', 'task-1')

/** 造一个 exec：第一次调用返回进程清单，后续（taskkill）返回空。 */
function scriptedExec(listing: unknown): {
  exec: ReapExec
  calls: { file: string; args: readonly string[] }[]
} {
  const calls: { file: string; args: readonly string[] }[] = []
  const exec: ReapExec = async (file, args) => {
    calls.push({ file, args })
    if (file !== 'powershell') return ''
    return typeof listing === 'string' ? listing : JSON.stringify(listing)
  }
  return { exec, calls }
}

function killed(calls: { file: string; args: readonly string[] }[]): string[] {
  return calls.filter((c) => c.file === 'taskkill').map((c) => c.args.at(-1) ?? '')
}

describe('GIT reapProcessesUnder', () => {
  it('REAP-01 命令行含该目录（正斜杠、大小写不同）→ 杀掉，返回 PID', async () => {
    const { exec, calls } = scriptedExec([
      // 工人真会写成正斜杠的相对形式：同一个目录，写法不同
      { ProcessId: 4321, CommandLine: `node "${DIR.replace(/\\/g, '/')}/server.js" --port 5000` },
      { ProcessId: 9999, CommandLine: 'node C:/other/repo/server.js' },
    ])

    await expect(reapProcessesUnder(DIR, exec, 'win32')).resolves.toEqual([4321])
    expect(killed(calls)).toEqual(['4321'])
  })

  it('REAP-02 没有进程命中 → 返回空且不调 taskkill（不误杀别的项目）', async () => {
    const { exec, calls } = scriptedExec([
      { ProcessId: 4321, CommandLine: 'node C:/other/repo/server.js' },
    ])

    await expect(reapProcessesUnder(DIR, exec, 'win32')).resolves.toEqual([])
    expect(killed(calls)).toEqual([])
  })

  it('REAP-03 非 Windows 直接返回空：POSIX 允许删掉被当 cwd 的目录', async () => {
    const { exec, calls } = scriptedExec([{ ProcessId: 4321, CommandLine: DIR }])

    await expect(reapProcessesUnder(DIR, exec, 'linux')).resolves.toEqual([])
    expect(calls).toEqual([])
  })

  it('REAP-04 列举进程就失败 → 返回空，不向上抛（删不掉的目录不许卡住结单）', async () => {
    const exec: ReapExec = async () => {
      throw new Error('powershell 不可用')
    }

    await expect(reapProcessesUnder(DIR, exec, 'win32')).resolves.toEqual([])
  })

  it('REAP-05 只有一条结果时 ConvertTo-Json 输出对象而非数组，照样认', async () => {
    const { exec, calls } = scriptedExec({ ProcessId: 4321, CommandLine: `${DIR}\\server.js` })

    await expect(reapProcessesUnder(DIR, exec, 'win32')).resolves.toEqual([4321])
    expect(killed(calls)).toEqual(['4321'])
  })

  it('REAP-06 输出不是 JSON / 缺字段 → 返回空，不抛错', async () => {
    for (const listing of ['', 'not json', [{ ProcessId: null }], [{ CommandLine: DIR }]]) {
      const { exec, calls } = scriptedExec(listing)
      await expect(reapProcessesUnder(DIR, exec, 'win32')).resolves.toEqual([])
      expect(killed(calls)).toEqual([])
    }
  })

  it('REAP-07 命令行命中自己也不杀（自杀会打断正在跑的结单）', async () => {
    const { exec, calls } = scriptedExec([
      { ProcessId: process.pid, CommandLine: `node ${DIR}\\server.js` },
    ])

    await expect(reapProcessesUnder(DIR, exec, 'win32')).resolves.toEqual([])
    expect(killed(calls)).toEqual([])
  })

  it('REAP-08 目录名只是别的前缀（task-1 vs task-10）→ 不命中，不误杀隔壁任务', async () => {
    const { exec, calls } = scriptedExec([
      { ProcessId: 4321, CommandLine: `node "${resolve('sa-reap-fixture', 'task-10')}\\server.js"` },
      { ProcessId: 5678, CommandLine: `node "${DIR}"` },
    ])

    await expect(reapProcessesUnder(DIR, exec, 'win32')).resolves.toEqual([5678])
    expect(killed(calls)).toEqual(['5678'])
  })
})
