/**
 * GIT. removeWorktree —— 删任务 worktree。
 *
 * 三个关键点：
 *
 * 1. **git 只清登记，不保证目录空了**。Windows 上目录里有被占用的文件时
 *    `worktree remove` 半途退出，登记被 prune 掉、目录留空壳 → 这里兜底 `rm`。
 * 2. **兜底删不掉要抛错**。否则上层播报「worktree 已清理」，实际留垃圾。
 * 3. **「worktree 不存在」要精确识别**。`no such file or directory` 太宽
 *    （锁文件读不到也这么报），放过去等于吞掉真失败。
 *
 * 用真实临时目录验兜底删除，git 命令本身走脚本化 runner。
 */

import { mkdtemp, mkdir, writeFile, rm as rmAsync, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { removeWorktree } from '../../src/git/index.js'
import type { GitResult, GitRunner } from '../../src/git/index.js'
import { HarnessError } from '../../src/domain/errors.js'

const created: string[] = []

/** 建一个真实的「worktree 目录」，里面放一个文件（模拟残留）。 */
async function fakeWorktree(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'sa-rw-'))
  created.push(dir)
  await writeFile(join(dir, 'README.md'), 'x')
  return dir
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

function scriptedRunner(results: GitResult[]): {
  runner: GitRunner
  calls: { args: string[]; cwd: string }[]
} {
  const calls: { args: string[]; cwd: string }[] = []
  const runner: GitRunner = async (args, opts) => {
    calls.push({ args, cwd: opts.cwd })
    return results[calls.length - 1] ?? { code: 0, stdout: '', stderr: '' }
  }
  return { runner, calls }
}

const REPO = 'C:/repo'

afterEach(async () => {
  for (const dir of created.splice(0)) await rmAsync(dir, { recursive: true, force: true })
})

describe('GIT removeWorktree', () => {
  it('GIT-RW-01 成功路径：先 remove 再 prune，目录被清掉', async () => {
    const worktree = await fakeWorktree()
    const { runner, calls } = scriptedRunner([{ code: 0, stdout: '', stderr: '' }])

    await removeWorktree(runner, { repoPath: REPO, worktree })

    expect(calls.map((c) => c.args)).toEqual([
      ['worktree', 'remove', '--force', worktree],
      ['worktree', 'prune'],
    ])
    expect(calls.every((c) => c.cwd === REPO)).toBe(true)
    expect(await exists(worktree)).toBe(false)
  })

  it('GIT-RW-02 git 报 not a working tree：不抛错，目录仍被兜底清掉', async () => {
    const worktree = await fakeWorktree()
    const { runner } = scriptedRunner([
      { code: 128, stdout: '', stderr: "fatal: 'x' is not a working tree" },
    ])

    await expect(removeWorktree(runner, { repoPath: REPO, worktree })).resolves.toBeUndefined()
    expect(await exists(worktree)).toBe(false)
  })

  it('GIT-RW-03 真失败：no such file or directory 不再被当成「worktree 不存在」', async () => {
    const worktree = await fakeWorktree()
    const { runner, calls } = scriptedRunner([
      { code: 128, stdout: '', stderr: 'fatal: unable to read index.lock: No such file or directory' },
    ])

    await expect(removeWorktree(runner, { repoPath: REPO, worktree })).rejects.toBeInstanceOf(
      HarnessError,
    )
    // 抛错即停，不 prune（不把登记擦掉），也不动目录
    expect(calls).toHaveLength(1)
    expect(await exists(worktree)).toBe(true)
  })

  it('GIT-RW-04 git 报成功但目录还在（半途退出）：照样清掉', async () => {
    const worktree = await fakeWorktree()
    await mkdir(join(worktree, 'nested'))
    const { runner } = scriptedRunner([{ code: 0, stdout: '', stderr: '' }])

    await removeWorktree(runner, { repoPath: REPO, worktree })

    expect(await exists(worktree)).toBe(false)
  })

  it('GIT-RW-05 目录本来就不在：静默通过（卡片重投可重放）', async () => {
    const worktree = join(tmpdir(), 'sa-rw-does-not-exist-xyz')
    const { runner } = scriptedRunner([])

    await expect(removeWorktree(runner, { repoPath: REPO, worktree })).resolves.toBeUndefined()
  })
})
