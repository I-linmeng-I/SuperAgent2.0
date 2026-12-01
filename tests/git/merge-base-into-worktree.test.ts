import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it } from 'vitest'

import {
  addWorktree,
  commitWorktree,
  createGitRunner,
  mergeBaseIntoWorktree,
  probeMerge,
  taskBranch,
} from '../../src/git/index.js'

const exec = promisify(execFile)
const runner = createGitRunner()
const roots: string[] = []

async function git(cwd: string, ...args: string[]): Promise<string> {
  try {
    const { stdout } = await exec('git', args, { cwd, windowsHide: true })
    return stdout.trim()
  } catch (error) {
    const detail = error as { stdout?: string; stderr?: string }
    throw new Error(
      `git ${args.join(' ')} failed: ${detail.stderr?.trim() || detail.stdout?.trim() || String(error)}`,
    )
  }
}

async function commitAll(cwd: string, message: string): Promise<void> {
  await git(cwd, 'add', '-A')
  await git(cwd, 'commit', '-m', message)
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'superagent-settle-git-'))
  roots.push(root)
  const repoPath = join(root, 'repo')
  const worktree = join(root, 'worktree')
  await mkdir(repoPath)
  await git(repoPath, 'init', '-b', 'main')
  await git(repoPath, 'config', 'user.email', 'tests@example.invalid')
  await git(repoPath, 'config', 'user.name', 'SuperAgent Tests')
  await writeFile(join(repoPath, 'file.txt'), 'base\n')
  await commitAll(repoPath, 'base')
  await addWorktree(runner, { repoPath, worktree, baseBranch: 'main', taskId: 't1' })
  return { root, repoPath, worktree }
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('mergeBaseIntoWorktree（真实临时仓库）', () => {
  it('干净基线对齐会留下待提交 MERGE_HEAD；提交后 task → base 探针干净且清场', async () => {
    const { repoPath, worktree } = await fixture()
    await writeFile(join(worktree, 'task.txt'), 'task\n')
    await commitAll(worktree, 'task work')
    await writeFile(join(repoPath, 'base.txt'), 'new base\n')
    await commitAll(repoPath, 'base moved')

    await expect(
      mergeBaseIntoWorktree(runner, { repoPath, worktree, baseBranch: 'main' }),
    ).resolves.toEqual({ status: 'clean' })
    await expect(git(worktree, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')).resolves.toBeTruthy()
    await expect(commitWorktree(runner, { worktree, message: 'align base' })).resolves.toBe(true)

    await expect(
      probeMerge(runner, { repoPath, branch: taskBranch('t1') }),
    ).resolves.toEqual({ status: 'clean' })
    expect((await runner(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: repoPath })).code).not.toBe(0)
    expect(await git(repoPath, 'status', '--porcelain')).toBe('')
  })

  it('没有新基线提交时返回 up-to-date，不留下合并现场', async () => {
    const { repoPath, worktree } = await fixture()

    await expect(
      mergeBaseIntoWorktree(runner, { repoPath, worktree, baseBranch: 'main' }),
    ).resolves.toEqual({ status: 'up-to-date' })
    expect((await runner(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: worktree })).code).not.toBe(0)
  })

  it('冲突保留 MERGE_HEAD 与 unmerged；未解决拒绝提交，无净差异解决后仍完成 merge commit', async () => {
    const { repoPath, worktree } = await fixture()
    await writeFile(join(worktree, 'file.txt'), 'task\n')
    await commitAll(worktree, 'task edits file')
    await writeFile(join(repoPath, 'file.txt'), 'base\nchanged\n')
    await commitAll(repoPath, 'base edits file')

    await expect(
      mergeBaseIntoWorktree(runner, { repoPath, worktree, baseBranch: 'main' }),
    ).resolves.toEqual({ status: 'conflict', files: ['file.txt'] })
    await expect(git(worktree, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')).resolves.toBeTruthy()
    expect(await git(worktree, 'ls-files', '-u')).toContain('file.txt')
    await expect(commitWorktree(runner, { worktree, message: 'must fail' })).rejects.toThrow(
      'unresolved merge conflicts',
    )

    // 即调用方提前暂存了带冲突标记的文件，也不能把「unmerged 已消失」误判为解决完成。
    await git(worktree, 'add', '-A')
    await expect(commitWorktree(runner, { worktree, message: 'must also fail' })).rejects.toThrow(
      'unresolved merge conflicts',
    )

    // 完全采用任务分支原文，冲突解决后相对任务 HEAD 没有净差异，也必须提交 MERGE_HEAD。
    // 工人负责把已解决文件暂存；commitWorktree 遇到任何 unmerged entry 都必须拒绝。
    await writeFile(join(worktree, 'file.txt'), 'task\n')
    await git(worktree, 'add', '-A')
    await expect(commitWorktree(runner, { worktree, message: 'resolve with task' })).resolves.toBe(true)
    expect((await runner(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: worktree })).code).not.toBe(0)
    const parents = await git(worktree, 'show', '-s', '--format=%P', 'HEAD')
    expect(parents.split(/\s+/)).toHaveLength(2)
    expect(await git(worktree, 'status', '--porcelain')).toBe('')
  })

  it('origin 存在时只使用 origin/main；fetch 失败不静默回退到较新的本地 main', async () => {
    const { root, repoPath, worktree } = await fixture()
    const origin = join(root, 'origin.git')
    await git(root, 'clone', '--bare', repoPath, origin)
    await git(repoPath, 'remote', 'add', 'origin', origin)
    await writeFile(join(repoPath, 'local-only.txt'), 'local is newer\n')
    await commitAll(repoPath, 'local base moved without publishing')

    await expect(
      mergeBaseIntoWorktree(runner, { repoPath, worktree, baseBranch: 'main' }),
    ).resolves.toEqual({ status: 'up-to-date' })

    await git(repoPath, 'remote', 'set-url', 'origin', join(root, 'missing-origin.git'))
    await expect(
      mergeBaseIntoWorktree(runner, { repoPath, worktree, baseBranch: 'main' }),
    ).rejects.toThrow('git fetch origin main failed')
    expect((await runner(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: worktree })).code).not.toBe(0)
  })
})
