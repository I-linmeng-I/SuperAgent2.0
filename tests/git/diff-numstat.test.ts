/**
 * GIT. diffNumstat —— worktree 相对 HEAD 的逐文件改动统计（播报「本轮修改」的数据源）。
 *
 * 为什么不让模型自己数：行数模型数不准，而 `+N −M` 是要给用户看的东西。
 * 两个数据源拼起来：已跟踪文件走 `git diff --numstat HEAD`，新文件走
 * `git status --porcelain` + 数行（numstat 对 untracked 不报数）。
 *
 * 只测纯逻辑（命令参数 + 输出解析），临时目录只为验证 untracked 数行。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { diffNumstat } from '../../src/git/index.js'
import type { GitResult, GitRunner } from '../../src/git/index.js'

const ok = (stdout: string): GitResult => ({ code: 0, stdout, stderr: '' })
const fail: GitResult = { code: 128, stdout: '', stderr: 'fatal: not a git repo' }

/** 按调用顺序依次返回结果（第 1 次 diff，第 2 次 status） */
function sequenceRunner(results: GitResult[]): { runner: GitRunner; calls: string[][] } {
  const calls: string[][] = []
  const runner: GitRunner = async (args) => {
    calls.push(args)
    return results[Math.min(calls.length - 1, results.length - 1)] ?? fail
  }
  return { runner, calls }
}

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa-diff-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('GIT diffNumstat', () => {
  it('GIT-NUM-01 解析 numstat 的三段（插入 / 删除 / 路径）', async () => {
    const { runner } = sequenceRunner([ok('120\t8\tsrc/panel/assets.ts\n31\t0\tREADME.md\n'), ok('')])
    await expect(diffNumstat(runner, 'C:/wt')).resolves.toEqual([
      { path: 'README.md', insertions: 31, deletions: 0, binary: false },
      { path: 'src/panel/assets.ts', insertions: 120, deletions: 8, binary: false },
    ])
  })

  it('GIT-NUM-02 命令参数：--numstat --no-renames HEAD，再取 status', async () => {
    const { runner, calls } = sequenceRunner([ok(''), ok('')])
    await diffNumstat(runner, 'C:/wt')
    expect(calls[0]).toEqual(['diff', '--numstat', '--no-renames', 'HEAD'])
    expect(calls[1]).toEqual(['status', '--porcelain', '--untracked-files=all'])
  })

  it('GIT-NUM-03 二进制文件 numstat 报 `-`：行数记 0 并打标', async () => {
    const { runner } = sequenceRunner([ok('-\t-\tassets/logo.png\n'), ok('')])
    await expect(diffNumstat(runner, 'C:/wt')).resolves.toEqual([
      { path: 'assets/logo.png', insertions: 0, deletions: 0, binary: true },
    ])
  })

  it('GIT-NUM-04 untracked 文件按实际行数计插入', async () => {
    const dir = makeTempDir()
    writeFileSync(join(dir, 'new.ts'), 'a\nb\nc\n', 'utf8')
    const { runner } = sequenceRunner([ok(''), ok('?? new.ts\n')])
    await expect(diffNumstat(runner, dir)).resolves.toEqual([
      { path: 'new.ts', insertions: 3, deletions: 0, binary: false },
    ])
  })

  it('GIT-NUM-05 同一文件在 diff 里已有统计时不被 untracked 覆盖', async () => {
    const { runner } = sequenceRunner([ok('5\t1\tsrc/a.ts\n'), ok('?? src/a.ts\n')])
    const stats = await diffNumstat(runner, 'C:/wt')
    expect(stats).toEqual([{ path: 'src/a.ts', insertions: 5, deletions: 1, binary: false }])
  })

  it('GIT-NUM-06 目录型 untracked 项（尾斜杠）被丢弃', async () => {
    const { runner } = sequenceRunner([ok(''), ok('?? node_modules/\n')])
    await expect(diffNumstat(runner, 'C:/wt')).resolves.toEqual([])
  })

  it('GIT-NUM-07 带引号的路径被去引号', async () => {
    const { runner } = sequenceRunner([ok('2\t0\t"src/有空格.ts"\n'), ok('')])
    await expect(diffNumstat(runner, 'C:/wt')).resolves.toEqual([
      { path: 'src/有空格.ts', insertions: 2, deletions: 0, binary: false },
    ])
  })

  it('GIT-NUM-08 diff 失败也不抛，只靠 status 的 untracked', async () => {
    const dir = makeTempDir()
    writeFileSync(join(dir, 'x.ts'), '1\n2\n', 'utf8')
    const { runner } = sequenceRunner([fail, ok('?? x.ts\n')])
    await expect(diffNumstat(runner, dir)).resolves.toEqual([
      { path: 'x.ts', insertions: 2, deletions: 0, binary: false },
    ])
  })

  it('GIT-NUM-09 空输出 → 空列表', async () => {
    const { runner } = sequenceRunner([ok(''), ok('')])
    await expect(diffNumstat(runner, 'C:/wt')).resolves.toEqual([])
  })

  it('GIT-NUM-10 结果按路径排序（播报顺序稳定）', async () => {
    const { runner } = sequenceRunner([ok('1\t0\tz.ts\n1\t0\ta.ts\n1\t0\tm.ts\n'), ok('')])
    const stats = await diffNumstat(runner, 'C:/wt')
    expect(stats.map((s) => s.path)).toEqual(['a.ts', 'm.ts', 'z.ts'])
  })

  it('GIT-NUM-11 untracked 文件读不到时不炸（记 0 行）', async () => {
    const { runner } = sequenceRunner([ok(''), ok('?? gone.ts\n')])
    await expect(diffNumstat(runner, 'C:/不存在的目录')).resolves.toEqual([
      { path: 'gone.ts', insertions: 0, deletions: 0, binary: false },
    ])
  })

  it('GIT-NUM-12 空文件计 0 行，不虚报 1 行', async () => {
    const dir = makeTempDir()
    writeFileSync(join(dir, 'empty.ts'), '', 'utf8')
    const { runner } = sequenceRunner([ok(''), ok('?? empty.ts\n')])
    await expect(diffNumstat(runner, dir)).resolves.toEqual([
      { path: 'empty.ts', insertions: 0, deletions: 0, binary: false },
    ])
  })
})
