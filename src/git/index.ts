/**
 * git 层：任务分支、worktree、合并预演（docs/framework.md §4.6、orchestration.md §10.4）。
 *
 * 合并一律在本地完成（不走 PR）；这里只处理**任务 worktree 与预演合并**。
 * 所有外部命令经注入的 `GitRunner`，便于测试在临时仓库里真跑。
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'

import { HarnessError } from '../domain/errors.js'

const run = promisify(execFile)

export interface GitResult {
  code: number
  stdout: string
  stderr: string
}

/** 注入点：测试可替换成记录调用的 fake */
export type GitRunner = (args: string[], opts: { cwd: string }) => Promise<GitResult>

export function createGitRunner(): GitRunner {
  return async (args, opts) => {
    try {
      const { stdout, stderr } = await run('git', args, {
        cwd: opts.cwd,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
      })
      return { code: 0, stdout, stderr }
    } catch (error) {
      const err = error as { code?: number; stdout?: string; stderr?: string }
      return {
        code: typeof err.code === 'number' ? err.code : 1,
        stdout: err.stdout ?? '',
        stderr: err.stderr ?? '',
      }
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

/** 删任务 worktree；`<taskId>/raw_turn.db` 在 `data/` 下，不受影响 */
export async function removeWorktree(
  runner: GitRunner,
  input: { repoPath: string; worktree: string },
): Promise<void> {
  const result = await runner(['worktree', 'remove', '--force', input.worktree], {
    cwd: input.repoPath,
  })
  if (result.code !== 0) {
    /*
     * worktree 已经不在（用户手删了 / 上一次结单删过 / 卡片重投）→ 不是失败。
     *
     * 以前这里一律抛错，结果是任务已合并却卡在「结单」这一步：用户再点一次
     * 「批准」，git 回 "is not a working tree"，任务永远关不掉。
     */
    if (!isMissingWorktree(result.stderr)) {
      throw new HarnessError('runtime', `git worktree remove failed: ${result.stderr.trim()}`)
    }
  }
  await runner(['worktree', 'prune'], { cwd: input.repoPath })
}

/** git 报「这个 worktree 不在了」的几种说法（英文 / 中文 locale 都要认） */
function isMissingWorktree(stderr: string): boolean {
  const text = stderr.toLowerCase()
  return (
    text.includes('is not a working tree') ||
    text.includes('not a working tree') ||
    text.includes('no such file or directory') ||
    text.includes('不是有效的工作区') ||
    text.includes('不存在的工作区')
  )
}

/** worktree 内提交全部改动；无改动时返回 false（不是错误） */
export async function commitWorktree(
  runner: GitRunner,
  input: { worktree: string; message: string },
): Promise<boolean> {
  // 必须在 git add 之前检查：add -A 会把冲突标记一并暂存，随后 ls-files -u 就变空了。
  const beforeAdd = await runner(['ls-files', '-u'], { cwd: input.worktree })
  if (beforeAdd.code !== 0) {
    throw new HarnessError('runtime', `git conflict check failed: ${beforeAdd.stderr.trim()}`)
  }
  if (beforeAdd.stdout.trim()) {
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
  if (markerCheck.code !== 0 && markerCheck.code !== 1) {
    throw new HarnessError('runtime', `git conflict check failed: ${markerCheck.stderr.trim()}`)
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
 * 预演合并：`merge --no-ff --no-commit`。
 *
 * 无论干净还是冲突都 `--abort` 收尾：干净也不留暂存区，否则 `MERGE_HEAD` 残留会让
 * 后续 `commitMerge` 把「预演」当成「已完成的合并」，且再探一次会直接失败。
 * 真正的合并由 `commitMerge` 自己原子完成。
 *
 * 退出码 0 **不等于**「有东西可合」：分支已经合过时 git 只说一句
 * "Already up to date" 也返回 0。靠 `MERGE_HEAD` 判断 —— 真正待提交的合并一定会
 * 写下 `MERGE_HEAD`，up-to-date 时不会。这样不依赖 git 的输出语言。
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

  const conflicts = await runner(['diff', '--name-only', '--diff-filter=U'], {
    cwd: input.repoPath,
  })
  const files = conflicts.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  await runner(['merge', '--abort'], { cwd: input.repoPath })
  return { status: 'conflict', files }
}

async function unmergedFiles(runner: GitRunner, cwd: string): Promise<string[]> {
  const result = await runner(['diff', '--name-only', '--diff-filter=U'], { cwd })
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

/**
 * 把基线合入任务 worktree。origin 存在时必须使用 origin/<baseBranch>；
 * 只有仓库确实没有 origin 才使用本地基线。fetch 失败直接抛错，不伪装成本地回退。
 * 冲突时绝不 abort：工人要在原 worktree 里看到并解决冲突。
 */
export async function mergeBaseIntoWorktree(
  runner: GitRunner,
  input: { repoPath: string; worktree: string; baseBranch: string },
): Promise<MergeProbe> {
  const existingMerge = await runner(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], {
    cwd: input.worktree,
  })
  if (existingMerge.code === 0) {
    const files = await unmergedFiles(runner, input.worktree)
    return files.length > 0 ? { status: 'conflict', files } : { status: 'clean' }
  }

  const remotes = await runner(['remote'], { cwd: input.repoPath })
  if (remotes.code !== 0) {
    throw new HarnessError('runtime', `git remote failed: ${remotes.stderr.trim()}`)
  }
  const hasOrigin = remotes.stdout.split('\n').some((name) => name.trim() === 'origin')
  let baseRef = input.baseBranch
  if (hasOrigin) {
    const fetched = await runner(['fetch', 'origin', input.baseBranch], { cwd: input.repoPath })
    if (fetched.code !== 0) {
      throw new HarnessError(
        'runtime',
        `git fetch origin ${input.baseBranch} failed: ${fetched.stderr.trim() || fetched.stdout.trim()}`,
      )
    }
    baseRef = `origin/${input.baseBranch}`
  }

  const merged = await runner(['merge', '--no-ff', '--no-commit', baseRef], {
    cwd: input.worktree,
  })
  if (merged.code === 0) {
    const pending = await runner(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], {
      cwd: input.worktree,
    })
    return pending.code === 0 ? { status: 'clean' } : { status: 'up-to-date' }
  }

  const files = await unmergedFiles(runner, input.worktree)
  const pending = await runner(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], {
    cwd: input.worktree,
  })
  if (pending.code === 0 && files.length > 0) return { status: 'conflict', files }
  throw new HarnessError(
    'runtime',
    `git merge ${baseRef} into worktree failed: ${merged.stderr.trim() || merged.stdout.trim()}`,
  )
}

export type MergeCommitResult =
  | { status: 'merged' }
  /** 合并命令成功但 HEAD 没动 —— 分支已在 base 里，不是「刚合完」 */
  | { status: 'up-to-date' }
  | { status: 'conflict'; files: string[] }

/**
 * 原子合并：`git merge --no-ff -m <message> <branch>`。
 *
 * 不再依赖 `probeMerge` 留下的暂存区（预演已 abort），自己完成整笔合并。
 * 冲突不抛错 —— 并发下「预演时干净、提交时冲突」是正常竞态，交给上层打回工人。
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

  const conflicts = await runner(['diff', '--name-only', '--diff-filter=U'], {
    cwd: input.repoPath,
  })
  const files = conflicts.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  await runner(['merge', '--abort'], { cwd: input.repoPath })
  return { status: 'conflict', files }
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

export interface GitPortLike {
  createWorktree(projectId: string, taskId: string, baseBranch: string): Promise<string>
  commitWorktree(projectId: string, taskId: string, message: string): Promise<boolean>
  mergeBaseIntoWorktree(projectId: string, taskId: string, baseBranch: string): Promise<MergeProbe>
  probeMerge(projectId: string, taskId: string): Promise<MergeProbe>
  commitMerge(projectId: string, taskId: string): Promise<MergeCommitResult>
  abortMerge(projectId: string): Promise<void>
  removeWorktree(projectId: string, taskId: string): Promise<void>
}

export interface GitPortOptions {
  runner: GitRunner
  dataRoot: string
  /** 任务 → 被接管仓库路径 */
  repoPathFor: (projectId: string) => string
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
    commitWorktree(projectId, taskId, message) {
      return commitWorktree(runner, { worktree: wt(projectId, taskId), message })
    },
    mergeBaseIntoWorktree(projectId, taskId, baseBranch) {
      return mergeBaseIntoWorktree(runner, {
        repoPath: options.repoPathFor(projectId),
        worktree: wt(projectId, taskId),
        baseBranch,
      })
    },
    probeMerge(projectId, taskId) {
      return probeMerge(runner, {
        repoPath: options.repoPathFor(projectId),
        branch: taskBranch(taskId),
      })
    },
    commitMerge(projectId, taskId) {
      return commitMerge(runner, {
        repoPath: options.repoPathFor(projectId),
        branch: taskBranch(taskId),
        message: `Merge ${taskBranch(taskId)}`,
      })
    },
    abortMerge(projectId) {
      return abortMerge(runner, { repoPath: options.repoPathFor(projectId) })
    },
    removeWorktree(projectId, taskId) {
      return removeWorktree(runner, {
        repoPath: options.repoPathFor(projectId),
        worktree: wt(projectId, taskId),
      })
    },
  }
}
