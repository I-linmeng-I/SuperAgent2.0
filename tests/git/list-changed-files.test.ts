/**
 * GIT. listChangedFiles —— worktree 相对 HEAD 的变更文件（门禁 `git_diff` 的输入）。
 *
 * 关键点：`--ignored=matching` 让被 `.gitignore` 隐藏的文件也进列表，
 * 否则工人改 `.env` / `*.local` 这类文件对门禁完全不可见。
 *
 * 只测纯逻辑（命令参数 + 输出解析），不建真仓库。
 */

import { describe, expect, it } from 'vitest'

import { listChangedFiles } from '../../src/git/index.js'
import type { GitResult, GitRunner } from '../../src/git/index.js'

function fakeRunner(result: GitResult): { runner: GitRunner; calls: string[][] } {
  const calls: string[][] = []
  const runner: GitRunner = async (args) => {
    calls.push(args)
    return result
  }
  return { runner, calls }
}

describe('GIT listChangedFiles', () => {
  it('GIT-01 解析 porcelain 输出为相对路径列表', async () => {
    const { runner } = fakeRunner({
      code: 0,
      stdout: ' M src/a.ts\n?? src/new.ts\n',
      stderr: '',
    })
    await expect(listChangedFiles(runner, 'C:/wt')).resolves.toEqual([
      'src/a.ts',
      'src/new.ts',
    ])
  })

  it('GIT-02 命令带 --ignored=matching（.gitignore 内的文件也要看得见）', async () => {
    const { runner, calls } = fakeRunner({ code: 0, stdout: '', stderr: '' })
    await listChangedFiles(runner, 'C:/wt')
    expect(calls[0]).toEqual(['status', '--porcelain', '--ignored=matching'])
  })

  it('GIT-03 被忽略的文件出现在列表里（!! 前缀）', async () => {
    const { runner } = fakeRunner({
      code: 0,
      stdout: '!! .env\n!! src/a.local\n',
      stderr: '',
    })
    await expect(listChangedFiles(runner, 'C:/wt')).resolves.toEqual(['.env', 'src/a.local'])
  })

  it('GIT-04 目录型忽略项（尾斜杠）被过滤，不淹掉列表', async () => {
    const { runner } = fakeRunner({
      code: 0,
      stdout: '!! node_modules/\n!! .env\n',
      stderr: '',
    })
    await expect(listChangedFiles(runner, 'C:/wt')).resolves.toEqual(['.env'])
  })

  it('GIT-05 重命名取箭头后的新路径', async () => {
    const { runner } = fakeRunner({
      code: 0,
      stdout: 'R  src/old.ts -> src/new.ts\n',
      stderr: '',
    })
    await expect(listChangedFiles(runner, 'C:/wt')).resolves.toEqual(['src/new.ts'])
  })

  it('GIT-06 命令失败 → 空列表（不抛）', async () => {
    const { runner } = fakeRunner({ code: 128, stdout: '', stderr: 'fatal: not a git repo' })
    await expect(listChangedFiles(runner, 'C:/wt')).resolves.toEqual([])
  })

  it('GIT-07 空行被丢弃', async () => {
    const { runner } = fakeRunner({
      code: 0,
      stdout: ' M src/a.ts\n\n\n',
      stderr: '',
    })
    await expect(listChangedFiles(runner, 'C:/wt')).resolves.toEqual(['src/a.ts'])
  })
})
