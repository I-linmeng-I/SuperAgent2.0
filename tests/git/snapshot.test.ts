/**
 * GIT 工作区快照与回退（`src/git/snapshot.ts`）。
 *
 * 全部用**真临时仓库**跑（不 mock git）：快照 / 还原的正确性取决于 git 的真实语义
 * （`GIT_INDEX_FILE`、`restore --source` 的 no-overlay、忽略文件边界），
 * 用脚本化 runner 测不出来。
 */

import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { afterAll, describe, expect, it } from 'vitest'

import {
  createGitPort,
  createGitRunner,
  createWorktreeSnapshot,
  diffNumstatSince,
  readRoundSnapshot,
  restoreLatestSnapshot,
  restoreWorktreeSnapshot,
  saveRoundSnapshot,
  worktreePath,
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

describe('GIT 本棒增量统计', () => {
  it('SNAP-10 相对快照树只算本棒改动：改已跟踪、删已跟踪、新增未跟踪、开工前未跟踪只算增量', async () => {
    const dir = await makeRepo()
    // 开工前就存在且未跟踪的文件：这一棒只改了一行，增量应为 +1 而不是整文件
    writeFileSync(join(dir, 'tracked.txt'), 'v1\nv2\n')
    writeFileSync(join(dir, 'old-untracked.txt'), 'u1\nu2\n')
    writeFileSync(join(dir, 'gone.txt'), 'bye\n')
    await git(dir, ['add', 'gone.txt'])
    await git(dir, ['commit', '-q', '-m', 'second'])
    const snapshot = await createWorktreeSnapshot(runner as GitRunner, { worktree: dir })

    // 本棒动作
    writeFileSync(join(dir, 'tracked.txt'), 'v1\nv2\nv3\n')
    writeFileSync(join(dir, 'new.txt'), 'n1\nn2\nn3\n')
    writeFileSync(join(dir, 'old-untracked.txt'), 'u1\nu2\nu3\n')
    rmSync(join(dir, 'gone.txt'))
    writeFileSync(join(dir, 'ignored.log'), 'noise\n')

    const stats = await diffNumstatSince(runner as GitRunner, {
      worktree: dir,
      baseTreeOid: snapshot.treeOid,
    })
    const byPath = new Map(stats.map((stat) => [stat.path, stat]))

    expect(byPath.get('tracked.txt')).toMatchObject({ insertions: 1, deletions: 0 })
    expect(byPath.get('new.txt')).toMatchObject({ insertions: 3, deletions: 0 })
    expect(byPath.get('old-untracked.txt')).toMatchObject({ insertions: 1, deletions: 0 })
    expect(byPath.get('gone.txt')).toMatchObject({ insertions: 0, deletions: 1 })
    // 被 .gitignore 忽略的文件不进快照，也不进增量
    expect(byPath.has('ignored.log')).toBe(false)
  })

  it('SNAP-11 本棒没有改动 → 空数组', async () => {
    const dir = await makeRepo()
    const snapshot = await createWorktreeSnapshot(runner as GitRunner, { worktree: dir })
    await expect(
      diffNumstatSince(runner as GitRunner, { worktree: dir, baseTreeOid: snapshot.treeOid }),
    ).resolves.toEqual([])
  })

  it('SNAP-12 生产端口 snapshotWorktree 会落盘，restoreRoundSnapshot 能真还原（断线回归）', async () => {
    const { wt, port } = await makeWorktreeRepo()
    const snapshot = await port.snapshotWorktree('p1', 't1')
    // 断线点：只生成不落盘时，这一行会拿到 undefined，回退永远是 no-snapshot
    expect(await readRoundSnapshot(runner as GitRunner, { worktree: wt })).toEqual(snapshot)

    writeFileSync(join(wt, 'tracked.txt'), 'aborted\n')
    writeFileSync(join(wt, 'new.txt'), 'x\n')
    const restored = await port.restoreRoundSnapshot('p1', 't1')
    expect(restored.status).toBe('restored')
    expect(file(join(wt, 'tracked.txt'))).toBe('v1\n')
    expect(existsSync(join(wt, 'new.txt'))).toBe(false)
    // 成功即消费：再点一次 /stop 不该把用户手改的内容也撤掉
    await expect(port.restoreRoundSnapshot('p1', 't1')).resolves.toEqual({ status: 'no-snapshot' })
  })

  it('SNAP-13 按「指定那一棒」还原（不是最近一次），并清掉落盘记录', async () => {
    const { wt, port } = await makeWorktreeRepo()
    const first = await port.snapshotWorktree('p1', 't1')

    writeFileSync(join(wt, 'tracked.txt'), 'v2\n')
    writeFileSync(join(wt, 'extra.txt'), 'x\n')
    const second = await port.snapshotWorktree('p1', 't1')

    // 第二棒之后继续改：这些都不属于第一棒快照
    writeFileSync(join(wt, 'tracked.txt'), 'v3\n')
    writeFileSync(join(wt, 'after-second.txt'), 'y\n')

    const restored = await port.restoreSnapshotFrom('p1', 't1', first)
    expect(restored.removedFiles).toContain('after-second.txt')
    expect(file(join(wt, 'tracked.txt'))).toBe('v1\n')
    expect(existsSync(join(wt, 'extra.txt'))).toBe(false)
    expect(existsSync(join(wt, 'after-second.txt'))).toBe(false)
    // 落盘记录指向的是「第二棒」：还原第一棒后必须清掉，否则下一次 /stop 会拿它再退一次
    expect(await readRoundSnapshot(runner as GitRunner, { worktree: wt })).toBeUndefined()

    // 快照对象本身来自 flow_effects，不依赖落盘记录：第二棒仍可被精确还原
    await port.restoreSnapshotFrom('p1', 't1', second)
    expect(file(join(wt, 'tracked.txt'))).toBe('v2\n')
    expect(file(join(wt, 'extra.txt'))).toBe('x\n')
  })
})

/** 真临时仓库 + 生产 `createGitPort` 的 worktree（路径布局与线上一致） */
async function makeWorktreeRepo(): Promise<{
  repo: string
  wt: string
  port: ReturnType<typeof createGitPort>
}> {
  const root = mkdtempSync(join(tmpdir(), 'sa2-snap-port-'))
  tempDirs.push(root)
  const repo = join(root, 'repo')
  mkdirSync(repo, { recursive: true })
  await git(repo, ['init', '-q'])
  await git(repo, ['config', 'user.name', 'Snapshot Test'])
  await git(repo, ['config', 'user.email', 'snap@example.com'])
  await git(repo, ['config', 'core.autocrlf', 'false'])
  writeFileSync(join(repo, 'tracked.txt'), 'v1\n')
  await git(repo, ['add', '-A'])
  await git(repo, ['commit', '-q', '-m', 'init'])

  const dataRoot = join(root, 'data')
  const wt = worktreePath(dataRoot, 'p1', 't1')
  await git(repo, ['worktree', 'add', '-q', '-b', 'task/t1', wt, 'HEAD'])
  return {
    repo,
    wt,
    port: createGitPort({ runner: runner as GitRunner, dataRoot, repoPathFor: () => repo }),
  }
}
