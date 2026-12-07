/**
 * 工作区快照与回退（harness 中立，纯 git）。
 *
 * 目的：给「中止一轮」提供确定的文件回退，不依赖任何 harness 的文件还原能力
 * （Copilot 的 `trackFileChanges`、ZCode 的 checkpoint 各有一套语义）。
 *
 * 快照口径：
 * - **不动工作区、不动当前 index**：用临时 `GIT_INDEX_FILE` 读 HEAD + `add -A` + `write-tree`，
 *   再 `commit-tree` 把树挂到 HEAD 下（对象可达，不会被 gc 回收）。
 * - 同时记录**当时未被跟踪**的文件（`ls-files --others --exclude-standard`），
 *   回退时只删「快照之后新出现」的那些，快照内的未跟踪文件按树内容还原。
 * - 被 `.gitignore` 忽略的文件（`node_modules`、缓存）不进出快照，回退时也不碰。
 *
 * 边界：只做快照与还原，不判断「该不该回退」（编排层决定）。
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

import { HarnessError } from '../domain/errors.js'
import type { GitRunner } from './index.js'

/** 一次工作区快照。可 JSON 序列化（落盘 / 进 `flow_effects`）。 */
export interface WorktreeSnapshot {
  /** 快照提交（`commit-tree`，父提交是当时的 HEAD） */
  commitOid: string
  /** 快照树 */
  treeOid: string
  /** 生成快照时 HEAD 的提交 */
  baseOid: string
  /** 生成快照时未被跟踪、且未被忽略的文件（worktree 相对路径，`/` 分隔） */
  untracked: string[]
  /** 生成时间（ISO） */
  takenAt: string
}

/** 快照还原结果。`no-snapshot` = 没有可还原的快照（尚未跑过轮次 / 已被消费）。 */
export type SnapshotRestoreResult =
  | { status: 'restored'; snapshot: WorktreeSnapshot; removedFiles: string[] }
  | { status: 'no-snapshot' }

const SNAPSHOT_DIR = 'superagent'
const SNAPSHOT_FILE = 'round-snapshot.json'

/** 快照身份固定写死：构建机上没有全局 `user.email` 时 `commit-tree` 会直接失败。 */
const IDENTITY_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: 'SuperAgent',
  GIT_AUTHOR_EMAIL: 'snapshot@superagent.local',
  GIT_COMMITTER_NAME: 'SuperAgent',
  GIT_COMMITTER_EMAIL: 'snapshot@superagent.local',
}

function toPosixPath(raw: string): string {
  return raw.replace(/\\/g, '/')
}

function fail(message: string): never {
  throw new HarnessError('runtime', message)
}

/** 解析 worktree 的绝对 gitdir（worktree 里 `.git` 是文件，不能直接 join）。 */
async function resolveGitDir(runner: GitRunner, worktree: string): Promise<string> {
  const absolute = await runner(['rev-parse', '--absolute-git-dir'], { cwd: worktree })
  if (absolute.code === 0 && absolute.stdout.trim()) return resolve(absolute.stdout.trim())

  const relative = await runner(['rev-parse', '--git-dir'], { cwd: worktree })
  if (relative.code !== 0 || !relative.stdout.trim()) {
    fail(`git rev-parse --git-dir failed: ${relative.stderr.trim() || 'unknown error'}`)
  }
  const dir = relative.stdout.trim()
  return resolve(isAbsolute(dir) ? dir : join(worktree, dir))
}

function snapshotFilePath(gitDir: string): string {
  return join(gitDir, SNAPSHOT_DIR, SNAPSHOT_FILE)
}

/** 解析 `ls-files -z` 的输出为 worktree 相对路径列表 */
function parseZList(stdout: string): string[] {
  return stdout
    .split('\0')
    .map((line) => line.trim())
    .filter(Boolean)
    .map(toPosixPath)
}

/**
 * 生成工作区快照。失败抛 `HarnessError('runtime')`，由调用方决定是否降级。
 *
 * 关键约束：临时 index 来自 HEAD，因此快照里「已跟踪文件 + 未跟踪但未忽略的文件」
 * 与一次 `git add -A` 的暂存结果一致；真实 index 完全不受影响。
 */
export async function createWorktreeSnapshot(
  runner: GitRunner,
  input: { worktree: string; now?: () => string },
): Promise<WorktreeSnapshot> {
  const head = await runner(['rev-parse', 'HEAD'], { cwd: input.worktree })
  if (head.code !== 0 || !head.stdout.trim()) {
    fail(`git rev-parse HEAD failed: ${head.stderr.trim() || 'no commit'}`)
  }
  const baseOid = head.stdout.trim()

  const indexFile = join(tmpdir(), `superagent-snapshot-${randomUUID()}.index`)
  const env = { ...IDENTITY_ENV, GIT_INDEX_FILE: indexFile }

  try {
    const readTree = await runner(['read-tree', baseOid], { cwd: input.worktree, env })
    if (readTree.code !== 0) {
      fail(`git read-tree failed: ${readTree.stderr.trim()}`)
    }

    // 冲突态（合并中）也能跑：add -A 会把工作区内容当作解决结果暂存。
    const staged = await runner(['add', '-A'], { cwd: input.worktree, env })
    if (staged.code !== 0) {
      fail(`git add -A (snapshot) failed: ${staged.stderr.trim()}`)
    }

    const writeTree = await runner(['write-tree'], { cwd: input.worktree, env })
    if (writeTree.code !== 0 || !writeTree.stdout.trim()) {
      fail(`git write-tree failed: ${writeTree.stderr.trim()}`)
    }
    const treeOid = writeTree.stdout.trim()

    const takenAt = (input.now ?? (() => new Date().toISOString()))()
    const commit = await runner(
      ['commit-tree', treeOid, '-p', baseOid, '-m', `superagent snapshot ${takenAt}`],
      { cwd: input.worktree, env },
    )
    if (commit.code !== 0 || !commit.stdout.trim()) {
      fail(`git commit-tree failed: ${commit.stderr.trim()}`)
    }
    const commitOid = commit.stdout.trim()

    const others = await runner(['ls-files', '-z', '--others', '--exclude-standard'], {
      cwd: input.worktree,
    })
    if (others.code !== 0) {
      fail(`git ls-files --others failed: ${others.stderr.trim()}`)
    }

    return {
      commitOid,
      treeOid,
      baseOid,
      untracked: parseZList(others.stdout),
      takenAt,
    }
  } finally {
    await rm(indexFile, { force: true }).catch(() => undefined)
  }
}

/**
 * 把工作区还原到快照状态。
 *
 * 1. `git restore --source=<快照提交> --worktree -- .`：已跟踪路径（含快照里的
 *    未跟踪文件）回到快照内容，快照里没有的已跟踪路径被删除；不触碰真实 index。
 * 2. 当前未跟踪文件里，删除**快照中没有**的那些（快照之后新产生的文件）。
 *    被忽略的文件既不在快照、也不在 `ls-files --others` 里，因此不会被误删。
 */
export async function restoreWorktreeSnapshot(
  runner: GitRunner,
  input: { worktree: string; snapshot: WorktreeSnapshot },
): Promise<{ removedFiles: string[] }> {
  const restore = await runner(
    ['restore', '--source', input.snapshot.commitOid, '--worktree', '--', '.'],
    { cwd: input.worktree },
  )
  if (restore.code !== 0) {
    fail(`git restore --source failed: ${restore.stderr.trim()}`)
  }

  const others = await runner(['ls-files', '-z', '--others', '--exclude-standard'], {
    cwd: input.worktree,
  })
  if (others.code !== 0) {
    fail(`git ls-files --others failed: ${others.stderr.trim()}`)
  }

  const known = new Set(input.snapshot.untracked)
  const removedFiles: string[] = []
  for (const relative of parseZList(others.stdout)) {
    if (known.has(relative)) continue
    await rm(join(input.worktree, relative), { force: true }).catch(() => undefined)
    removedFiles.push(relative)
  }
  return { removedFiles }
}

/** 落盘本棒快照（覆盖式）。放在 worktree 的 gitdir 下，随 worktree 一起删除。 */
export async function saveRoundSnapshot(
  runner: GitRunner,
  input: { worktree: string; snapshot: WorktreeSnapshot },
): Promise<void> {
  const gitDir = await resolveGitDir(runner, input.worktree)
  const file = snapshotFilePath(gitDir)
  await mkdir(join(gitDir, SNAPSHOT_DIR), { recursive: true })
  await writeFile(file, `${JSON.stringify(input.snapshot, null, 2)}\n`, 'utf8')
}

/** 读本棒快照；没有 / 已损坏返回 `undefined`（不抛错，回退方自己降级）。 */
export async function readRoundSnapshot(
  runner: GitRunner,
  input: { worktree: string },
): Promise<WorktreeSnapshot | undefined> {
  let file: string
  try {
    file = snapshotFilePath(await resolveGitDir(runner, input.worktree))
  } catch {
    return undefined
  }
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch {
    return undefined
  }
  try {
    const parsed = JSON.parse(raw) as Partial<WorktreeSnapshot>
    if (
      typeof parsed.commitOid !== 'string' ||
      typeof parsed.treeOid !== 'string' ||
      typeof parsed.baseOid !== 'string' ||
      typeof parsed.takenAt !== 'string' ||
      !Array.isArray(parsed.untracked)
    ) {
      return undefined
    }
    return {
      commitOid: parsed.commitOid,
      treeOid: parsed.treeOid,
      baseOid: parsed.baseOid,
      untracked: parsed.untracked.filter((item): item is string => typeof item === 'string'),
      takenAt: parsed.takenAt,
    }
  } catch {
    return undefined
  }
}

/** 清掉本棒快照（还原成功后调用，避免二次 `/stop` 把用户后续手改一起撤掉）。 */
export async function clearRoundSnapshot(
  runner: GitRunner,
  input: { worktree: string },
): Promise<void> {
  let file: string
  try {
    file = snapshotFilePath(await resolveGitDir(runner, input.worktree))
  } catch {
    return
  }
  await rm(file, { force: true }).catch(() => undefined)
}

/**
 * 还原最近一次快照；快照不存在返回 `no-snapshot`，还原失败抛错。
 *
 * 成功即消费快照（删除记录）：一次中止只回退一次。
 */
export async function restoreLatestSnapshot(
  runner: GitRunner,
  input: { worktree: string },
): Promise<SnapshotRestoreResult> {
  const snapshot = await readRoundSnapshot(runner, input)
  if (snapshot === undefined) return { status: 'no-snapshot' }
  const { removedFiles } = await restoreWorktreeSnapshot(runner, {
    worktree: input.worktree,
    snapshot,
  })
  await clearRoundSnapshot(runner, input)
  return { status: 'restored', snapshot, removedFiles }
}
