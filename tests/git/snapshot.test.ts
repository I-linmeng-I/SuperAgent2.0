/**
 * GIT 工作区快照与回退（`src/git/snapshot.ts`）。
 *
 * 全部用**真临时仓库**跑（不 mock git）：快照 / 还原的正确性取决于 git 的真实语义
 * （`GIT_INDEX_FILE`、`restore --source` 的 no-overlay、忽略文件边界），
 * 用脚本化 runner 测不出来。
 */

import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { afterAll, describe, expect, it } from 'vitest'

import {
  createGitRunner,
  createWorktreeSnapshot,
  readRoundSnapshot,
  restoreLatestSnapshot,
  restoreWorktreeSnapshot,
  saveRoundSnapshot,
  type GitRunner,
} from '../../src/git/index.js'
import { HarnessError } from '../../src/domain/errors.js'

const run = promisify(execFile)
const tempDirs: string[] = []
const runner = createGitRunner()

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // Windows 上偶尔被句柄占用；清理失败不影响结论
    }
  }
})

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', args, { cwd, windowsHide: true })
  return stdout
}

/** 建一个带一次提交的仓库：`tracked.txt` + `.gitignore`（忽略 `ignored.log`） */
async function makeRepo(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'sa2-snap-'))
  tempDirs.push(dir)
  await git(dir, ['init', '-q'])
  await git(dir, ['config', 'user.name', 'Snapshot Test'])
  await git(dir, ['config', 'user.email', 'snap@example.com'])
  // 还原走 `git restore`，Windows 上 autocrlf 会把 LF 写成 CRLF；测试里关掉以断言内容
  await git(dir, ['config', 'core.autocrlf', 'false'])
  writeFileSync(join(dir, 'tracked.txt'), 'v1\n')
  writeFileSync(join(dir, '.gitignore'), 'ignored.log\n')
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-q', '-m', 'init'])
  return dir
}

function file(path: string): string {
  return readFileSync(path, 'utf8')
}

describe('GIT snapshot 生成', () => {
  it('SNAP-01 捕获已跟踪改动与未跟踪文件，且不动工作区 / 真实 index', async () => {
    const dir = await makeRepo()
    writeFileSync(join(dir, 'tracked.txt'), 'v2\n')
    writeFileSync(join(dir, 'untracked.txt'), 'u1\n')
    writeFileSync(join(dir, 'ignored.log'), 'noise\n')

    const snapshot = await createWorktreeSnapshot(runner as GitRunner, {
      worktree: dir,
      now: () => '2026-12-07T00:00:00.000Z',
    })

    expect(snapshot.commitOid).toMatch(/^[0-9a-f]{40}$/)
    expect(snapshot.treeOid).toMatch(/^[0-9a-f]{40}$/)
    expect(snapshot.untracked).toEqual(['untracked.txt'])
    expect(snapshot.takenAt).toBe('2026-12-07T00:00:00.000Z')

    // 工作区没被动：改的内容还在，新文件还在
    expect(file(join(dir, 'tracked.txt'))).toBe('v2\n')
    expect(file(join(dir, 'untracked.txt'))).toBe('u1\n')
    // 真实 index 没被暂存任何东西
    expect((await git(dir, ['diff', '--cached', '--name-only'])).trim()).toBe('')
    // 快照树里包含未跟踪文件；被忽略文件不进去
    const tree = await git(dir, ['ls-tree', '-r', '--name-only', snapshot.treeOid])
    expect(tree).toContain('untracked.txt')
    expect(tree).toContain('tracked.txt')
    expect(tree).not.toContain('ignored.log')
  })

  it('SNAP-02 非仓库目录 → 抛 HarnessError(runtime)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa2-snap-norepo-'))
    tempDirs.push(dir)
    await expect(createWorktreeSnapshot(runner as GitRunner, { worktree: dir })).rejects.toBeInstanceOf(
      HarnessError,
    )
  })
})

describe('GIT snapshot 还原', () => {
  it('SNAP-03 已跟踪改动/删除还原、快照内未跟踪文件还原、新增未跟踪文件删除、忽略文件不动', async () => {
    const dir = await makeRepo()
    writeFileSync(join(dir, 'tracked.txt'), 'v2\n')
    writeFileSync(join(dir, 'untracked.txt'), 'u1\n')
    const snapshot = await createWorktreeSnapshot(runner as GitRunner, { worktree: dir })

    // 本轮「工人」的行为：改已跟踪、删已跟踪、删快照内未跟踪、新建文件、写忽略文件
    writeFileSync(join(dir, 'tracked.txt'), 'v3-broken\n')
    writeFileSync(join(dir, 'untracked.txt'), 'u2-broken\n')
    rmSync(join(dir, '.gitignore'))
    writeFileSync(join(dir, 'newcomer.txt'), 'x\n')
    writeFileSync(join(dir, 'ignored.log'), 'noise\n')

    const result = await restoreWorktreeSnapshot(runner as GitRunner, { worktree: dir, snapshot })

    expect(file(join(dir, 'tracked.txt'))).toBe('v2\n')
    expect(file(join(dir, '.gitignore'))).toBe('ignored.log\n')
    expect(file(join(dir, 'untracked.txt'))).toBe('u1\n')
    expect(existsSync(join(dir, 'newcomer.txt'))).toBe(false)
    expect(result.removedFiles).toEqual(['newcomer.txt'])
    // 被忽略文件不在快照里，也不该被删
    expect(existsSync(join(dir, 'ignored.log'))).toBe(true)
  })

  it('SNAP-04 落盘后按「最近一次快照」还原，且成功即消费（第二次 no-snapshot）', async () => {
    const dir = await makeRepo()
    writeFileSync(join(dir, 'tracked.txt'), 'v2\n')
    const snapshot = await createWorktreeSnapshot(runner as GitRunner, { worktree: dir })
    await saveRoundSnapshot(runner as GitRunner, { worktree: dir, snapshot })
    expect(await readRoundSnapshot(runner as GitRunner, { worktree: dir })).toEqual(snapshot)

    writeFileSync(join(dir, 'tracked.txt'), 'aborted\n')
    const first = await restoreLatestSnapshot(runner as GitRunner, { worktree: dir })
    expect(first.status).toBe('restored')
    expect(file(join(dir, 'tracked.txt'))).toBe('v2\n')

    const second = await restoreLatestSnapshot(runner as GitRunner, { worktree: dir })
    expect(second.status).toBe('no-snapshot')
    expect(await readRoundSnapshot(runner as GitRunner, { worktree: dir })).toBeUndefined()
  })

  it('SNAP-05 没有快照文件 → no-snapshot（不报错）', async () => {
    const dir = await makeRepo()
    await expect(
      restoreLatestSnapshot(runner as GitRunner, { worktree: dir }),
    ).resolves.toEqual({ status: 'no-snapshot' })
    await expect(readRoundSnapshot(runner as GitRunner, { worktree: dir })).resolves.toBeUndefined()
  })
})
