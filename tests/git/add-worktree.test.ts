/**
 * GIT. addWorktree —— 建任务 worktree（从 `baseBranch` 切出 `task/<taskId>`）。
 *
 * 两个关键点：
 *
 * 1. **先 `worktree prune` 再建**。worktree 目录被外部删掉后 `.git/worktrees/`
 *    里的元数据还在，直接 `worktree add` 会报「already registered」——prune 清掉
 *    残留登记，让重开/重试落回正常路径。
 * 2. **幂等**。`add` 失败但当前 worktree 已经停在 `task/<taskId>` 上时视为成功
 *    （崩溃重启不重复建），其余失败才抛 `HarnessError`。
 *
 * 只测纯逻辑（命令序列 + 分支判定），不建真仓库。
 */

import { describe, expect, it } from 'vitest'

import { addWorktree, taskBranch } from '../../src/git/index.js'
import type { GitResult, GitRunner } from '../../src/git/index.js'
import { HarnessError } from '../../src/domain/errors.js'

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

const INPUT = {
  repoPath: 'C:/repo',
  worktree: 'C:/repo/.worktrees/p1/t1',
  baseBranch: 'main',
  taskId: 't1',
}

describe('GIT addWorktree', () => {
  it('GIT-AW-01 先 prune 再 add -B（顺序不能反）', async () => {
    const { runner, calls } = scriptedRunner([ok(), ok()])

    await expect(addWorktree(runner, INPUT)).resolves.toBe('task/t1')

    expect(calls).toHaveLength(2)
    expect(calls[0]?.args).toEqual(['worktree', 'prune'])
    expect(calls[1]?.args).toEqual([
      'worktree',
      'add',
      '-B',
      'task/t1',
      INPUT.worktree,
      INPUT.baseBranch,
    ])
  })

  it('GIT-AW-02 prune 与 add 都在 repoPath 下执行', async () => {
    const { runner, calls } = scriptedRunner([ok(), ok()])

    await addWorktree(runner, INPUT)

    expect(calls[0]?.cwd).toBe(INPUT.repoPath)
    expect(calls[1]?.cwd).toBe(INPUT.repoPath)
  })

  it('GIT-AW-03 prune 失败不致命（结果被忽略，继续建）', async () => {
    const { runner, calls } = scriptedRunner([failed('prune 报错'), ok()])

    await expect(addWorktree(runner, INPUT)).resolves.toBe('task/t1')
    expect(calls).toHaveLength(2)
  })

  it('GIT-AW-04 add 失败但 HEAD 已是该分支 → 幂等成功', async () => {
    const { runner, calls } = scriptedRunner([
      ok(),
      failed('already registered'),
      ok('task/t1\n'),
    ])

    await expect(addWorktree(runner, INPUT)).resolves.toBe('task/t1')

    expect(calls).toHaveLength(3)
    expect(calls[2]?.args).toEqual(['rev-parse', '--abbrev-ref', 'HEAD'])
    // rev-parse 在 worktree 里跑，不在 repoPath
    expect(calls[2]?.cwd).toBe(INPUT.worktree)
  })

  it('GIT-AW-05 add 失败且 HEAD 是别的分支 → 抛 HarnessError', async () => {
    const { runner } = scriptedRunner([ok(), failed('fatal: 建不了'), ok('main\n')])

    const err = await addWorktree(runner, INPUT).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(HarnessError)
    expect((err as HarnessError).code).toBe('runtime')
    expect((err as HarnessError).message).toContain('git worktree add failed')
    expect((err as HarnessError).message).toContain('fatal: 建不了')
  })

  it('GIT-AW-06 add 失败且 rev-parse 也失败 → 抛 HarnessError', async () => {
    const { runner } = scriptedRunner([ok(), failed('fatal: 建不了'), failed('not a git repo')])

    await expect(addWorktree(runner, INPUT)).rejects.toBeInstanceOf(HarnessError)
  })

  it('GIT-AW-07 错误信息优先取 stderr，为空时退回 stdout', async () => {
    const { runner } = scriptedRunner([
      ok(),
      { code: 1, stdout: 'stdout 里的原因', stderr: '' },
      ok('main\n'),
    ])

    const err = await addWorktree(runner, INPUT).catch((e: unknown) => e)

    expect((err as HarnessError).message).toContain('stdout 里的原因')
  })

  it('GIT-AW-08 分支名规则是 task/<taskId>', () => {
    expect(taskBranch('t1')).toBe('task/t1')
    expect(taskBranch('a-b_c')).toBe('task/a-b_c')
  })
})
