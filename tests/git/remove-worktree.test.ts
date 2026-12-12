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

import { afterEach, describe, expect, it, vi } from 'vitest'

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

  it('GIT-RW-06 被占用：退避重试后删成功（MCP 子进程退出是异步的）', async () => {
    const worktree = await fakeWorktree()
    const blocked = {
      code: 255,
      stdout: '',
      stderr: `error: failed to delete '${worktree}': Permission denied`,
    }
    const { runner, calls } = scriptedRunner([blocked, { code: 0, stdout: '', stderr: '' }])

    await removeWorktree(runner, { repoPath: REPO, worktree, retryDelayMs: 0 })

    expect(calls.map((c) => c.args[1])).toEqual(['remove', 'remove', 'prune'])
    expect(await exists(worktree)).toBe(false)
  })

  it('GIT-RW-07 一直占用但兜底 rm 删得掉：不抛错（以前这里一律抛错）', async () => {
    const worktree = await fakeWorktree()
    const blocked = {
      code: 255,
      stdout: '',
      stderr: `error: failed to delete '${worktree}': Permission denied`,
    }
    const { runner, calls } = scriptedRunner(Array.from({ length: 6 }, () => blocked))

    await expect(
      removeWorktree(runner, { repoPath: REPO, worktree, retryDelayMs: 0 }),
    ).resolves.toBeUndefined()
    // 1 次首试 + 5 次重试 + prune（登记要清，否则下次建 worktree 报 already registered）
    expect(calls.filter((c) => c.args[1] === 'remove')).toHaveLength(6)
    expect(calls.at(-1)?.args[1]).toBe('prune')
    expect(await exists(worktree)).toBe(false)
  })

  it('GIT-RW-08 一直占用且真删不掉：抛错，不播报「已清理」', async () => {
    /*
     * 兜底 `rm` 也删不掉时必须抛错，否则上层播报「已清理」而垃圾还在。
     *
     * 占用不用真实子进程造：Windows 上子进程 cwd 的占用在并行跑满 worker 时
     * 偶发失效（全量 114 worker 下复现过），测试会飘。这里直接把兜底删除接口
     * 打成必然失败 —— 要验的就是「删不掉 → 抛错」这条分支；真实占用由真机
     * 探针 `tests/live/worktree-release-probe.ts` 覆盖。
     */
    vi.resetModules()
    vi.doMock('node:fs/promises', async (original) => ({
      ...(await original<typeof import('node:fs/promises')>()),
      rm: async () => {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
      },
    }))
    try {
      const { removeWorktree: removeWithBrokenRm } = await import('../../src/git/index.js')
      const worktree = await fakeWorktree()
      const { runner } = scriptedRunner([
        {
          code: 255,
          stdout: '',
          stderr: `error: failed to delete '${worktree}': Permission denied`,
        },
      ])

      const error = await removeWithBrokenRm(runner, {
        repoPath: REPO,
        worktree,
        retryDelayMs: 0,
      }).catch((thrown: unknown) => thrown)

      expect(error).toMatchObject({ code: 'runtime' })
      expect((error as Error).message).toContain('git worktree remove failed')
      expect(await exists(worktree)).toBe(true)
    } finally {
      vi.doUnmock('node:fs/promises')
      vi.resetModules()
    }
  })

  it('GIT-RW-09 收进程在首次删除之前、拿到 worktree 路径，且杀不掉也照删', async () => {
    /*
     * 工人起在别的端口的 dev server 不在 `web_port` 回收范围里，它的 cwd 停在
     * worktree 里 —— 活着的进程靠退避重试等不掉，必须先杀。杀失败要吞掉继续删，
     * 删不掉的目录不许卡住结单。
     */
    const worktree = await fakeWorktree()
    const { runner } = scriptedRunner([{ code: 0, stdout: '', stderr: '' }])
    const seen: string[] = []
    const reap = async (dir: string): Promise<number[]> => {
      seen.push(dir)
      throw new Error('taskkill 炸了')
    }

    await removeWorktree(runner, { repoPath: REPO, worktree, reap })

    expect(seen).toEqual([worktree])
    expect(await exists(worktree)).toBe(false)
  })

  it('GIT-RW-10 给了 taskId：prune 之后顺带删 task 分支', async () => {
    // 目录删了、代码合了，`task/<taskId>` 却一直挂在仓库里（存量几十条）—— 一并删。
    const worktree = await fakeWorktree()
    const { runner, calls } = scriptedRunner([{ code: 0, stdout: '', stderr: '' }])

    await removeWorktree(runner, { repoPath: REPO, worktree, taskId: 't-abc' })

    expect(calls.map((c) => c.args)).toEqual([
      ['worktree', 'remove', '--force', worktree],
      ['worktree', 'prune'],
      ['branch', '-D', 'task/t-abc'],
    ])
  })

  it('GIT-RW-11 分支删不掉（还被别的 worktree 占着）：不抛错', async () => {
    // 删分支失败不能拖垮结单：任务已合并完毕，分支归别人用时强删本来也无意义。
    const worktree = await fakeWorktree()
    const runner: GitRunner = async (args) => {
      if (args[0] === 'branch') {
        throw new Error("error: cannot delete branch 'task/t-abc' checked out at 'D:/x'")
      }
      return { code: 0, stdout: '', stderr: '' }
    }

    await expect(
      removeWorktree(runner, { repoPath: REPO, worktree, taskId: 't-abc' }),
    ).resolves.toBeUndefined()
    expect(await exists(worktree)).toBe(false)
  })
})
