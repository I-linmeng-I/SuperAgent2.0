/**
 * git 层：任务分支、worktree、合并预演（docs/framework.md §4.6、orchestration.md §10.4）。
 *
 * 合并一律在本地完成（不走 PR）；这里只处理**任务 worktree 与预演合并**。
 * 所有外部命令经注入的 `GitRunner`，便于测试在临时仓库里真跑。
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import { existsSync, readFileSync } from 'node:fs'
import { lstat, readFile, rm } from 'node:fs/promises'
import { join, resolve, isAbsolute } from 'node:path'

import { HarnessError } from '../domain/errors.js'
import { reapProcessesUnder } from './reap.js'
import {
  clearRoundSnapshot,
  createWorktreeSnapshot,
  restoreLatestSnapshot,
  restoreWorktreeSnapshot,
  saveRoundSnapshot,
  type SnapshotRestoreResult,
  type WorktreeSnapshot,
} from './snapshot.js'

export type { SnapshotRestoreResult, WorktreeSnapshot }
export {
  clearRoundSnapshot,
  createWorktreeSnapshot,
  readRoundSnapshot,
  restoreLatestSnapshot,
  restoreWorktreeSnapshot,
  saveRoundSnapshot,
} from './snapshot.js'

const run = promisify(execFile)

export interface GitResult {
  code: number
  stdout: string
  stderr: string
}

/**
 * 注入点：测试可替换成记录调用的 fake。
 *
 * `env` 只用于给单条命令注入环境（快照用临时 `GIT_INDEX_FILE` 与固定提交身份）；
 * 缺省 = 完全继承父进程环境。
 */
export type GitRunner = (
  args: string[],
  opts: { cwd: string; env?: Record<string, string> },
) => Promise<GitResult>

export function createGitRunner(): GitRunner {
  return async (args, opts) => {
    try {
      const { stdout, stderr } = await run('git', args, {
        cwd: opts.cwd,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        ...(opts.env === undefined ? {} : { env: { ...process.env, ...opts.env } }),
      })
      return { code: 0, stdout, stderr }
    } catch (error) {
      const err = error as {
        code?: number | string
        stdout?: string
        stderr?: string
        message?: string
      }
      /*
       * 命令根本没起来（工作目录不存在 / git 不在 PATH）：`code` 是 `'ENOENT'`
       * 这类字符串，输出全来自 Node 而非 git。这里给 `-1` 而不是 `1` ——
       * 1 会被上层当成「git 正常退出但失败」，真实原因（比如 worktree 已被删）
       * 就永远只表现为「退出 1、无输出」。
       */
      if (typeof err.code !== 'number') {
        return {
          code: -1,
          stdout: err.stdout ?? '',
          stderr: err.stderr?.trim() || err.message || 'git 命令无法启动',
        }
      }
      return { code: err.code, stdout: err.stdout ?? '', stderr: err.stderr ?? '' }
    }
  }
}

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function assertSegment(value: string, label: string): void {
  if (!SAFE_SEGMENT_RE.test(value) || value.includes('..')) {
    throw new HarnessError('invalid-options', `invalid ${label} "${value}"`)
  }
}

/** 任务分支名（§4.6）：`task/<taskId>` */
export function taskBranch(taskId: string): string {
  assertSegment(taskId, 'taskId')
  return `task/${taskId}`
}

/** 仓库里的一个 `task/*` 分支 */
export interface TaskBranchInfo {
  taskId: string
  /** 最后一次提交的时间（毫秒）；孤儿分支清扫的年龄门槛用它 */
  committedAt: number
}

/**
 * 列出仓库里所有 `task/*` 分支。
 *
 * 死 worktree 清扫用：目录早被删掉、只剩分支挂着的孤儿，只有枚举分支才看得见。
 * `--format` 用 `%09`（制表符）分隔，时间取 unix 秒，避免 locale 化的日期解析。
 * 仓库没有 `task/*` 分支时 git 返回空输出，不是错误。
 */
export async function listTaskBranches(
  runner: GitRunner,
  input: { repoPath: string },
): Promise<TaskBranchInfo[]> {
  const result = await runner(
    ['for-each-ref', '--format=%(refname:strip=2)%09%(committerdate:unix)', 'refs/heads/task/'],
    { cwd: input.repoPath },
  )
  if (result.code !== 0) {
    throw new HarnessError('runtime', `git for-each-ref failed: ${result.stderr.trim()}`)
  }
  const branches: TaskBranchInfo[] = []
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const [ref, unix] = line.split('\t')
    if (!ref?.startsWith('task/')) continue
    // `task/` 本身（空 taskId）不算分支
    const taskId = ref.slice('task/'.length)
    if (!taskId) continue
    const seconds = Number(unix)
    if (!Number.isFinite(seconds)) continue
    branches.push({ taskId, committedAt: seconds * 1000 })
  }
  return branches
}

/**
 * 删 `task/<taskId>` 分支，返回是否删掉。删不掉不抛错。
 *
 * `-D` 而非 `-d`：改动被手工/cherry-pick 落进基线时 `-d` 会拒绝，分支就永久残留。
 * 分支还被别的 worktree 占着 / 已经删过 / 权限不足都只留一条 warn，不中断调用方
 * （结单不能因为分支删不掉而报错）。
 */
export async function deleteTaskBranch(
  runner: GitRunner,
  input: { repoPath: string; taskId: string },
): Promise<boolean> {
  try {
    const removed = await runner(['branch', '-D', taskBranch(input.taskId)], {
      cwd: input.repoPath,
    })
    if (removed.code === 0) return true
    console.warn(
      `[git] 任务分支没删掉（可能仍被占用）task=${input.taskId}: ${removed.stderr.trim()}`,
    )
  } catch (error) {
    console.warn(`[git] 任务分支没删掉 task=${input.taskId}: ${(error as Error).message}`)
  }
  return false
}

export function worktreePath(dataRoot: string, projectId: string, taskId: string): string {
  assertSegment(projectId, 'projectId')
  assertSegment(taskId, 'taskId')
  // dataRoot 形如 `<repo>/data`
  const repoRoot = join(dataRoot, '..')
  return join(repoRoot, '.worktrees', projectId, taskId)
}

/**
 * 建任务 worktree：从 `baseBranch` 切出 `task/<taskId>`。
 *
 * 已存在且是同一分支时视为幂等成功（崩溃重启不重复建）。
 *
 * 先 `worktree prune` 再建：worktree 目录被外部删掉后，`.git/worktrees/` 里的
 * 元数据仍在，直接 `worktree add` 会报「already registered」。prune 清掉这些
 * 残留登记，让重开/重试能落到正常路径上。
 */
export async function addWorktree(
  runner: GitRunner,
  input: { repoPath: string; worktree: string; baseBranch: string; taskId: string },
): Promise<string> {
  const branch = taskBranch(input.taskId)
  await runner(['worktree', 'prune'], { cwd: input.repoPath })
  const created = await runner(
    ['worktree', 'add', '-B', branch, input.worktree, input.baseBranch],
    { cwd: input.repoPath },
  )
  if (created.code === 0) return branch

  // 幂等：已经在该 worktree 上
  const check = await runner(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: input.worktree })
  if (check.code === 0 && check.stdout.trim() === branch) return branch

  throw new HarnessError(
    'runtime',
    `git worktree add failed: ${created.stderr.trim() || created.stdout.trim()}`,
  )
}

/** 占用类失败的退避重试：每次翻倍的基准间隔（毫秒） */
const BLOCKED_DELETE_RETRIES = 5

/** 删任务 worktree；`<taskId>/raw_turn.db` 在 `data/` 下，不受影响 */
export async function removeWorktree(
  runner: GitRunner,
  input: {
    repoPath: string
    worktree: string
    /**
     * 给了就顺带删 `task/<taskId>` 分支。
     * `createGitPort` 恒传；只验目录清理的调用可以不传。
     */
    taskId?: string
    /** 占用类失败的重试基准间隔；生产走默认，测试调 0 好跑 */
    retryDelayMs?: number
    /**
     * 首次删除前回收占用该目录的进程；由 `createGitPort` 传入。
     * 不传就不回收 —— 纯 git 操作的测试不该被外部进程扫描牵连。
     */
    reap?: (dir: string) => Promise<number[]>
  },
): Promise<void> {
  const retryDelayMs = input.retryDelayMs ?? 300
  const remove = (): Promise<GitResult> =>
    runner(['worktree', 'remove', '--force', input.worktree], { cwd: input.repoPath })

  /*
   * 先杀再删。退避重试只等得及「正在退出」的进程，等不了还活着的 —— 工人起在
   * 别的端口的 dev server 不在 `web_port` 回收范围内，不先杀就是等到天荒地老。
   * 杀不掉也继续往下走：删不掉的目录不许卡住结单。
   */
  if (input.reap) await input.reap(input.worktree).catch(() => [])

  let result = await remove()
  /*
   * 占用/权限类失败要退避重试：调用方刚 `disconnect()` 掉会话，会话拉起的 MCP
   * 子进程（cwd 就是这个 worktree）退出是异步的，第一次删常常正好撞在窗口里 ——
   * 用户看到的就是「Permission denied，请手动删」。等它退完再删。
   */
  for (let i = 1; result.code !== 0 && isBlockedDelete(result.stderr) && i <= BLOCKED_DELETE_RETRIES; i++) {
    await sleep(retryDelayMs * i)
    result = await remove()
  }
  if (result.code !== 0 && !isMissingWorktree(result.stderr) && !isBlockedDelete(result.stderr)) {
    // worktree 已经不在（用户手删了 / 上一次结单删过 / 卡片重投）→ 不是失败，见下
    throw new HarnessError('runtime', `git worktree remove failed: ${result.stderr.trim()}`)
  }
  await runner(['worktree', 'prune'], { cwd: input.repoPath })
  /*
   * 顺带删任务分支。worktree 删了、代码合了，`task/<taskId>` 却一直挂在仓库里
   * （此前没有任何清理路径执行 branch -D，`git branch` 里堆了一串死分支）。
   * 删不掉不当失败：结单不能因此报错（细节见 `deleteTaskBranch`）。
   */
  if (input.taskId) {
    await deleteTaskBranch(runner, { repoPath: input.repoPath, taskId: input.taskId })
  }
  /*
   * git 只清自己认得的登记，**不保证目录空了**：Windows 上目录里还有被占用的
   * 文件时 `worktree remove` 会半途退出，登记被 prune 掉、目录留下空壳。
   * 这里兜底删 —— 试到这一步还没抛错就说明只是「删不掉」，自己删干净更省事；
   * 真删不掉才抛，不能播报「已清理」之后留一堆垃圾。
   */
  try {
    // 重试次数小：git 那边已经退避试过好几轮，到这儿还锁着基本就是真占用了，
    // 再耗十几秒只是让点卡片的人等（Node 的 rm 重试是指数退避）。
    await rm(input.worktree, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  } catch (error) {
    if (existsSync(input.worktree)) {
      throw new HarnessError('runtime', `git worktree remove failed: ${(error as Error).message}`)
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => {
    setTimeout(done, ms)
  })
}

/**
 * 「目录被占用 / 没权限写」的说法（英文 / 中文 locale 都认）。
 *
 * 只认这一类：其余 git 失败（`index.lock` 读不到之类）照旧立刻抛 —— 那不是删不掉，
 * prune 掉登记反而会掩盖真问题。
 */
function isBlockedDelete(stderr: string): boolean {
  const text = stderr.toLowerCase()
  return (
    text.includes('permission denied') ||
    text.includes('unable to delete') ||
    text.includes('being used by another process') ||
    text.includes('拒绝访问') ||
    text.includes('另一个程序正在使用') ||
    text.includes('无法删除')
  )
}

/**
 * git 报「这个 worktree 不在了」的几种说法（英文 / 中文 locale 都要认）。
 *
 * 只认专门说「没有这个 worktree」的文案：`no such file or directory` 太宽，
 * 目录里的锁文件读不到也会这么报，放过去就等于吞掉真失败。
 */
function isMissingWorktree(stderr: string): boolean {
  const text = stderr.toLowerCase()
  return (
    text.includes('not a working tree') ||
    text.includes('does not exist') ||
    text.includes('不是有效的工作区') ||
    text.includes('不存在的工作区')
  )
}

/** worktree 内提交全部改动；无改动时返回 false（不是错误） */
export async function commitWorktree(
  runner: GitRunner,
  input: { worktree: string; message: string; deferPendingMerge?: boolean },
): Promise<boolean> {
  // 必须在 git add 之前检查：add -A 会把冲突标记一并暂存，随后 ls-files -u 就变空了。
  const beforeAdd = await runner(['ls-files', '-u'], { cwd: input.worktree })
  if (beforeAdd.code !== 0) {
    throw new HarnessError('runtime', `git conflict check failed: ${beforeAdd.stderr.trim()}`)
  }
  if (beforeAdd.stdout.trim()) {
    if (input.deferPendingMerge) {
      const pending = await runner(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: input.worktree })
      if (pending.code === 0) return false
    }
    throw new HarnessError('runtime', 'worktree still has unresolved merge conflicts')
  }
  const added = await runner(['add', '-A'], { cwd: input.worktree })
  if (added.code !== 0) {
    throw new HarnessError('runtime', `git add in worktree failed: ${added.stderr.trim()}`)
  }
  // 工人可能已经执行过 git add；即使 unmerged entry 已消失，也不能把冲突标记当成解决方案提交。
  const markerCheck = await runner(['diff', '--cached', '--check'], { cwd: input.worktree })
  if (`${markerCheck.stdout}\n${markerCheck.stderr}`.includes('leftover conflict marker')) {
    throw new HarnessError('runtime', 'worktree still has unresolved merge conflicts')
  }
  /*
   * `--check` 用非 0 表示「发现问题」：实测 Git 2.55 报空白问题（行尾空格 /
   * EOF 空行）退出 **2**，内容在 stdout、stderr 为空。那不是冲突，也不该卡住结单 ——
   * 只有真带 stderr 的失败才算命令没跑通。
   */
  if (markerCheck.code !== 0 && markerCheck.stderr.trim()) {
    throw new HarnessError(
      'runtime',
      `git diff --check failed in ${input.worktree}: ${markerCheck.stderr.trim()}`,
    )
  }
  const unmerged = await runner(['ls-files', '-u'], { cwd: input.worktree })
  if (unmerged.code !== 0) {
    throw new HarnessError('runtime', `git conflict check failed: ${unmerged.stderr.trim()}`)
  }
  if (unmerged.stdout.trim()) {
    throw new HarnessError('runtime', 'worktree still has unresolved merge conflicts')
  }
  const pendingMerge = await runner(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], {
    cwd: input.worktree,
  })
  const status = await runner(['status', '--porcelain'], { cwd: input.worktree })
  // 解决冲突后可能完全采用当前分支内容：没有净差异也仍需提交 MERGE_HEAD。
  if (pendingMerge.code !== 0 && status.code === 0 && status.stdout.trim() === '') return false
  const commit = await runner(['commit', '-m', input.message], { cwd: input.worktree })
  if (commit.code !== 0) {
    throw new HarnessError('runtime', `git commit in worktree failed: ${commit.stderr.trim()}`)
  }
  return true
}

export type MergeProbe =
  | { status: 'clean' }
  /** 分支已经在 base 里了（`Already up to date`），没有可合的东西 */
  | { status: 'up-to-date' }
  | { status: 'conflict'; files: string[] }
  /**
   * 基线工作区有未提交改动，git 拒绝合并 —— **不是内容冲突**。
   *
   * 需要用户先决定「提交」还是「丢弃」这些改动（`commitBaselineChanges` /
   * `discardBaselineChanges`），再合并。`files` 来自 `git status --porcelain`。
   */
  | { status: 'blocked'; files: string[]; detail: string }

/**
 * 预演合并：`merge --no-ff --no-commit`。
 *
 * 无论干净还是冲突都 `--abort` 收尾：干净也不留暂存区，否则 `MERGE_HEAD` 残留会让
 * 后续 `commitMerge` 把「预演」当成「已完成的合并」，且再探一次会直接失败。
 * 真正的合并由 `commitMerge` 自己原子完成。
 *
 * 退出码 0 **不等于**「有东西可合」：分支已经合过时 git 只说一句
 * "Already up to date" 也返回 0。靠 `MERGE_HEAD` 判断 —— 真正待提交的合并一定会
 * 写下 `MERGE_HEAD`，up-to-date 时不会。这样不依赖 git 的输出语言。
 *
 * 退出码非 0 **也不等于**冲突：基线工作区有未提交改动（「Your local changes would be
 * overwritten」）、ref 不存在等都会失败，且同样没写 `MERGE_HEAD`、没有 unmerged 条目。
 * 把它当冲突会让上层白跑一轮「自动修复」（worktree 里根本无冲突），还把真实原因吞成
 * 「未列出文件」。只有 `MERGE_HEAD` 或 unmerged 条目才算冲突；「工作区脏」单独返回
 * `blocked` 让用户选择提交还是丢弃；其余情况如实抛错。
 */
export async function probeMerge(
  runner: GitRunner,
  input: { repoPath: string; branch: string },
): Promise<MergeProbe> {
  const merged = await runner(['merge', '--no-ff', '--no-commit', input.branch], {
    cwd: input.repoPath,
  })
  if (merged.code === 0) {
    const pending = await runner(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], {
      cwd: input.repoPath,
    })
    await runner(['merge', '--abort'], { cwd: input.repoPath })
    return pending.code === 0 ? { status: 'clean' } : { status: 'up-to-date' }
  }

  const outcome = await conflictOutcome(runner, input.repoPath)
  await runner(['merge', '--abort'], { cwd: input.repoPath })
  if (outcome) return { status: 'conflict', files: outcome }
  const dirty = await dirtyFiles(runner, input.repoPath)
  if (dirty.length > 0) {
    return { status: 'blocked', files: dirty, detail: mergeFailureDetail(merged) }
  }
  throw new HarnessError(
    'runtime',
    `git merge ${input.branch} refused (not a conflict): ${mergeFailureDetail(merged)}`,
  )
}

/**
 * 基线工作区未提交的路径（含未跟踪）。
 *
 * `git status --porcelain` 不随 locale 变化、也不需要解析 git 的错误文案；
 * 它在「merge 失败但不是冲突」时就是「谁挡住了合并」的答案。
 */
async function dirtyFiles(runner: GitRunner, cwd: string): Promise<string[]> {
  const status = await runner(['status', '--porcelain'], { cwd })
  if (status.code !== 0) return []
  return status.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      // 形如 ` M a.txt` / `?? b.txt` / `R  old.txt -> new.txt`
      const path = line.slice(line.indexOf(' ') + 1).trim()
      const renamed = path.split(' -> ')
      return (renamed[1] ?? renamed[0])!.trim()
    })
    .filter(Boolean)
}

/**
 * 把基线工作区的未提交改动原样提交（用户点「提交基线改动并合并」）。
 *
 * 工作区已经干净（用户自己处理过 / 上次已提交）→ 返回 `false`，调用方直接继续合并。
 * 未跟踪文件也一并提交：它们同样会让 `git merge` 拒绝。
 */
export async function commitBaselineChanges(
  runner: GitRunner,
  input: { repoPath: string; message: string },
): Promise<boolean> {
  const status = await runner(['status', '--porcelain'], { cwd: input.repoPath })
  if (status.code !== 0) {
    throw new HarnessError('runtime', `git status failed: ${status.stderr.trim()}`)
  }
  if (!status.stdout.trim()) return false
  const added = await runner(['add', '-A'], { cwd: input.repoPath })
  if (added.code !== 0) {
    throw new HarnessError('runtime', `git add in baseline failed: ${added.stderr.trim()}`)
  }
  const commit = await runner(['commit', '-m', input.message], { cwd: input.repoPath })
  if (commit.code !== 0) {
    throw new HarnessError(
      'runtime',
      `git commit in baseline failed: ${commit.stderr.trim() || commit.stdout.trim()}`,
    )
  }
  return true
}

/**
 * 丢弃基线工作区的未提交改动（用户点「丢弃基线改动并合并」）。
 *
 * 只处理**已跟踪**文件（含暂存区）；未跟踪的新文件不删 —— 那可能是用户刚要的东西，
 * 自动删除代价太大。没有已跟踪改动 → 返回 `false`（未跟踪文件挡路时要用户自己清理）。
 */
export async function discardBaselineChanges(
  runner: GitRunner,
  input: { repoPath: string },
): Promise<boolean> {
  const status = await runner(['status', '--porcelain'], { cwd: input.repoPath })
  if (status.code !== 0) {
    throw new HarnessError('runtime', `git status failed: ${status.stderr.trim()}`)
  }
  const tracked = status.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('??'))
  if (tracked.length === 0) return false
  const restored = await runner(['restore', '--source=HEAD', '--staged', '--worktree', '--', '.'], {
    cwd: input.repoPath,
  })
  if (restored.code !== 0) {
    throw new HarnessError('runtime', `git restore in baseline failed: ${restored.stderr.trim()}`)
  }
  return true
}

function mergeFailureDetail(result: { stdout: string; stderr: string; code: number }): string {
  return result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`
}

/**
 * merge 失败后判定是否为内容冲突：返回冲突文件；`undefined` = 不是冲突。
 *
 * `MERGE_HEAD` 是 git 写下的「待提交合并」证据，unmerged 条目是「哪些文件未解决」。
 * 两者都没有就说明 merge 根本没开始（工作区脏 / ref 不对），不是冲突。
 */
async function conflictOutcome(runner: GitRunner, cwd: string): Promise<string[] | undefined> {
  const files = await unmergedFiles(runner, cwd)
  if (files.length > 0) return files
  const pending = await runner(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd })
  // 二进制 / modify-delete 之类偶有 MERGE_HEAD 存在却列不出文件，仍按冲突处理。
  return pending.code === 0 ? [] : undefined
}

async function unmergedFiles(runner: GitRunner, cwd: string): Promise<string[]> {
  const result = await runner(['diff', '--name-only', '--diff-filter=U', '-z'], { cwd })
  if (result.code !== 0) throw new HarnessError('runtime', `读取冲突清单失败：${result.stderr}`)
  return result.stdout.split('\0').filter(Boolean)
}

async function stageTextRepairs(runner: GitRunner, cwd: string, files: string[]): Promise<string | undefined> {
  for (const file of files) {
    const path = join(cwd, file)
    const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    if (!stat?.isFile()) return `${file} 已删除或不是普通文件，需要确认是否保留。`
    const stages = await runner(['--literal-pathspecs', 'ls-files', '-u', '-z', '--', file], { cwd })
    if (stages.code !== 0) throw new HarnessError('runtime', `读取冲突索引失败：${stages.stderr}`)
    const sides = stages.stdout.split('\0').filter(entry => /^100(?:644|755) [a-f0-9]+ [23]\t/.test(entry))
    if (sides.length !== 2) return `${file} 涉及删除或文件类型变化，需要确认取舍。`
    const original = await runner(['cat-file', 'blob', `AUTO_MERGE:${file}`], { cwd })
    if (original.code !== 0 || original.stdout.includes('\0') || !/^<<<<<<< .*\n[\s\S]*^=======\r?$[\s\S]*^>>>>>>> /m.test(original.stdout)) {
      return `${file} 无法从原始合并快照确认是带标记的文本冲突。`
    }
    const text = await readFile(path, 'utf8')
    if (!text.trim() || text.includes('\0')) return `${file} 为空或包含二进制内容，需要确认取舍。`
    if (/^[ \t]*(?:<{7,}|={7,}|>{7,}|\|{7,})(?:\s|$)/m.test(text)) return `${file} 仍有冲突标记。`
  }
  const added = await runner(['--literal-pathspecs', 'add', '--', ...files], { cwd })
  if (added.code !== 0) throw new HarnessError('runtime', `暂存冲突修复失败：${added.stderr.trim()}`)
}

/**
 * 远端 `<origin>/<base>` 上有、本地 `<base>` 还没有的提交数。
 *
 * 只 fetch 更新 `origin/<base>` 追踪引用，不改本地 base、工作区或任务 worktree。
 * 2026-12-21 定案：远端未拉取提交不替用户拉取/合并，只检测并暴露给用户自行处理。
 * 仓库没有 origin 返回 0；fetch / rev-list 失败直接抛错，不伪装成 0。
 */
export async function countRemoteUnpulled(
  runner: GitRunner,
  input: { repoPath: string; baseBranch: string },
): Promise<number> {
  const remotes = await runner(['remote'], { cwd: input.repoPath })
  if (remotes.code !== 0) {
    throw new HarnessError('runtime', `git remote failed: ${remotes.stderr.trim()}`)
  }
  const hasOrigin = remotes.stdout.split('\n').some((name) => name.trim() === 'origin')
  if (!hasOrigin) return 0

  const fetched = await runner(['fetch', 'origin', input.baseBranch], { cwd: input.repoPath })
  if (fetched.code !== 0) {
    throw new HarnessError(
      'runtime',
      `git fetch origin ${input.baseBranch} failed: ${fetched.stderr.trim() || fetched.stdout.trim()}`,
    )
  }
  const ahead = await runner(
    ['rev-list', '--count', `${input.baseBranch}..origin/${input.baseBranch}`],
    { cwd: input.repoPath },
  )
  if (ahead.code !== 0) {
    throw new HarnessError(
      'runtime',
      `git rev-list ${input.baseBranch}..origin/${input.baseBranch} failed: ${ahead.stderr.trim() || ahead.stdout.trim()}`,
    )
  }
  const count = Number.parseInt(ahead.stdout.trim(), 10)
  return Number.isFinite(count) && count > 0 ? count : 0
}

/**
 * 把基线合入任务 worktree 的结果。
 *
 * `worktree-dirty` = **任务 worktree 自己**有未提交 / 未跟踪改动（工人产出的素材、
 * `.DS_Store` 被系统改写等），git 拒绝合并 —— 不是内容冲突，也不是基线脏。
 * 上层先 `commitWorktree` 落盘再重试即可；以前这种情况直接抛错，用户只看到
 * 「操作失败：git merge origin/main into worktree failed」。
 *
 * `remoteUnpulled` 只在远端有未拉取提交（>0）时出现，调用方据此提醒用户自行处理。
 */
export type MergeBaseResult = (
  | Exclude<MergeProbe, { status: 'blocked' }>
  | { status: 'worktree-dirty'; files: string[]; detail: string }
) & { remoteUnpulled?: number; reason?: string }

/**
 * 把本地基线合入任务 worktree。
 *
 * 最终合并（`probeMerge` / `commitMerge`）合进的是**本地** `baseBranch`，所以对齐
 * 也只合本地 `baseBranch`。以前在本地与远端分叉时会改合 `origin/<baseBranch>`，
 * 漏掉本地基线独有的提交，最终探针永远冲突、工人拿不到可修的冲突（2026-12-21 修）。
 *
 * 远端有未拉取提交时只 fetch 检测并在结果里带 `remoteUnpulled`，不自动把远端提交
 * 合进来 —— 由上层提示用户自行处理。fetch 失败直接抛错，不伪装成本地回退。
 * 冲突时绝不 abort：工人要在原 worktree 里看到并解决冲突。
 */
export async function mergeBaseIntoWorktree(
  runner: GitRunner,
  input: { repoPath: string; worktree: string; baseBranch: string; repairedFiles?: readonly string[] },
): Promise<MergeBaseResult> {
  const unpulled = await countRemoteUnpulled(runner, {
    repoPath: input.repoPath,
    baseBranch: input.baseBranch,
  })
  const remote = unpulled > 0 ? { remoteUnpulled: unpulled } : {}

  const existingMerge = await runner(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], {
    cwd: input.worktree,
  })
  if (existingMerge.code === 0) {
    let files = await unmergedFiles(runner, input.worktree)
    const repaired = input.repairedFiles
    if (repaired && files.length) {
      const extra = files.find(file => !repaired.includes(file))
      const reason = extra ? `${extra} 不在本轮冲突清单内。` : await stageTextRepairs(runner, input.worktree, files)
      if (reason) return { status: 'conflict', files, reason, ...remote }
      files = await unmergedFiles(runner, input.worktree)
    }
    return files.length > 0
      ? { status: 'conflict', files, ...remote }
      : { status: 'clean', ...remote }
  }

  const baseRef = input.baseBranch
  const merged = await runner(['merge', '--no-ff', '--no-commit', baseRef], {
    cwd: input.worktree,
  })
  if (merged.code === 0) {
    const pending = await runner(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], {
      cwd: input.worktree,
    })
    return pending.code === 0
      ? { status: 'clean', ...remote }
      : { status: 'up-to-date', ...remote }
  }

  const files = await unmergedFiles(runner, input.worktree)
  const pending = await runner(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], {
    cwd: input.worktree,
  })
  if (pending.code === 0 && files.length > 0) return { status: 'conflict', files, ...remote }
  // 退出码非 0 也不等于冲突：worktree 有未提交 / 未跟踪改动时 git 同样拒绝合并
  // （"Your local changes would be overwritten"），既没写 MERGE_HEAD 也没有
  // unmerged 条目。区分出来交给上层落盘重试，而不是抛成「操作失败」。
  const dirty = await dirtyFiles(runner, input.worktree)
  if (dirty.length > 0) {
    return {
      status: 'worktree-dirty',
      files: dirty,
      detail: mergeFailureDetail(merged),
      ...remote,
    }
  }
  throw new HarnessError(
    'runtime',
    `git merge ${baseRef} into worktree failed: ${mergeFailureDetail(merged)}`,
  )
}

export type MergeCommitResult =
  | { status: 'merged' }
  /** 合并命令成功但 HEAD 没动 —— 分支已在 base 里，不是「刚合完」 */
  | { status: 'up-to-date' }
  | { status: 'conflict'; files: string[] }
  /** 同 `MergeProbe`：基线工作区有未提交改动，合并被 git 拒绝（不是冲突） */
  | { status: 'blocked'; files: string[]; detail: string }

/**
 * 原子合并：`git merge --no-ff -m <message> <branch>`。
 *
 * 不再依赖 `probeMerge` 留下的暂存区（预演已 abort），自己完成整笔合并。
 * 冲突不抛错 —— 并发下「预演时干净、提交时冲突」是正常竞态，交给上层打回工人。
 * 「基线工作区有未提交改动」返回 `blocked`，由用户选择提交还是丢弃后重试。
 *
 * up-to-date 与「真的合了」必须分开：`git merge` 在无东西可合时同样退出 0。
 * 用合并前后 `HEAD` 是否变化来判断，不解析 git 的本地化输出。
 */
export async function commitMerge(
  runner: GitRunner,
  input: { repoPath: string; branch: string; message: string },
): Promise<MergeCommitResult> {
  const before = await runner(['rev-parse', 'HEAD'], { cwd: input.repoPath })
  const headBefore = before.code === 0 ? before.stdout.trim() : ''

  const result = await runner(['merge', '--no-ff', '-m', input.message, input.branch], {
    cwd: input.repoPath,
  })
  if (result.code === 0) {
    const after = await runner(['rev-parse', 'HEAD'], { cwd: input.repoPath })
    const headAfter = after.code === 0 ? after.stdout.trim() : ''
    if (headBefore && headAfter && headBefore === headAfter) return { status: 'up-to-date' }
    return { status: 'merged' }
  }

  const outcome = await conflictOutcome(runner, input.repoPath)
  await runner(['merge', '--abort'], { cwd: input.repoPath })
  if (outcome) return { status: 'conflict', files: outcome }
  const dirty = await dirtyFiles(runner, input.repoPath)
  if (dirty.length > 0) {
    return { status: 'blocked', files: dirty, detail: mergeFailureDetail(result) }
  }
  // 同 `probeMerge`：ref 不对之类不是冲突，不能伪装成冲突。
  throw new HarnessError(
    'runtime',
    `git merge ${input.branch} refused (not a conflict): ${mergeFailureDetail(result)}`,
  )
}

export async function abortMerge(runner: GitRunner, input: { repoPath: string }): Promise<void> {
  await runner(['merge', '--abort'], { cwd: input.repoPath })
}

/**
 * worktree 相对 HEAD 的变更文件（供门禁 `git_diff` 判定）。
 *
 * `--ignored=matching` 让被 `.gitignore` 隐藏的文件也进列表 —— 否则工人改
 * `.gitignore` 内的文件（`.env`、`*.local` 等）对门禁完全不可见。
 * 目录型忽略项（`!! node_modules/`）带尾斜杠，会被过滤掉，避免一个依赖目录
 * 淹掉整个列表。
 */
export async function listChangedFiles(
  runner: GitRunner,
  worktree: string,
): Promise<string[]> {
  const status = await runner(['status', '--porcelain', '--ignored=matching'], {
    cwd: worktree,
  })
  if (status.code !== 0) return []
  return status.stdout
    .split('\n')
    .map((line) => line.slice(3).trim())
    .filter(Boolean)
    .filter((line) => !line.endsWith('/'))
    .map((line) => {
      const arrow = line.indexOf(' -> ')
      return arrow >= 0 ? line.slice(arrow + 4) : line
    })
}

/**
 * 单文件改动统计（`git diff --numstat` 的一行）。
 *
 * 播报里的 `+N −M` 只从这里来，**不由模型生成** —— 模型数不准行数，
 * 而用户拿这两个数字判断「这次改动有多大」，错一个数量级就失去意义。
 */
export interface FileChangeStat {
  /** worktree 相对路径（`/` 分隔） */
  path: string
  insertions: number
  deletions: number
  /** 二进制文件：numstat 报 `-`，行数无意义 */
  binary: boolean
}

/** 把 `git` 输出的路径统一成 `/` 分隔并去掉包裹引号 */
function normalizeGitPath(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^"(.*)"$/, '$1')
}

/** 解析一行 `numstat`；格式不合法返回 `undefined`（宁缺不错） */
function parseNumstatLine(line: string): FileChangeStat | undefined {
  const trimmed = line.replace(/\r$/, '')
  if (!trimmed.trim()) return undefined
  const firstTab = trimmed.indexOf('\t')
  const secondTab = trimmed.indexOf('\t', firstTab + 1)
  if (firstTab < 0 || secondTab < 0) return undefined
  const rawInsertions = trimmed.slice(0, firstTab)
  const rawDeletions = trimmed.slice(firstTab + 1, secondTab)
  const path = normalizeGitPath(trimmed.slice(secondTab + 1))
  if (!path) return undefined
  const binary = rawInsertions === '-' || rawDeletions === '-'
  return {
    path,
    insertions: binary ? 0 : Number.parseInt(rawInsertions, 10) || 0,
    deletions: binary ? 0 : Number.parseInt(rawDeletions, 10) || 0,
    binary,
  }
}

/** 未跟踪文件的行数（`git diff` 看不到它们，按「全是新增」折算） */
function countFileLines(absolutePath: string): number {
  try {
    const content = readFileSync(absolutePath, 'utf8')
    if (content === '') return 0
    const lines = content.split('\n')
    // 末尾换行不算一行
    if (lines[lines.length - 1] === '') lines.pop()
    return lines.length
  } catch {
    // 目录 / 无权限 / 二进制 → 不猜，记 0
    return 0
  }
}

/**
 * worktree 相对 HEAD 的逐文件改动统计（播报「本轮修改」的数据源）。
 *
 * 两块拼起来：`diff --numstat HEAD` 覆盖已跟踪文件（含已暂存），
 * `status --porcelain` 的 `??` 覆盖工人本轮新建、git 还不认识的文件。
 * `--no-renames`：改名在 numstat 里是 `a => b`，解析歧义大；记成两条更稳。
 *
 * 任何一步失败都降级成「少几行」而不是抛错 —— 播报排版不该拖垮任务。
 */
export async function diffNumstat(
  runner: GitRunner,
  worktree: string,
): Promise<FileChangeStat[]> {
  const stats = new Map<string, FileChangeStat>()

  const diff = await runner(['diff', '--numstat', '--no-renames', 'HEAD'], { cwd: worktree })
  if (diff.code === 0) {
    for (const line of diff.stdout.split('\n')) {
      const parsed = parseNumstatLine(line)
      if (parsed) stats.set(parsed.path, parsed)
    }
  }

  const status = await runner(['status', '--porcelain', '--untracked-files=all'], { cwd: worktree })
  if (status.code === 0) {
    for (const line of status.stdout.split('\n')) {
      if (!line.startsWith('?? ')) continue
      const path = normalizeGitPath(line.slice(3))
      if (!path || path.endsWith('/') || stats.has(path)) continue
      stats.set(path, {
        path,
        insertions: countFileLines(join(worktree, path)),
        deletions: 0,
        binary: false,
      })
    }
  }

  return [...stats.values()].sort((a, b) => a.path.localeCompare(b.path))
}

/**
 * worktree 相对**某棵快照树**的逐文件改动统计（播报卡「本轮修改」的数据源）。
 *
 * 与 `diffNumstat` 的区别是基准：那个相对 HEAD、是任务累计；这里相对开工前快照的树，
 * 只含「这一棒新产生的改动」，前几棒的结果不会再被重复列出来。
 *
 * 做法：临时 `GIT_INDEX_FILE` 从快照树起、`add -A` 把当前工作区写成树，再两棵树比。
 * 工作区里新出现的未跟踪文件也在树里，不需要另算行数；真实 index 与工作区不受影响。
 */
export async function diffNumstatSince(
  runner: GitRunner,
  input: { worktree: string; baseTreeOid: string },
): Promise<FileChangeStat[]> {
  const indexFile = join(tmpdir(), `superagent-diff-${randomUUID()}.index`)
  const env = { GIT_INDEX_FILE: indexFile }
  try {
    const readTree = await runner(['read-tree', input.baseTreeOid], { cwd: input.worktree, env })
    if (readTree.code !== 0) {
      throw new HarnessError('runtime', `git read-tree failed: ${readTree.stderr.trim()}`)
    }
    const staged = await runner(['add', '-A'], { cwd: input.worktree, env })
    if (staged.code !== 0) {
      throw new HarnessError('runtime', `git add -A (round diff) failed: ${staged.stderr.trim()}`)
    }
    const writeTree = await runner(['write-tree'], { cwd: input.worktree, env })
    if (writeTree.code !== 0 || !writeTree.stdout.trim()) {
      throw new HarnessError('runtime', `git write-tree failed: ${writeTree.stderr.trim()}`)
    }
    const diff = await runner(
      ['diff', '--numstat', '--no-renames', input.baseTreeOid, writeTree.stdout.trim()],
      { cwd: input.worktree },
    )
    if (diff.code !== 0) {
      throw new HarnessError('runtime', `git diff --numstat failed: ${diff.stderr.trim()}`)
    }
    return diff.stdout
      .split('\n')
      .map(parseNumstatLine)
      .filter((stat): stat is FileChangeStat => stat !== undefined)
      .sort((a, b) => a.path.localeCompare(b.path))
  } finally {
    await rm(indexFile, { force: true }).catch(() => undefined)
  }
}

export interface GitPortLike {
  createWorktree(projectId: string, taskId: string, baseBranch: string): Promise<string>
  commitWorktree(projectId: string, taskId: string, message: string, options?: { deferPendingMerge: boolean }): Promise<boolean>
  mergeBaseIntoWorktree(
    projectId: string,
    taskId: string,
    baseBranch: string,
    repairedFiles?: readonly string[],
  ): Promise<MergeBaseResult>
  /** 远端 base 上本地还没拉取的提交数（只 fetch 探测，不合并）；无 origin 返回 0 */
  remoteUnpulledCount(projectId: string, baseBranch: string): Promise<number>
  probeMerge(projectId: string, taskId: string): Promise<MergeProbe>
  /** `message` 缺省退化为 `Merge task/<taskId>`（测试 / 旧调用方） */
  commitMerge(
    projectId: string,
    taskId: string,
    message?: string,
  ): Promise<MergeCommitResult>
  /** 提交基线工作区的未提交改动；已经干净返回 false */
  commitBaselineChanges(projectId: string, message: string): Promise<boolean>
  /** 丢弃基线工作区的未提交改动（仅已跟踪文件）；已经干净返回 false */
  discardBaselineChanges(projectId: string): Promise<boolean>
  abortMerge(projectId: string): Promise<void>
  removeWorktree(projectId: string, taskId: string): Promise<void>
  /** 仓库里所有 `task/*` 分支（孤儿分支清扫用） */
  listTaskBranches(projectId: string): Promise<TaskBranchInfo[]>
  /** 删 `task/<taskId>` 分支；删不掉返回 false，不抛 */
  deleteTaskBranch(projectId: string, taskId: string): Promise<boolean>
  /**
   * 本棒开始前的工作区快照（临时 index，不动工作区与当前 index）。
   *
   * 落盘在 worktree 的 gitdir 下，供 `/stop`、`/force-settle` 在**会话侧拿不到
   * 回退点**时仍能确定地回退文件。失败抛错，由调用方决定是否降级。
   */
  snapshotWorktree(projectId: string, taskId: string): Promise<WorktreeSnapshot>
  /**
   * 相对本棒开工快照树的逐文件改动（播报卡「本轮修改」）。
   *
   * 与 `diffNumstat`（相对 HEAD、任务累计）不同，这里只含本棒的增量。
   */
  diffSinceSnapshot(
    projectId: string,
    taskId: string,
    baseTreeOid: string,
  ): Promise<FileChangeStat[]>
  /** 还原最近一次快照（成功即消费）；没有快照返回 `no-snapshot` */
  restoreRoundSnapshot(projectId: string, taskId: string): Promise<SnapshotRestoreResult>
  /**
   * 还原**指定**快照（`flow_effects` 里记下的那一棒）。
   *
   * 偏离重开（`RESTART`）用：fork 出新会话之后，把工作区退回**被判偏离那一棒**
   * 开始前的样子，而不是「最近一次」——同一 inbound 内多棒时两者可能不是同一份。
   */
  restoreSnapshotFrom(
    projectId: string,
    taskId: string,
    snapshot: WorktreeSnapshot,
  ): Promise<{ removedFiles: string[] }>
  /** 丢弃本棒快照，不做任何还原 */
  clearRoundSnapshot(projectId: string, taskId: string): Promise<void>
}

export interface GitPortOptions {
  runner: GitRunner
  dataRoot: string
  /** 任务 → 被接管仓库路径 */
  repoPathFor: (projectId: string) => string
  /** 删 worktree 前回收占用进程；默认真实现，测试可注入 */
  reap?: (dir: string) => Promise<number[]>
}

/** 生产实现：把上面几个函数接成 `GitPort` */
export function createGitPort(options: GitPortOptions): GitPortLike {
  const { runner, dataRoot } = options
  const wt = (projectId: string, taskId: string): string => worktreePath(dataRoot, projectId, taskId)

  return {
    async createWorktree(projectId, taskId, baseBranch) {
      return addWorktree(runner, {
        repoPath: options.repoPathFor(projectId),
        worktree: wt(projectId, taskId),
        baseBranch,
        taskId,
      })
    },
    commitWorktree(projectId, taskId, message, commitOptions) {
      return commitWorktree(runner, { worktree: wt(projectId, taskId), message, ...commitOptions })
    },
    mergeBaseIntoWorktree(projectId, taskId, baseBranch, repairedFiles) {
      return mergeBaseIntoWorktree(runner, {
        repoPath: options.repoPathFor(projectId),
        worktree: wt(projectId, taskId),
        baseBranch,
        ...(repairedFiles ? { repairedFiles } : {}),
      })
    },
    remoteUnpulledCount(projectId, baseBranch) {
      return countRemoteUnpulled(runner, {
        repoPath: options.repoPathFor(projectId),
        baseBranch,
      })
    },
    probeMerge(projectId, taskId) {
      return probeMerge(runner, {
        repoPath: options.repoPathFor(projectId),
        branch: taskBranch(taskId),
      })
    },
    commitMerge(projectId, taskId, message) {
      return commitMerge(runner, {
        repoPath: options.repoPathFor(projectId),
        branch: taskBranch(taskId),
        message: message ?? `Merge ${taskBranch(taskId)}`,
      })
    },
    commitBaselineChanges(projectId, message) {
      return commitBaselineChanges(runner, { repoPath: options.repoPathFor(projectId), message })
    },
    discardBaselineChanges(projectId) {
      return discardBaselineChanges(runner, { repoPath: options.repoPathFor(projectId) })
    },
    abortMerge(projectId) {
      return abortMerge(runner, { repoPath: options.repoPathFor(projectId) })
    },
    removeWorktree(projectId, taskId) {
      return removeWorktree(runner, {
        repoPath: options.repoPathFor(projectId),
        worktree: wt(projectId, taskId),
        taskId,
        reap: options.reap ?? reapProcessesUnder,
      })
    },
    listTaskBranches(projectId) {
      return listTaskBranches(runner, { repoPath: options.repoPathFor(projectId) })
    },
    deleteTaskBranch(projectId, taskId) {
      return deleteTaskBranch(runner, { repoPath: options.repoPathFor(projectId), taskId })
    },
    async snapshotWorktree(projectId, taskId) {
      const worktree = wt(projectId, taskId)
      const snapshot = await createWorktreeSnapshot(runner, { worktree })
      // **必须落盘**：`restoreRoundSnapshot` 读的是 gitdir 下的文件，只把快照对象
      // 交给调用方而不写文件，回退永远是 `no-snapshot`（2026-12-08 实测断线）。
      await saveRoundSnapshot(runner, { worktree, snapshot })
      return snapshot
    },
    diffSinceSnapshot(projectId, taskId, baseTreeOid) {
      return diffNumstatSince(runner, { worktree: wt(projectId, taskId), baseTreeOid })
    },
    restoreRoundSnapshot(projectId, taskId) {
      return restoreLatestSnapshot(runner, { worktree: wt(projectId, taskId) })
    },
    async restoreSnapshotFrom(projectId, taskId, snapshot) {
      const worktree = wt(projectId, taskId)
      const result = await restoreWorktreeSnapshot(runner, { worktree, snapshot })
      // 落盘记录可能比这份新：不清掉的话，下一次 `/stop` 会拿它再还原一次
      await clearRoundSnapshot(runner, { worktree })
      return result
    },
    clearRoundSnapshot(projectId, taskId) {
      return clearRoundSnapshot(runner, { worktree: wt(projectId, taskId) })
    },
  }
}

// ---------------------------------------------------------------------------
// 仓库可用性校验（建项目 / 改项目时硬校验）
// ---------------------------------------------------------------------------

/** 仓库不可用的具体原因（面板据此给修复命令） */
export type RepoProblem =
  | 'git-missing'
  | 'path-missing'
  | 'not-a-repo'
  | 'nested-repo'
  | 'no-base-branch'

export interface RepoCheckResult {
  ok: boolean
  problem?: RepoProblem
  /** 给人看的一句话；`ok` 时省略 */
  message?: string
  /** 可直接复制执行的修复命令；`git-missing` / `path-missing` 为空数组 */
  fix?: string[]
}

/** 路径比较：绝对化 + Windows 大小写不敏感 + 去掉尾分隔符 */
function samePath(a: string, b: string): boolean {
  const norm = (value: string): string => {
    const abs = resolve(value).replace(/[\\/]+$/, '')
    return process.platform === 'win32' ? abs.toLowerCase() : abs
  }
  return norm(a) === norm(b)
}

/** 把目录变成可用仓库的四条命令（在任意目录可复制粘贴执行） */
function initFix(repoPath: string, baseBranch: string): string[] {
  const at = `git -C "${repoPath}"`
  return [
    `${at} init`,
    `${at} add -A`,
    `${at} commit -m "init"`,
    `${at} branch -M ${baseBranch}`,
  ]
}

/**
 * 判定一个路径能否作为项目仓库：git 可用 / 目录存在 / 自己是仓库根 /
 * `baseBranch` 能解析成一个提交。
 *
 * 为什么要 `toplevel == repoPath`：git 命令一律以 `cwd = repoPath` 执行，
 * 若该目录只是**另一个仓库的子目录**，命令照样成功，但 worktree 与提交会落到
 * 外层仓库里 —— 静默污染别人的仓库。这种「能跑但不能用」必须在这里拒掉。
 */
export async function checkRepoReady(
  runner: GitRunner,
  input: { repoPath: string; baseBranch: string; probeCwd?: string },
): Promise<RepoCheckResult> {
  const repoPath = input.repoPath.trim()
  const baseBranch = input.baseBranch.trim()

  // probeCwd 得是**确定存在**的目录（repoPath 可能不存在，用它探不到 git 是否安装）
  const version = await runner(['--version'], { cwd: input.probeCwd ?? process.cwd() })
  if (version.code !== 0) {
    return {
      ok: false,
      problem: 'git-missing',
      message: '找不到可用的 git（`git --version` 执行失败），本系统的任务隔离依赖 git',
      fix: [],
    }
  }

  if (!existsSync(repoPath)) {
    return {
      ok: false,
      problem: 'path-missing',
      message: `仓库路径不存在：${repoPath}`,
      fix: [],
    }
  }

  const toplevel = await runner(['rev-parse', '--show-toplevel'], { cwd: repoPath })
  if (toplevel.code !== 0) {
    return {
      ok: false,
      problem: 'not-a-repo',
      message: `不是 git 仓库：${repoPath}`,
      fix: initFix(repoPath, baseBranch),
    }
  }

  const root = toplevel.stdout.trim()
  if (root && !samePath(root, repoPath)) {
    return {
      ok: false,
      problem: 'nested-repo',
      message: `该目录在另一个 git 仓库内（外层仓库：${root}），任务 worktree 会落进外层仓库`,
      fix: initFix(repoPath, baseBranch),
    }
  }

  const base = await runner(['rev-parse', '--verify', '--quiet', `${baseBranch}^{commit}`], {
    cwd: repoPath,
  })
  if (base.code !== 0) {
    const head = await runner(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: repoPath })
    if (head.code !== 0) {
      return {
        ok: false,
        problem: 'no-base-branch',
        message: `仓库还没有任何提交，无法从 ${baseBranch} 切出任务分支`,
        fix: initFix(repoPath, baseBranch),
      }
    }
    return {
      ok: false,
      problem: 'no-base-branch',
      message: `分支 ${baseBranch} 不存在`,
      fix: [`git -C "${repoPath}" branch --list`, `git -C "${repoPath}" branch ${baseBranch}`],
    }
  }

  return { ok: true }
}

// ---------------------------------------------------------------------------
// 仓库探测与初始化（面板「仓库路径」一栏：路径选完才给分支下拉）
// ---------------------------------------------------------------------------

/** 面板仓库路径一栏需要的全部信息（一次调用拿全，避免前端连打几条 git 命令） */
export interface RepoInspection {
  path: string
  /** 目录本身存在 */
  exists: boolean
  /** `git --version` 可用 */
  gitAvailable: boolean
  /** 处于某个 git 仓库内（任意层级） */
  isGit: boolean
  /** 是该仓库的根（工作区/任务 worktree 必须落在这里） */
  isRoot: boolean
  /** 在别的仓库内部时的外层仓库根 */
  outerRoot?: string
  /** 已有任何提交 */
  hasCommit: boolean
  /** 本地分支名 */
  branches: string[]
  /** 建议的 base 分支：当前分支 → origin/HEAD → main/master → 第一个分支；无提交时为空串 */
  defaultBranch: string
}

/**
 * 选仓库默认分支：先看 HEAD 指谁，再看 `origin/HEAD`，最后退到约定名。
 * 全都不匹配（比如 detached HEAD 且只有怪异分支名）时取第一个。
 */
async function pickDefaultBranch(
  runner: GitRunner,
  cwd: string,
  branches: string[],
): Promise<string> {
  const current = await runner(['symbolic-ref', '--short', '-q', 'HEAD'], { cwd })
  const currentName = current.code === 0 ? current.stdout.trim() : ''
  if (currentName && branches.includes(currentName)) return currentName

  const remoteHead = await runner(['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD'], {
    cwd,
  })
  const remoteName =
    remoteHead.code === 0 ? remoteHead.stdout.trim().replace(/^origin\//, '') : ''
  if (remoteName && branches.includes(remoteName)) return remoteName

  for (const preferred of ['main', 'master']) {
    if (branches.includes(preferred)) return preferred
  }
  return branches[0] ?? ''
}

/** 只读探测：是否为仓库根、有哪些分支、建议的 base 分支 */
export async function inspectRepo(
  runner: GitRunner,
  input: { path: string; probeCwd?: string },
): Promise<RepoInspection> {
  const target = input.path.trim()
  const base: RepoInspection = {
    path: target,
    exists: false,
    gitAvailable: false,
    isGit: false,
    isRoot: false,
    hasCommit: false,
    branches: [],
    defaultBranch: '',
  }
  if (!target) return base

  base.exists = existsSync(target)
  const version = await runner(['--version'], { cwd: input.probeCwd ?? process.cwd() })
  base.gitAvailable = version.code === 0
  if (!base.exists || !base.gitAvailable) return base

  const toplevel = await runner(['rev-parse', '--show-toplevel'], { cwd: target })
  if (toplevel.code !== 0) return base

  base.isGit = true
  const root = toplevel.stdout.trim()
  base.isRoot = samePath(root, target)
  if (!base.isRoot) {
    if (root) base.outerRoot = root
    return base
  }

  const head = await runner(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: target })
  base.hasCommit = head.code === 0
  if (!base.hasCommit) return base

  const refs = await runner(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], {
    cwd: target,
  })
  base.branches = refs.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  base.defaultBranch = await pickDefaultBranch(runner, target, base.branches)
  return base
}

export interface RepoInitResult {
  ok: boolean
  /** 实际执行的步骤（给人看的一行行说明） */
  steps: string[]
  message?: string
  /** 初始化后的状态；失败时省略 */
  inspection?: RepoInspection
}

const BRANCH_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/

/**
 * 把目录变成可用仓库：`git init` → `git add -A` → 初始提交 → 统一分支名。
 *
 * 只在「不是仓库」或「仓库还没有任何提交」时动手；已经可用的仓库原样返回。
 * 提交用 `--allow-empty` 且临时指定 `user.name` / `user.email`，否则空目录、
 * 或者没配过 git 身份的机器上这一步会失败。
 */
export async function initRepo(
  runner: GitRunner,
  input: { path: string; baseBranch?: string; probeCwd?: string },
): Promise<RepoInitResult> {
  const target = input.path.trim()
  if (!target || !isAbsolute(target)) {
    return { ok: false, steps: [], message: '仓库路径必须是绝对路径' }
  }
  if (!existsSync(target)) {
    return { ok: false, steps: [], message: `目录不存在：${target}` }
  }
  const branch = (input.baseBranch ?? '').trim() || 'main'
  if (!BRANCH_NAME_RE.test(branch) || branch.includes('..')) {
    return { ok: false, steps: [], message: `分支名 "${branch}" 不合法` }
  }

  const version = await runner(['--version'], { cwd: input.probeCwd ?? process.cwd() })
  if (version.code !== 0) {
    return { ok: false, steps: [], message: '找不到可用的 git（`git --version` 执行失败）' }
  }

  const steps: string[] = []
  const toplevel = await runner(['rev-parse', '--show-toplevel'], { cwd: target })
  const root = toplevel.code === 0 ? toplevel.stdout.trim() : ''
  if (root && !samePath(root, target)) {
    return {
      ok: false,
      steps,
      message: `该目录在另一个 git 仓库内（外层仓库：${root}），请改选仓库根目录或独立目录`,
    }
  }

  if (root) {
    const head = await runner(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: target })
    if (head.code === 0) {
      // 已可用：不碰分支名，免得把用户现有分支改名
      return {
        ok: true,
        steps,
        inspection: await inspectRepo(runner, { path: target, probeCwd: input.probeCwd }),
      }
    }
  } else {
    const init = await runner(['init'], { cwd: target })
    if (init.code !== 0) {
      return { ok: false, steps, message: `git init 失败：${init.stderr.trim() || '未知错误'}` }
    }
    steps.push('git init')
  }

  const add = await runner(['add', '-A'], { cwd: target })
  if (add.code !== 0) {
    return { ok: false, steps, message: `git add -A 失败：${add.stderr.trim() || '未知错误'}` }
  }
  steps.push('git add -A')

  const commit = await runner(
    [
      '-c',
      'user.name=SuperAgent',
      '-c',
      'user.email=superagent@localhost',
      'commit',
      '--allow-empty',
      '-m',
      'init',
    ],
    { cwd: target },
  )
  if (commit.code !== 0) {
    return { ok: false, steps, message: `git commit 失败：${commit.stderr.trim() || '未知错误'}` }
  }
  steps.push('git commit -m "init"')

  const rename = await runner(['branch', '-M', branch], { cwd: target })
  if (rename.code !== 0) {
    return {
      ok: false,
      steps,
      message: `切到 ${branch} 失败：${rename.stderr.trim() || '未知错误'}`,
    }
  }
  steps.push(`git branch -M ${branch}`)

  return {
    ok: true,
    steps,
    inspection: await inspectRepo(runner, { path: target, probeCwd: input.probeCwd }),
  }
}
