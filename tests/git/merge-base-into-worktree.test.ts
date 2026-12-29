import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { afterEach, describe, expect, it } from 'vitest'

import {
  addWorktree,
  commitBaselineChanges,
  commitMerge,
  commitWorktree,
  createGitRunner,
  discardBaselineChanges,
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

  it('任务目录有未跟踪文件挡住合并时返回 worktree-dirty，落盘后重试即干净', async () => {
    const { repoPath, worktree } = await fixture()
    // 真实场景：工人下载的素材与基线同名，用户把同一份素材也提交到了 main。
    await writeFile(join(repoPath, 'asset.txt'), 'same\n')
    await commitAll(repoPath, 'base adds asset')
    await writeFile(join(worktree, 'asset.txt'), 'same\n')

    const result = await mergeBaseIntoWorktree(runner, { repoPath, worktree, baseBranch: 'main' })
    expect(result.status).toBe('worktree-dirty')
    expect(result.status === 'worktree-dirty' ? result.files : []).toContain('asset.txt')
    // 不是冲突：不留合并现场，MERGE_HEAD 也不该出现。
    expect((await runner(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: worktree })).code).not.toBe(0)

    await expect(commitWorktree(runner, { worktree, message: 'commit task work' })).resolves.toBe(true)
    await expect(
      mergeBaseIntoWorktree(runner, { repoPath, worktree, baseBranch: 'main' }),
    ).resolves.toEqual({ status: 'clean' })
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
    const repair = { repoPath, worktree, baseBranch: 'main', repairedFiles: ['file.txt'] }
    await expect(mergeBaseIntoWorktree(runner, repair)).resolves.toMatchObject({ status: 'conflict' })
    await expect(commitWorktree(runner, { worktree, message: 'must fail' })).rejects.toThrow(
      'unresolved merge conflicts',
    )

    const marked = await git(worktree, 'show', 'AUTO_MERGE:file.txt')
    await expect(commitWorktree(runner, { worktree, message: 'retry', deferPendingMerge: true })).resolves.toBe(false)
    await rm(join(worktree, 'file.txt'))
    await expect(mergeBaseIntoWorktree(runner, repair)).resolves.toMatchObject({ status: 'conflict', reason: expect.stringContaining('删除') })
    await writeFile(join(worktree, 'file.txt'), 'binary\0data')
    await expect(mergeBaseIntoWorktree(runner, repair)).resolves.toMatchObject({ status: 'conflict', reason: expect.stringContaining('二进制') })
    await writeFile(join(worktree, 'file.txt'), 'task\n')
    await expect(mergeBaseIntoWorktree(runner, { ...repair, repairedFiles: [] })).resolves.toMatchObject({ status: 'conflict' })
    await expect(mergeBaseIntoWorktree(runner, repair)).resolves.toMatchObject({ status: 'clean' })
    expect(await git(worktree, 'ls-files', '-u')).toBe('')
    await writeFile(join(worktree, 'file.txt'), marked)
    await git(worktree, 'add', '-A')
    await expect(commitWorktree(runner, { worktree, message: 'must also fail' })).rejects.toThrow(
      'unresolved merge conflicts',
    )

    // 完全采用任务分支原文，冲突解决后相对任务 HEAD 没有净差异，也必须提交 MERGE_HEAD。
    await writeFile(join(worktree, 'file.txt'), 'task\n')
    await git(worktree, 'add', '-A')
    await expect(commitWorktree(runner, { worktree, message: 'resolve with task' })).resolves.toBe(true)
    expect((await runner(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: worktree })).code).not.toBe(0)
    const parents = await git(worktree, 'show', '-s', '--format=%P', 'HEAD')
    expect(parents.split(/\s+/)).toHaveLength(2)
    expect(await git(worktree, 'status', '--porcelain')).toBe('')
  })

  it('probeMerge 遇到真正的内容冲突仍返回冲突文件', async () => {
    const { repoPath, worktree } = await fixture()
    await writeFile(join(worktree, 'file.txt'), 'task\n')
    await commitAll(worktree, 'task edits file')
    await writeFile(join(repoPath, 'file.txt'), 'base\nchanged\n')
    await commitAll(repoPath, 'base edits file')

    await expect(probeMerge(runner, { repoPath, branch: taskBranch('t1') })).resolves.toEqual({
      status: 'conflict',
      files: ['file.txt'],
    })
    expect(await git(repoPath, 'status', '--porcelain')).toBe('')
  })

  it('基线工作区有未提交改动时 probeMerge 返回 blocked 并列出被挡的文件', async () => {
    const { repoPath, worktree } = await fixture()
    await writeFile(join(worktree, 'file.txt'), 'task\n')
    await commitAll(worktree, 'task edits file')
    // 未提交改动与任务分支改到同一文件：git 拒绝 merge，但这是「工作区脏」不是冲突。
    await writeFile(join(repoPath, 'file.txt'), 'local dirty\n')

    const probe = await probeMerge(runner, { repoPath, branch: taskBranch('t1') })
    expect(probe.status).toBe('blocked')
    expect(probe.status === 'blocked' ? probe.files : []).toEqual(['file.txt'])
    // 探针本身不能吞掉或改动本地未提交内容
    expect(await git(repoPath, 'status', '--porcelain')).toContain('file.txt')
    expect((await runner(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: repoPath })).code).not.toBe(0)
  })

  it('基线工作区有未提交改动时 commitMerge 返回 blocked，且不吞掉本地改动', async () => {
    const { repoPath, worktree } = await fixture()
    await writeFile(join(worktree, 'file.txt'), 'task\n')
    await commitAll(worktree, 'task edits file')
    await writeFile(join(repoPath, 'file.txt'), 'local dirty\n')

    const merged = await commitMerge(runner, {
      repoPath,
      branch: taskBranch('t1'),
      message: 'merge t1',
    })
    expect(merged.status).toBe('blocked')
    expect(await git(repoPath, 'status', '--porcelain')).toContain('file.txt')
    expect(await git(repoPath, 'log', '-1', '--format=%s')).toBe('base')
  })

  it('commitBaselineChanges：脏工作区提交后干净，已干净时返回 false', async () => {
    const { repoPath, worktree } = await fixture()
    await writeFile(join(worktree, 'file.txt'), 'task\n')
    await commitAll(worktree, 'task edits file')
    await writeFile(join(repoPath, 'file.txt'), 'local dirty\n')

    await expect(
      commitBaselineChanges(runner, { repoPath, message: 'save baseline' }),
    ).resolves.toBe(true)
    expect(await git(repoPath, 'status', '--porcelain')).toBe('')
    expect(await git(repoPath, 'log', '-1', '--format=%s')).toBe('save baseline')
    // 用户自己处理过后再点同一个按钮：不必再提交，直接继续
    await expect(
      commitBaselineChanges(runner, { repoPath, message: 'again' }),
    ).resolves.toBe(false)

    // 基线不再脏 → 不会再被 git 拒绝（内容是否真冲突由合并本身判定）
    const probe = await probeMerge(runner, { repoPath, branch: taskBranch('t1') })
    expect(probe.status).not.toBe('blocked')
  })

  it('discardBaselineChanges：丢弃已跟踪改动并保留未跟踪文件，已干净时返回 false', async () => {
    const { repoPath, worktree } = await fixture()
    await writeFile(join(worktree, 'file.txt'), 'task\n')
    await commitAll(worktree, 'task edits file')
    await writeFile(join(repoPath, 'file.txt'), 'local dirty\n')
    await writeFile(join(repoPath, 'untracked.txt'), 'keep me\n')

    await expect(discardBaselineChanges(runner, { repoPath })).resolves.toBe(true)
    expect(await git(repoPath, 'status', '--porcelain')).toBe('?? untracked.txt')
    await expect(discardBaselineChanges(runner, { repoPath })).resolves.toBe(false)
  })

  it('本地基线领先远端时改用本地基线对齐（最终合并合的就是它）', async () => {
    const { root, repoPath, worktree } = await fixture()
    const origin = join(root, 'origin.git')
    await git(root, 'clone', '--bare', repoPath, origin)
    await git(repoPath, 'remote', 'add', 'origin', origin)
    await writeFile(join(repoPath, 'local-only.txt'), 'local is newer\n')
    await commitAll(repoPath, 'local base moved without publishing')

    await expect(
      mergeBaseIntoWorktree(runner, { repoPath, worktree, baseBranch: 'main' }),
    ).resolves.toEqual({ status: 'clean' })
  })

  it('origin 存在时 fetch 失败不静默回退到本地基线', async () => {
    const { root, repoPath, worktree } = await fixture()
    const origin = join(root, 'origin.git')
    await git(root, 'clone', '--bare', repoPath, origin)
    await git(repoPath, 'remote', 'add', 'origin', origin)
    await git(repoPath, 'remote', 'set-url', 'origin', join(root, 'missing-origin.git'))

    await expect(
      mergeBaseIntoWorktree(runner, { repoPath, worktree, baseBranch: 'main' }),
    ).rejects.toThrow('git fetch origin main failed')
    expect((await runner(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: worktree })).code).not.toBe(0)
  })

  it('本地基线领先远端且改到同一文件时，冲突在对齐阶段就暴露（不再漏到最终检查）', async () => {
    const { root, repoPath, worktree } = await fixture()
    const origin = join(root, 'origin.git')
    await git(root, 'clone', '--bare', repoPath, origin)
    await git(repoPath, 'remote', 'add', 'origin', origin)
    await writeFile(join(repoPath, 'file.txt'), 'base local\n')
    await commitAll(repoPath, 'local base edits file')
    await writeFile(join(worktree, 'file.txt'), 'task\n')
    await commitAll(worktree, 'task edits file')

    await expect(
      mergeBaseIntoWorktree(runner, { repoPath, worktree, baseBranch: 'main' }),
    ).resolves.toEqual({ status: 'conflict', files: ['file.txt'] })
  })

  it('远端有未拉取提交时不自动合入 worktree，只返回 remoteUnpulled 计数', async () => {
    const { root, repoPath, worktree } = await fixture()
    const origin = join(root, 'origin.git')
    await git(root, 'clone', '--bare', repoPath, origin)
    await git(repoPath, 'remote', 'add', 'origin', origin)
    const other = join(root, 'other')
    await git(root, 'clone', origin, other)
    await git(other, 'config', 'user.email', 'tests@example.invalid')
    await git(other, 'config', 'user.name', 'SuperAgent Tests')
    await writeFile(join(other, 'remote.txt'), 'remote\n')
    await commitAll(other, 'remote adds file')
    await git(other, 'push', 'origin', 'main')
    await writeFile(join(worktree, 'task.txt'), 'task\n')
    await commitAll(worktree, 'task work')

    await expect(
      mergeBaseIntoWorktree(runner, { repoPath, worktree, baseBranch: 'main' }),
    ).resolves.toEqual({ status: 'up-to-date', remoteUnpulled: 1 })
    // 远端提交没有自动合进任务分支
    expect(await git(worktree, 'ls-files')).not.toContain('remote.txt')

    await expect(probeMerge(runner, { repoPath, branch: taskBranch('t1') })).resolves.toEqual({
      status: 'clean',
    })
    await expect(
      commitMerge(runner, { repoPath, branch: taskBranch('t1'), message: 'merge t1' }),
    ).resolves.toEqual({ status: 'merged' })
    // 原仓库本地基线也仍没有远端提交里的文件（由用户自行拉取）
    expect(await git(repoPath, 'ls-files')).not.toContain('remote.txt')
  })

  it('本地落后远端且远端改到同一文件：只对齐本地基线，远端冲突留给用户拉取时处理', async () => {
    const { root, repoPath, worktree } = await fixture()
    const origin = join(root, 'origin.git')
    await git(root, 'clone', '--bare', repoPath, origin)
    await git(repoPath, 'remote', 'add', 'origin', origin)
    const other = join(root, 'other')
    await git(root, 'clone', origin, other)
    await git(other, 'config', 'user.email', 'tests@example.invalid')
    await git(other, 'config', 'user.name', 'SuperAgent Tests')
    await writeFile(join(worktree, 'file.txt'), 'task\n')
    await commitAll(worktree, 'task edits file')
    await writeFile(join(other, 'file.txt'), 'remote\n')
    await commitAll(other, 'remote edits file')
    await git(other, 'push', 'origin', 'main')

    await expect(
      mergeBaseIntoWorktree(runner, { repoPath, worktree, baseBranch: 'main' }),
    ).resolves.toEqual({ status: 'up-to-date', remoteUnpulled: 1 })
    await expect(probeMerge(runner, { repoPath, branch: taskBranch('t1') })).resolves.toEqual({
      status: 'clean',
    })
    await expect(
      commitMerge(runner, { repoPath, branch: taskBranch('t1'), message: 'merge t1' }),
    ).resolves.toEqual({ status: 'merged' })
    expect(await git(repoPath, 'show', 'HEAD:file.txt')).toBe('task')
  })

  it('本地与远端分叉且本地基线在任务创建后前进：冲突回到对齐阶段，不再永久卡死', async () => {
    const { root, repoPath, worktree } = await fixture()
    const origin = join(root, 'origin.git')
    await git(root, 'clone', '--bare', repoPath, origin)
    await git(repoPath, 'remote', 'add', 'origin', origin)
    const other = join(root, 'other')
    await git(root, 'clone', origin, other)
    await git(other, 'config', 'user.email', 'tests@example.invalid')
    await git(other, 'config', 'user.name', 'SuperAgent Tests')
    await writeFile(join(other, 'remote.txt'), 'remote\n')
    await commitAll(other, 'remote adds file')
    await git(other, 'push', 'origin', 'main')

    // 任务从旧本地 main 切出并修改 file.txt
    await writeFile(join(worktree, 'file.txt'), 'task\n')
    await commitAll(worktree, 'task edits file')
    // 任务建好后本地 main 前进（另一任务合并 / 本地提交），与远端分叉
    await writeFile(join(repoPath, 'file.txt'), 'local-main-newer\n')
    await commitAll(repoPath, 'local main advanced')

    await expect(
      mergeBaseIntoWorktree(runner, { repoPath, worktree, baseBranch: 'main' }),
    ).resolves.toEqual({ status: 'conflict', files: ['file.txt'], remoteUnpulled: 1 })
    await writeFile(join(worktree, 'file.txt'), 'task+local\n')
    await git(worktree, 'add', '-A')
    await expect(
      mergeBaseIntoWorktree(runner, { repoPath, worktree, baseBranch: 'main' }),
    ).resolves.toEqual({ status: 'clean', remoteUnpulled: 1 })
    await expect(commitWorktree(runner, { worktree, message: 'align local base' })).resolves.toBe(
      true,
    )
    await expect(probeMerge(runner, { repoPath, branch: taskBranch('t1') })).resolves.toEqual({
      status: 'clean',
    })
    await expect(
      commitMerge(runner, { repoPath, branch: taskBranch('t1'), message: 'merge t1' }),
    ).resolves.toEqual({ status: 'merged' })
  })
})

describe('commitWorktree / runner 的失败可见性（真实临时仓库）', () => {
  it('暂存内容只有行尾空格与 EOF 空行时不阻塞提交（--check 退出 2 不是冲突）', async () => {
    const { worktree } = await fixture()
    // 实测 Git 2.55：`--check` 报空白问题时退出 2、内容在 stdout，stderr 为空。
    await writeFile(join(worktree, 'spaces.txt'), 'trailing   \n\n\n')

    await expect(
      commitWorktree(runner, { worktree, message: 'commit blank issues' }),
    ).resolves.toBe(true)
    expect(await git(worktree, 'show', '--name-only', '--format=', 'HEAD')).toContain('spaces.txt')
  })

  it('工作目录不存在时 runner 报 -1 并带出真实原因，而不是「退出 1、无输出」', async () => {
    const missing = join(tmpdir(), `sa2-missing-${process.pid}-${Date.now()}`)
    const result = await runner(['status', '--porcelain'], { cwd: missing })
    expect(result.code).toBe(-1)
    expect(result.stderr.trim()).not.toBe('')
  })
})
