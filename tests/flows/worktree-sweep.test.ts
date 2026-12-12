/**
 * FLOWS. worktree-sweep —— 清扫结单后没删掉的死 worktree。
 *
 * 三条判据必须同时成立（`src/flows/worktree-sweep.ts`）：项目已知、taskId 不在
 * `active-tasks` 里、目录 mtime 超过 12h。年龄门槛是关键 —— 建单是先建 worktree
 * 后写 `active-tasks`，没有它就会误删正在创建的任务。
 *
 * 除目录外还清**孤儿分支**：目录早被删掉、只剩 `task/<taskId>` 挂在仓库里的那批
 * （`git branch` 里一长串死分支）。判据同口径，年龄看分支最后一次提交时间。
 * 不传 `listTaskBranches` / `deleteTaskBranch` 就只清目录。
 *
 * 用真实临时目录，不 mock fs；`removeWorktree` 注入假实现。
 */

import { mkdtemp, mkdir, readdir, rm, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  createDeadWorktreeSweeper,
  DEAD_WORKTREE_MIN_AGE_MS,
} from '../../src/flows/worktree-sweep.js'

const roots: string[] = []

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function makeRoot(tasks: string[] = ['t1']): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'worktree-sweep-'))
  roots.push(root)
  for (const taskId of tasks) {
    await mkdir(join(root, '.worktrees', 'p1', taskId), { recursive: true })
  }
  return root
}

async function age(dir: string, ms: number): Promise<void> {
  const when = new Date(Date.now() - ms)
  await utimes(dir, when, when)
}

function exists(dir: string): Promise<boolean> {
  return readdir(dir).then(
    () => true,
    () => false,
  )
}

describe('FLOWS worktree-sweep', () => {
  it('WS-01 无 active 记录 + 超过 12h → 删除目录并清掉空项目目录', async () => {
    const root = await makeRoot()
    const dir = join(root, '.worktrees', 'p1', 't1')
    await age(dir, DEAD_WORKTREE_MIN_AGE_MS + 60_000)
    const removed: string[] = []

    const sweeper = createDeadWorktreeSweeper({
      worktreeRoot: join(root, '.worktrees'),
      projectIds: () => ['p1'],
      listActiveTaskIds: async () => [],
      removeWorktree: async (projectId, taskId) => {
        removed.push(`${projectId}/${taskId}`)
        await rm(dir, { recursive: true, force: true })
      },
    })

    const result = await sweeper.sweep()

    expect(removed).toEqual(['p1/t1'])
    expect(result.removed).toEqual(['p1/t1'])
    expect(result.failed).toBe(0)
    expect(await exists(dir)).toBe(false)
    // 项目目录空了也要删掉
    expect(await exists(join(root, '.worktrees', 'p1'))).toBe(false)
  })

  it('WS-02 仍在 active 记录里 → 不动（哪怕目录很旧）', async () => {
    const root = await makeRoot()
    const dir = join(root, '.worktrees', 'p1', 't1')
    await age(dir, 30 * 24 * 60 * 60 * 1000)
    let called = 0

    const sweeper = createDeadWorktreeSweeper({
      worktreeRoot: join(root, '.worktrees'),
      projectIds: () => ['p1'],
      listActiveTaskIds: async () => ['t1'],
      removeWorktree: async () => {
        called++
      },
    })

    const result = await sweeper.sweep()

    expect(called).toBe(0)
    expect(result.skipped).toBe(0)
    expect(await exists(dir)).toBe(true)
  })

  it('WS-03 目录太新（建单竞态窗口内）→ 跳过，留待下次', async () => {
    const root = await makeRoot()
    const dir = join(root, '.worktrees', 'p1', 't1')
    await age(dir, 60_000) // 1 分钟前
    let called = 0

    const sweeper = createDeadWorktreeSweeper({
      worktreeRoot: join(root, '.worktrees'),
      projectIds: () => ['p1'],
      listActiveTaskIds: async () => [],
      removeWorktree: async () => {
        called++
      },
    })

    const result = await sweeper.sweep()

    expect(called).toBe(0)
    expect(result.skipped).toBe(1)
    expect(await exists(dir)).toBe(true)
  })

  it('WS-04 单条删除抛错 → 记 failed 并继续处理下一条', async () => {
    const root = await makeRoot(['t1', 't2'])
    for (const taskId of ['t1', 't2']) {
      await age(join(root, '.worktrees', 'p1', taskId), DEAD_WORKTREE_MIN_AGE_MS + 1000)
    }
    const errors: string[] = []
    const removed: string[] = []

    const sweeper = createDeadWorktreeSweeper({
      worktreeRoot: join(root, '.worktrees'),
      projectIds: () => ['p1'],
      listActiveTaskIds: async () => [],
      removeWorktree: async (projectId, taskId) => {
        if (taskId === 't1') throw new Error('still locked')
        removed.push(`${projectId}/${taskId}`)
      },
      onError: (info) => {
        errors.push(`${info.projectId}/${info.taskId}`)
      },
    })

    const result = await sweeper.sweep()

    expect(errors).toEqual(['p1/t1'])
    expect(removed).toEqual(['p1/t2'])
    expect(result.failed).toBe(1)
    expect(result.removed).toEqual(['p1/t2'])
  })

  it('WS-05 未知项目目录一律跳过（宁漏不误删）', async () => {
    const root = await makeRoot()
    await age(join(root, '.worktrees', 'p1', 't1'), DEAD_WORKTREE_MIN_AGE_MS + 1000)
    let called = 0

    const sweeper = createDeadWorktreeSweeper({
      worktreeRoot: join(root, '.worktrees'),
      projectIds: () => [], // p1 不在已知清单里
      listActiveTaskIds: async () => [],
      removeWorktree: async () => {
        called++
      },
    })

    const result = await sweeper.sweep()

    expect(called).toBe(0)
    expect(result.removed).toEqual([])
    expect(await exists(join(root, '.worktrees', 'p1', 't1'))).toBe(true)
  })

  it('WS-06 单飞：已有一轮在跑时第二次 sweep 返回空、不重复删除', async () => {
    const root = await makeRoot()
    const dir = join(root, '.worktrees', 'p1', 't1')
    await age(dir, DEAD_WORKTREE_MIN_AGE_MS + 1000)
    let called = 0

    const sweeper = createDeadWorktreeSweeper({
      worktreeRoot: join(root, '.worktrees'),
      projectIds: () => ['p1'],
      listActiveTaskIds: async () => [],
      removeWorktree: async (_projectId, _taskId) => {
        called++
        // 留出窗口让第二个 sweep 在 running=true 时进入
        await new Promise((done) => setTimeout(done, 20))
        await rm(dir, { recursive: true, force: true })
      },
    })

    const [first, second] = await Promise.all([sweeper.sweep(), sweeper.sweep()])

    expect(called).toBe(1)
    expect(first.removed).toEqual(['p1/t1'])
    expect(second).toEqual({ removed: [], branchesRemoved: [], skipped: 0, failed: 0 })
  })

  it('WS-07 目录早删了、只剩孤儿分支 → 直接删分支', async () => {
    // 用户截图里那一长串 `task/t-xxx`：worktree 目录删了、分支还挂着。
    // 没有任何目录项可遍历，只能靠枚举分支发现。
    const root = await mkdtemp(join(tmpdir(), 'worktree-sweep-'))
    roots.push(root)
    const deleted: string[] = []

    const sweeper = createDeadWorktreeSweeper({
      worktreeRoot: join(root, '.worktrees'),
      projectIds: () => ['p1'],
      listActiveTaskIds: async () => [],
      removeWorktree: async () => {
        throw new Error('不该被调用：这个项目一个目录都没有')
      },
      listTaskBranches: async () => [
        { taskId: 't-old', committedAt: Date.now() - DEAD_WORKTREE_MIN_AGE_MS - 60_000 },
      ],
      deleteTaskBranch: async (projectId, taskId) => {
        deleted.push(`${projectId}/${taskId}`)
        return true
      },
    })

    const result = await sweeper.sweep()

    expect(deleted).toEqual(['p1/t-old'])
    expect(result.branchesRemoved).toEqual(['p1/t-old'])
    expect(result.failed).toBe(0)
  })

  it('WS-08 目录还在的任务不重复删分支（交给 removeWorktree 顺带删）', async () => {
    const root = await makeRoot()
    await age(join(root, '.worktrees', 'p1', 't1'), DEAD_WORKTREE_MIN_AGE_MS + 60_000)
    let branchDeletes = 0

    const sweeper = createDeadWorktreeSweeper({
      worktreeRoot: join(root, '.worktrees'),
      projectIds: () => ['p1'],
      listActiveTaskIds: async () => [],
      removeWorktree: async () => {
        await rm(join(root, '.worktrees', 'p1', 't1'), { recursive: true, force: true })
      },
      listTaskBranches: async () => [
        { taskId: 't1', committedAt: Date.now() - DEAD_WORKTREE_MIN_AGE_MS - 60_000 },
      ],
      deleteTaskBranch: async () => {
        branchDeletes++
        return true
      },
    })

    const result = await sweeper.sweep()

    expect(result.removed).toEqual(['p1/t1'])
    expect(branchDeletes).toBe(0)
    expect(result.branchesRemoved).toEqual([])
  })

  it('WS-09 分支最后一次提交太新 → 跳过（建单竞态窗口内）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'worktree-sweep-'))
    roots.push(root)
    let branchDeletes = 0

    const sweeper = createDeadWorktreeSweeper({
      worktreeRoot: join(root, '.worktrees'),
      projectIds: () => ['p1'],
      listActiveTaskIds: async () => [],
      removeWorktree: async () => undefined,
      listTaskBranches: async () => [{ taskId: 't-new', committedAt: Date.now() - 60_000 }],
      deleteTaskBranch: async () => {
        branchDeletes++
        return true
      },
    })

    const result = await sweeper.sweep()

    expect(branchDeletes).toBe(0)
    expect(result.skipped).toBe(1)
    expect(result.branchesRemoved).toEqual([])
  })

  it('WS-10 仍在 active-tasks 里的分支不动', async () => {
    const root = await mkdtemp(join(tmpdir(), 'worktree-sweep-'))
    roots.push(root)
    let branchDeletes = 0

    const sweeper = createDeadWorktreeSweeper({
      worktreeRoot: join(root, '.worktrees'),
      projectIds: () => ['p1'],
      listActiveTaskIds: async () => ['t-live'],
      removeWorktree: async () => undefined,
      listTaskBranches: async () => [
        { taskId: 't-live', committedAt: Date.now() - DEAD_WORKTREE_MIN_AGE_MS - 60_000 },
      ],
      deleteTaskBranch: async () => {
        branchDeletes++
        return true
      },
    })

    await sweeper.sweep()

    expect(branchDeletes).toBe(0)
  })

  it('WS-11 分支删不掉（仍被占用）→ 记 failed，不抛错', async () => {
    const root = await mkdtemp(join(tmpdir(), 'worktree-sweep-'))
    roots.push(root)

    const sweeper = createDeadWorktreeSweeper({
      worktreeRoot: join(root, '.worktrees'),
      projectIds: () => ['p1'],
      listActiveTaskIds: async () => [],
      removeWorktree: async () => undefined,
      listTaskBranches: async () => [
        { taskId: 't-busy', committedAt: Date.now() - DEAD_WORKTREE_MIN_AGE_MS - 60_000 },
      ],
      deleteTaskBranch: async () => false,
    })

    const result = await sweeper.sweep()

    expect(result.failed).toBe(1)
    expect(result.branchesRemoved).toEqual([])
  })
})
