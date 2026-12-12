/**
 * GIT. listTaskBranches / deleteTaskBranch —— 任务分支的枚举与删除。
 *
 * 这两个是死 worktree 清扫的基础：目录里的 worktree 有登记可查，**目录早被删掉的
 * 孤儿分支只有枚举 `refs/heads/task/` 才看得见**，`git branch` 里那一长串死分支
 * 就是这么来的。
 *
 * 用脚本化 runner 验解析与失败处理，不碰真仓库。
 */

import { describe, expect, it } from 'vitest'

import { deleteTaskBranch, listTaskBranches } from '../../src/git/index.js'
import type { GitResult, GitRunner } from '../../src/git/index.js'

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

describe('GIT task-branch', () => {
  it('GIT-TB-01 解析 for-each-ref 输出：taskId + 提交时间（毫秒）', async () => {
    const { runner, calls } = scriptedRunner([
      {
        code: 0,
        stdout: 'task/t-aaa\t1700000000\ntask/t-bbb\t1700003600\n',
        stderr: '',
      },
    ])

    const branches = await listTaskBranches(runner, { repoPath: REPO })

    expect(branches).toEqual([
      { taskId: 't-aaa', committedAt: 1700000000_000 },
      { taskId: 't-bbb', committedAt: 1700003600_000 },
    ])
    // refname 剥掉前缀由 git 做（strip=2 去掉 refs/heads），这里只认 task/
    expect(calls[0]?.args).toEqual([
      'for-each-ref',
      '--format=%(refname:strip=2)%09%(committerdate:unix)',
      'refs/heads/task/',
    ])
  })

  it('GIT-TB-02 空输出 / 脏行（非 task/ 前缀、时间不是数字）一律跳过', async () => {
    const { runner } = scriptedRunner([
      {
        code: 0,
        stdout: '\nmain\t1700000000\ntask/\t1700000000\ntask/t-ok\tnot-a-number\n',
        stderr: '',
      },
    ])

    // 没有合格条目不是错误：仓库里没有 task/* 分支是正常状态
    expect(await listTaskBranches(runner, { repoPath: REPO })).toEqual([])
  })

  it('GIT-TB-03 for-each-ref 失败 → 抛错（调用方才知道本轮没扫成）', async () => {
    const { runner } = scriptedRunner([
      { code: 128, stdout: '', stderr: 'fatal: not a git repository' },
    ])

    await expect(listTaskBranches(runner, { repoPath: REPO })).rejects.toThrow(
      /for-each-ref failed/,
    )
  })

  it('GIT-TB-04 删分支成功 → true；用 -D（cherry-pick 落过基线时 -d 会拒绝）', async () => {
    const { runner, calls } = scriptedRunner([{ code: 0, stdout: '', stderr: '' }])

    expect(await deleteTaskBranch(runner, { repoPath: REPO, taskId: 't-abc' })).toBe(true)
    expect(calls[0]?.args).toEqual(['branch', '-D', 'task/t-abc'])
  })

  it('GIT-TB-05 删分支失败（仍被占用）→ false，不抛错', async () => {
    const { runner } = scriptedRunner([
      {
        code: 1,
        stdout: '',
        stderr: "error: cannot delete branch 'task/t-abc' checked out at 'D:/x'",
      },
    ])

    expect(await deleteTaskBranch(runner, { repoPath: REPO, taskId: 't-abc' })).toBe(false)
  })

  it('GIT-TB-06 runner 抛异常（git 不存在 / 权限）→ false，不抛错', async () => {
    const runner: GitRunner = async () => {
      throw new Error('spawn git ENOENT')
    }

    expect(await deleteTaskBranch(runner, { repoPath: REPO, taskId: 't-abc' })).toBe(false)
  })
})
