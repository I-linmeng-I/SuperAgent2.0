/**
 * GIT. inspectRepo / initRepo —— 面板「仓库路径」一栏的数据来源。
 *
 * 用真 git 夹具（`git init` + 提交），因为被测的正是「这台机器上的 git 怎么回答」：
 * `for-each-ref` 的输出格式、detached HEAD 下的 symbolic-ref、空仓库没有 HEAD，
 * 这些行为 mock 不出来，mock 了也测不到真问题。
 */

import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createGitRunner, initRepo, inspectRepo } from '../../src/git/index.js'

let root: string
let runner: ReturnType<typeof createGitRunner>

function git(cwd: string, args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore', windowsHide: true })
}

function initRepoAt(dir: string, commit = true): void {
  git(dir, ['init'])
  git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/main'])
  if (commit) {
    git(dir, ['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '--allow-empty', '-m', 'init'])
  }
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-inspect-'))
  runner = createGitRunner()
})

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true })
})

describe('GIT inspectRepo', () => {
  it('INSPECT-01 普通目录 → exists 但没有仓库信息', async () => {
    const dir = path.join(root, 'plain')
    await fs.mkdir(dir)
    const info = await inspectRepo(runner, { path: dir })
    expect(info).toMatchObject({ exists: true, gitAvailable: true, isGit: false, isRoot: false })
    expect(info.branches).toEqual([])
    expect(info.defaultBranch).toBe('')
  })

  it('INSPECT-02 仓库根 → 列出全部分支，默认取当前分支', async () => {
    const dir = path.join(root, 'repo')
    await fs.mkdir(dir)
    initRepoAt(dir)
    git(dir, ['branch', 'dev'])

    const info = await inspectRepo(runner, { path: dir })
    expect(info).toMatchObject({ isGit: true, isRoot: true, hasCommit: true, defaultBranch: 'main' })
    expect(info.branches.sort()).toEqual(['dev', 'main'])
  })

  it('INSPECT-03 在仓库子目录里 → 报出外层仓库根，且不算可用', async () => {
    const dir = path.join(root, 'outer')
    await fs.mkdir(dir)
    initRepoAt(dir)
    const sub = path.join(dir, 'nested')
    await fs.mkdir(sub)

    const info = await inspectRepo(runner, { path: sub })
    expect(info).toMatchObject({ isGit: true, isRoot: false })
    // git 在 Windows 上输出正斜杠路径，比较前统一
    const norm = (value: string): string => value.replace(/\\/g, '/').toLowerCase()
    expect(norm(info.outerRoot ?? '')).toBe(norm(dir))
  })

  it('INSPECT-04 空仓库（init 未提交）→ isRoot 但 hasCommit false、无分支', async () => {
    const dir = path.join(root, 'empty')
    await fs.mkdir(dir)
    initRepoAt(dir, false)

    const info = await inspectRepo(runner, { path: dir })
    expect(info).toMatchObject({ isGit: true, isRoot: true, hasCommit: false, defaultBranch: '' })
    expect(info.branches).toEqual([])
  })

  it('INSPECT-05 detached HEAD → 退到 main', async () => {
    const dir = path.join(root, 'detached')
    await fs.mkdir(dir)
    initRepoAt(dir)
    git(dir, ['branch', 'dev'])
    git(dir, ['checkout', '--detach'])

    const info = await inspectRepo(runner, { path: dir })
    expect(info.defaultBranch).toBe('main')
  })
})

describe('GIT initRepo', () => {
  it('INIT-01 非 git 目录 → init + add + commit + 改分支名，之后即可用', async () => {
    const dir = path.join(root, 'fresh')
    await fs.mkdir(dir)
    await fs.writeFile(path.join(dir, 'README.md'), 'hello\n', 'utf8')

    const result = await initRepo(runner, { path: dir })
    expect(result.ok).toBe(true)
    expect(result.steps).toEqual(['git init', 'git add -A', 'git commit -m "init"', 'git branch -M main'])
    expect(result.inspection).toMatchObject({ isGit: true, isRoot: true, hasCommit: true, defaultBranch: 'main' })
    // 初始提交把工作区内容带进去了
    const log = execFileSync('git', ['log', '--oneline'], { cwd: dir, encoding: 'utf8' })
    expect(log.trim().split(/\r?\n/)).toHaveLength(1)
  })

  it('INIT-02 已可用的仓库原样返回，不改分支名', async () => {
    const dir = path.join(root, 'ready')
    await fs.mkdir(dir)
    initRepoAt(dir)
    git(dir, ['branch', 'keep'])

    const result = await initRepo(runner, { path: dir, baseBranch: 'renamed' })
    expect(result).toMatchObject({ ok: true, steps: [] })
    const branches = execFileSync('git', ['branch', '--format=%(refname:short)'], {
      cwd: dir,
      encoding: 'utf8',
    })
    expect(branches).not.toContain('renamed')
  })

  it('INIT-03 在别的仓库内部 → 拒绝，不动外层仓库', async () => {
    const dir = path.join(root, 'outer2')
    await fs.mkdir(dir)
    initRepoAt(dir)
    const sub = path.join(dir, 'child')
    await fs.mkdir(sub)

    const result = await initRepo(runner, { path: sub })
    expect(result.ok).toBe(false)
    expect(result.message).toContain('外层仓库')
    expect(result.steps).toEqual([])
  })

  it('INIT-04 相对路径 / 不存在的目录 → 拒绝', async () => {
    expect(await initRepo(runner, { path: 'relative/dir' })).toMatchObject({ ok: false })
    expect(await initRepo(runner, { path: path.join(root, 'nope') })).toMatchObject({ ok: false })
  })

  it('INIT-05 已 init 但没提交的仓库 → 不重复 init，只补提交与分支名', async () => {
    const dir = path.join(root, 'inited')
    await fs.mkdir(dir)
    initRepoAt(dir, false)

    const result = await initRepo(runner, { path: dir, baseBranch: 'trunk' })
    expect(result.ok).toBe(true)
    expect(result.steps).toEqual(['git add -A', 'git commit -m "init"', 'git branch -M trunk'])
    expect(result.inspection).toMatchObject({ hasCommit: true, defaultBranch: 'trunk' })
  })
})
