/**
 * GIT. checkRepoReady —— 项目仓库可用性硬校验。
 *
 * 五种不合格原因各有独立分支，必须能分清，因为面板给的修复命令完全不同：
 * git 没装 / 路径不存在 / 不是仓库 / 是别人的子目录 / base 分支切不出来。
 *
 * 只测判定逻辑（脚本化 GitRunner + 真实存在的临时目录探 `existsSync`），不建真仓库；
 * 真仓库路径由 `tests/panel/projects.test.ts` 覆盖。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { checkRepoReady } from '../../src/git/index.js'
import type { GitResult, GitRunner } from '../../src/git/index.js'

function ok(stdout = ''): GitResult {
  return { code: 0, stdout, stderr: '' }
}

function failed(stderr = 'boom'): GitResult {
  return { code: 1, stdout: '', stderr }
}

/** 按调用顺序返回脚本化结果；脚本用尽后一律返回成功。 */
function scriptedRunner(results: GitResult[]): {
  runner: GitRunner
  calls: { args: string[]; cwd: string }[]
} {
  const calls: { args: string[]; cwd: string }[] = []
  const runner: GitRunner = async (args, opts) => {
    calls.push({ args, cwd: opts.cwd })
    return results[calls.length - 1] ?? ok()
  }
  return { runner, calls }
}

/** 现存的空目录（喂 `existsSync`） */
async function realDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'sa2-repocheck-'))
}

const BASE_BRANCH = 'main'

describe('GIT checkRepoReady', () => {
  it('GIT-RC-01 git 不可用 → git-missing，且不给修复命令', async () => {
    const dir = await realDir()
    try {
      const { runner } = scriptedRunner([failed('git: not found')])
      const result = await checkRepoReady(runner, {
        repoPath: dir,
        baseBranch: BASE_BRANCH,
        probeCwd: dir,
      })
      expect(result).toMatchObject({ ok: false, problem: 'git-missing' })
      expect(result.fix).toEqual([])
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('GIT-RC-02 路径不存在 → path-missing，且不跑 rev-parse', async () => {
    const dir = await realDir()
    try {
      const missing = path.join(dir, 'no-such-dir')
      const { runner, calls } = scriptedRunner([ok('git version 2.43.0')])
      const result = await checkRepoReady(runner, {
        repoPath: missing,
        baseBranch: BASE_BRANCH,
        probeCwd: dir,
      })
      expect(result).toMatchObject({ ok: false, problem: 'path-missing' })
      expect(result.message).toContain(missing)
      expect(calls).toHaveLength(1)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('GIT-RC-03 不是仓库 → not-a-repo，并给 git init 四条命令', async () => {
    const dir = await realDir()
    try {
      const { runner } = scriptedRunner([
        ok('git version 2.43.0'),
        failed('fatal: not a git repository'),
      ])
      const result = await checkRepoReady(runner, { repoPath: dir, baseBranch: BASE_BRANCH })
      expect(result).toMatchObject({ ok: false, problem: 'not-a-repo' })
      expect(result.message).toContain('不是 git 仓库')
      expect(result.fix).toEqual([
        `git -C "${dir}" init`,
        `git -C "${dir}" add -A`,
        `git -C "${dir}" commit -m "init"`,
        `git -C "${dir}" branch -M ${BASE_BRANCH}`,
      ])
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('GIT-RC-04 在别的仓库内部 → nested-repo（静默污染外层必须挡住）', async () => {
    const dir = await realDir()
    try {
      const { runner } = scriptedRunner([
        ok('git version 2.43.0'),
        ok('C:/outer/repo\n'),
      ])
      const result = await checkRepoReady(runner, { repoPath: dir, baseBranch: BASE_BRANCH })
      expect(result).toMatchObject({ ok: false, problem: 'nested-repo' })
      expect(result.message).toContain('C:/outer/repo')
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('GIT-RC-05 toplevel 与 repoPath 只差尾分隔符/大小写时算同一个仓库', async () => {
    const dir = await realDir()
    try {
      const { runner } = scriptedRunner([
        ok('git version 2.43.0'),
        ok(`${dir}${path.sep}\n`),
        ok('abc123\n'),
      ])
      const result = await checkRepoReady(runner, { repoPath: dir, baseBranch: BASE_BRANCH })
      expect(result).toEqual({ ok: true })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('GIT-RC-06 空仓库（HEAD 都没有）→ no-base-branch，给完整初始化命令', async () => {
    const dir = await realDir()
    try {
      const { runner } = scriptedRunner([
        ok('git version 2.43.0'),
        ok(`${dir}\n`),
        failed(''), // base 分支
        failed(''), // HEAD
      ])
      const result = await checkRepoReady(runner, { repoPath: dir, baseBranch: BASE_BRANCH })
      expect(result).toMatchObject({ ok: false, problem: 'no-base-branch' })
      expect(result.message).toContain('没有任何提交')
      expect(result.fix).toHaveLength(4)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('GIT-RC-07 有提交但 base 分支不存在 → no-base-branch，给建分支命令', async () => {
    const dir = await realDir()
    try {
      const { runner } = scriptedRunner([
        ok('git version 2.43.0'),
        ok(`${dir}\n`),
        failed(''),
        ok('abc123\n'),
      ])
      const result = await checkRepoReady(runner, { repoPath: dir, baseBranch: 'release-9' })
      expect(result).toMatchObject({ ok: false, problem: 'no-base-branch' })
      expect(result.message).toContain('release-9')
      expect(result.fix).toEqual([
        `git -C "${dir}" branch --list`,
        `git -C "${dir}" branch release-9`,
      ])
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('GIT-RC-08 通过时返回 {ok:true}；探版本用 probeCwd，其余用 repoPath', async () => {
    const dir = await realDir()
    const probe = await realDir()
    try {
      const { runner, calls } = scriptedRunner([
        ok('git version 2.43.0'),
        ok(`${dir}\n`),
        ok('abc123\n'),
      ])
      const result = await checkRepoReady(runner, {
        repoPath: dir,
        baseBranch: BASE_BRANCH,
        probeCwd: probe,
      })
      expect(result).toEqual({ ok: true })
      expect(calls[0]).toEqual({ args: ['--version'], cwd: probe })
      expect(calls[1]).toEqual({ args: ['rev-parse', '--show-toplevel'], cwd: dir })
      expect(calls[2]).toEqual({
        args: ['rev-parse', '--verify', '--quiet', `${BASE_BRANCH}^{commit}`],
        cwd: dir,
      })
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
      await fs.rm(probe, { recursive: true, force: true })
    }
  })
})
