import type { GateResultSummary } from './gate.js'
import { remoteUnpulledWarning } from '../domain/baseline.js'
import { isOrchestrationFile } from '../domain/orchestration-files.js'
import { readArtifactsFile, removeArtifactsFile } from './artifacts-file.js'
import {
  readConflictResolutionFile,
  removeConflictResolutionFile,
} from './conflict-resolution.js'
import { readGatesFile, removeGatesFile } from './gates-file.js'
import { readChangesFile, removeChangesFile } from './changes-file.js'
import { removeStatusFile } from './status-file.js'
import { removeServiceFile } from './service-file.js'
import {
  deliverArtifacts,
  deliverRoundArtifacts,
  interruptedWorkerRoundRewindPoint,
  rewindWorkerToEvent,
  settleWithin,
  syncGatesForRound,
  writeBackWorkerSession,
  type InboundDeps,
} from './inbound.js'
import { DEFAULT_WORKER_ROLE, entryAgentOf } from './lifecycle.js'
import { resolveTaskCommitMessage } from './commit-message.js'
import type {
  MergeDecisionInput,
  MergeDecisionResult,
} from './merge-decision.js'
import {
  progressReportFromLimits,
  renderCharterText,
  runWorkerRound,
  type TaskSnapshot,
} from './worker-report.js'

export type SettleMode = 'card' | 'approve' | 'delete' | 'reject'

export interface SettleTaskInput {
  projectId: string
  taskId: string
  /** card = 只发合并卡片；approve = 合并结单；delete / 旧名 reject = 删除任务并清理工作区。 */
  mode: SettleMode
  /** 原始命令、卡片点击或面板请求的稳定来源，供最终决定幂等。 */
  sourceId: string
  operatorId?: string
  /** 仅强制结算入口打开；卡片冲突修复绝不能中止或回退已有产出。 */
  abortWorker?: boolean
  rewindLatestWorker?: boolean
  /** 卡片预演已知的冲突文件，仅用于修复提示。 */
  conflictFiles?: readonly string[]
}

export interface SettleTaskResult {
  /**
   * blocked = 基线工作区有未提交改动，git 拒绝合并；已发「提交 / 丢弃基线」卡。
   * 与 failed 分开：这不是错误，用户点一下卡就能继续。
   */
  status: 'card' | 'merged' | 'deleted' | 'rejected' | 'blocked' | 'failed'
  message: string
  decision?: MergeDecisionResult
}

export type SettleTaskDeps = Pick<
  InboundDeps,
  | 'runtime'
  | 'memory'
  | 'transcript'
  | 'git'
  | 'listChangedFiles'
  | 'notify'
  | 'director'
  | 'loadSnapshot'
  | 'progress'
  | 'worktreePathFor'
  | 'commitOps'
  | 'runGate'
  | 'baseBranchFor'
  | 'toolsFor'
  | 'roleBlockFor'
  | 'deliverArtifacts'
  | 'diffStat'
  | 'limits'
> & {
  /**
   * 最终决定仍走 merge-decision 的权限、effect 幂等和结单清理。
   * 装配层注入不自动发起冲突结算的版本，避免 direct 模式递归。
   */
  decide(input: MergeDecisionInput): Promise<MergeDecisionResult>
}

function failed(message: string): SettleTaskResult {
  return { status: 'failed', message }
}

function blocked(message: string): SettleTaskResult {
  return { status: 'blocked', message }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 中止最多等多久：与 `/stop` 同源。
 *
 * `abort` RPC 没有取消接口，会话僵死时可能永不返回；等不到就继续结算，
 * 否则用户看到的是「发了 /force-settle 毫无反应」（2026-12-06 实机）。
 */
const SETTLE_ABORT_TIMEOUT_MS = 15_000

/** 回退失败时的合并卡提醒：不回退会留下半成品，用户要自己确认或打回清理。 */
export const REWIND_FAILED_NOTICE =
  '未能回退被中止轮的改动，可能项目里会留存本次工人改到一半的半成品，请合并前确认，或打回后让工人清理。'

/** 每个出口都留痕：成功路径原先零日志，出事后无从归因。 */
function logSettle(
  input: SettleTaskInput,
  result: SettleTaskResult,
  elapsedMs: number,
): void {
  const line =
    `[settle] project=${input.projectId} task=${input.taskId} mode=${input.mode} ` +
    `status=${result.status} elapsedMs=${elapsedMs}`
  if (result.status === 'failed') console.warn(`${line} message=${result.message}`)
  else console.log(line)
}

function repairPrompt(files: readonly string[]): string {
  return [
    '当前任务 worktree 正在合入最新基线，合并冲突必须在这一轮内解决。',
    `冲突文件：${files.join('、') || '请用 git status 查看'}。`,
    '请保留任务已有产出与基线新改动，逐个解决冲突并完成必要的代码调整。',
    '只修改冲突内容并验证结果，暂存和提交由编排层负责。不要执行 git add、commit 或中止合并，不要回退任务成果，不要扩大任务范围。无法确定取舍时保留冲突标记并说明原因。',
    '请重新生成或更新 gates.json，并在 conflict-resolution.md 说明冲突取舍。',
    '完成后给出解决摘要；编排层会重新读取 gates.json、执行门禁并提交。',
  ].join('\n')
}

function repairRole(snapshot: TaskSnapshot): string {
  return (
    snapshot.charter.current_agent ||
    entryAgentOf(snapshot.workflow) ||
    DEFAULT_WORKER_ROLE
  )
}

async function runRepairRound(
  deps: SettleTaskDeps,
  input: SettleTaskInput,
  snapshot: TaskSnapshot,
  files: readonly string[],
): Promise<SettleTaskResult | undefined> {
  const worktreePath = deps.worktreePathFor(input.projectId, input.taskId)
  const toAgent = repairRole(snapshot)
  const role = snapshot.workflow.find((item) => item.role === toAgent)
  // 修复轮同样是工人会话，恒取 `worker` 角色块，避免自定义角色与系统角色重名串台
  const roleBlock = deps.roleBlockFor('worker')
  const tools = deps.toolsFor(input.projectId, 'worker')
  // 修复轮同样可能跑很久，进度播报一并接上（§9.2.1）
  const progressReport = progressReportFromLimits(deps.limits, deps.notify)
  const run = await runWorkerRound(deps, {
    projectId: input.projectId,
    taskId: input.taskId,
    worktreePath,
    toAgent,
    userMessage: repairPrompt(files),
    memoryText: snapshot.memoryText,
    charterText: renderCharterText(snapshot),
    expectedOutput: role?.expectedOutput ?? '',
    ...(roleBlock ? { roleBlock } : {}),
    ...(tools ? { tools } : {}),
    ...(deps.limits?.turnTimeoutMs !== undefined
      ? { timeoutMs: deps.limits.turnTimeoutMs }
      : {}),
    ...(deps.limits?.watchdog ? { watchdog: deps.limits.watchdog } : {}),
    ...(deps.limits?.nudgeLimit !== undefined
      ? { nudgeLimit: deps.limits.nudgeLimit }
      : {}),
    ...(progressReport ? { progressReport } : {}),
  })
  await writeBackWorkerSession(deps, input, input.taskId, snapshot, run)
  if (run.stalled) return failed('冲突修复轮停滞，未提交、未发卡。')
  await syncGatesForRound(deps, input, input.taskId, snapshot, run)
  // 修复轮也是一棒：这一棒的截图照样立刻回传
  await deliverRoundArtifacts(
    deps,
    input.projectId,
    input.taskId,
    worktreePath,
    `repair:${run.turnSeq}`,
  )
  return undefined
}

/**
 * 复核门禁。
 *
 * `summary` 必须带出去 —— 合并卡要靠它出「文件验证」「命令验证」与「本轮修改」
 * 的改动量，丢掉就只剩一句空话。没有门禁的任务返回空对象（不是失败）。
 *
 * 门禁失败**不拦**：它只是一句提醒，交给调用方写进合并卡的提醒区。
 */
async function runCurrentGates(
  deps: SettleTaskDeps,
  input: SettleTaskInput,
): Promise<{ blocked?: SettleTaskResult; summary?: GateResultSummary }> {
  const worktreePath = deps.worktreePathFor(input.projectId, input.taskId)
  // 必须重读修复后的最新 `gates.json`，不能复用修复前的 snapshot。
  const { gates } = await readGatesFile(worktreePath)
  if (gates.length === 0) return {}
  if (!deps.runGate) {
    return { blocked: failed('任务存在门禁，但门禁执行器未接入。') }
  }
  const webPort = await deps
    .loadSnapshot(input.projectId, input.taskId)
    .then((snap) => snap.charter.web_port)
    .catch(() => undefined)
  const summary = await deps.runGate({
    gates,
    worktreePath,
    ...(webPort !== undefined ? { port: webPort } : {}),
  })
  return { summary }
}

/**
 * 门禁失败折成提醒区里的几行话。
 *
 * 门禁是工人自己提的检查，不是流程的门。它没过时把结论与越界清单原样摆到合并卡
 * 提醒区最前面，由用户决定点不点「批准」—— 点了强制的人本来就愿意承担后果。
 */
function gateWarningLines(summary: GateResultSummary): string[] {
  const lines = [
    `门禁 \`${summary.failedId ?? '未列出条目'}\` 未通过（只是提醒，不影响合并）`,
  ]
  if (summary.violations?.length) {
    lines.push(`- 超出允许范围的改动：${summary.violations.join('、')}`)
  } else if (summary.detail) {
    lines.push(`- ${summary.detail}`)
  }
  return lines
}

async function finishDecision(
  deps: SettleTaskDeps,
  input: SettleTaskInput,
  commitMessage?: string,
): Promise<SettleTaskResult> {
  const decision = await deps.decide({
    projectId: input.projectId,
    taskId: input.taskId,
    action:
      input.mode === 'approve'
        ? 'approve'
        : input.mode === 'delete'
          ? 'delete'
          : 'reject',
    sourceId: input.sourceId,
    ...(input.operatorId ? { operatorId: input.operatorId } : {}),
    ...(commitMessage ? { commitMessage } : {}),
  })
  if (decision.outcome === 'merged') {
    return {
      status: 'merged',
      message: '已合并修改内容，临时工作区保留，仍然可继续对话。',
      decision,
    }
  }
  if (decision.outcome === 'deleted') {
    return {
      status: 'deleted',
      message: '已删除任务并清理临时工作区，任务已彻底结束、无法继续对话。',
      decision,
    }
  }
  if (decision.outcome === 'rejected') {
    return {
      status: 'rejected',
      message: '已删除任务并清理临时工作区，任务已彻底结束、无法继续对话。',
      decision,
    }
  }
  if (decision.outcome === 'denied') return failed('只有任务发起人可以执行此操作。')
  if (decision.outcome === 'conflict') {
    return failed('合并时原始仓库再次变化并产生冲突，请重试；未合并。')
  }
  if (decision.outcome === 'blocked') {
    // 基线处理卡已由 merge-decision 的 announceBlocked 发出，这里只说去哪点。
    return blocked('基线工作区有未提交改动，git 拒绝合并；已在话题里发「基线处理」卡，请在上面选择提交或丢弃后合并。')
  }
  return failed('最终决定未完成，请检查任务状态。')
}

/**
 * 删掉本轮编排中间文件。
 *
 * 必须在 `commitWorktree` **之前**删：`git add -A` 会把它们带进任务分支，最后
 * 混进基线仓库。
 *
 * **不删 `progress.json`**：它在任务目录、worktree 之外，本来就不进任务分支；
 * 留着它，之后的合并提交才能继续带「已完成事项」（`flows/commit-message.ts`）。
 * 真正的删除放在结单终态（`merge-decision.ts` 的 `dropClosedTaskDir`）。
 */
async function clearOrchestrationFiles(worktreePath: string): Promise<void> {
  removeGatesFile(worktreePath)
  await removeArtifactsFile(worktreePath)
  await removeChangesFile(worktreePath)
  await removeStatusFile(worktreePath)
  await removeServiceFile(worktreePath)
  await removeConflictResolutionFile(worktreePath)
}

/**
 * 聊天、卡片冲突修复与面板共用的唯一结算流水线。
 *
 * 失败返回而不抛给各入口，调用方负责把 message 送到自己的渠道；本服务不
 * 伪造成功，也不在失败时发卡、结单或删除 worktree。
 */
export function createSettleTask(
  deps: SettleTaskDeps,
): (input: SettleTaskInput) => Promise<SettleTaskResult> {
  return async (input) => {
    const startedAt = Date.now()
    /** 回退失败不阻断结算，但要带到合并卡上（用户自己决定合不合） */
    const warnings: string[] = []
    /** 基线远端有未拉取提交的数目（>0 时明确提示用户自己处理） */
    let remoteUnpulled = 0
    try {
      // abort 必须立即执行，不能排在 director 的长任务后面；但也不能无限等 —— 僵死时
      // 与 `/stop` 一样超时后继续（回退结果会如实反映在卡上）。
      if (input.abortWorker) {
        const aborted = await settleWithin(
          SETTLE_ABORT_TIMEOUT_MS,
          deps.runtime.abort(`worker:${input.projectId}/${input.taskId}`),
        )
        if (!aborted) {
          console.warn(
            `[settle] abort 超过 ${SETTLE_ABORT_TIMEOUT_MS}ms 未返回，继续结算 task=${input.taskId}`,
          )
        }
      }
      const result = await deps.director.run<SettleTaskResult>(input.taskId, async () => {
        // 删除（旧称驳回）= 彻底结束任务，与基线无关：不读编排文件、不跑门禁、不提交、不合并。
        // 以前与提交共用下面这条流水线，worktree 一脏就报「git merge ... failed」，
        // 用户根本删不掉任务。
        if (input.mode === 'delete' || input.mode === 'reject') {
          return await finishDecision(deps, input)
        }

        if (input.rewindLatestWorker) {
          // 目标必须是**被中止的那一轮**。拿 `lastWorkerTurn` 去回退会退到上一棒
          // 已完成轮的起点，把上一棒的产出一起删掉（见
          // `interruptedWorkerRoundRewindPoint` 的注释）；宁可退回 undefined 不退。
          const eventId = await interruptedWorkerRoundRewindPoint(
            deps,
            input.projectId,
            input.taskId,
          )
          if (eventId !== undefined) {
            const rewind = await rewindWorkerToEvent(
              deps,
              input.projectId,
              input.taskId,
              eventId,
            )
            // 回退失败 ≠ 结算失败：abort 返回只代表请求发出，会话可能仍在收尾。
            // 半成品风险交给合并卡提醒与用户自己确认，不把整次结算一票否决。
            if (!rewind.rewound) {
              warnings.push(REWIND_FAILED_NOTICE)
              console.warn(
                `[settle] 回退失败，继续结算 task=${input.taskId}: ${rewind.note}`,
              )
            }
          }
        }

        // 门禁必须在落盘之前跑：`git_diff` 只看未提交改动，先 commit 就永远通过。
        //
        // 但门禁只提示、不拦路。拦下来的唯一效果是「连合并卡都不发」——卡片上的
        // 「批准」本来就不跑门禁，于是用户既看不到问题，也没有强制合并的入口。
        // 失败折成提醒区最前面的一条条说明，让用户自己决定点不点批准。
        const gates = await runCurrentGates(deps, input)
        if (gates.blocked) return gates.blocked
        if (gates.summary?.status === 'fail') {
          warnings.unshift(...gateWarningLines(gates.summary))
        }

        const worktreePath = deps.worktreePathFor(input.projectId, input.taskId)
        // 无门禁的任务拿不到 summary.changedFiles，退回直接读 git numstat。
        // 同样排除编排中间文件（与 `runGates` 同一口径），否则卡片上全是噪声。
        const changedFiles = (
          gates.summary?.changedFiles ??
          (deps.diffStat ? await deps.diffStat(worktreePath).catch(() => []) : [])
        ).filter((file) => !isOrchestrationFile(file.path))
        const gateOutcomes = gates.summary?.gates ?? []
        // 先读后删：读给卡片，删是为了不被 `git add -A` 带进任务分支。
        let artifacts = await readArtifactsFile(worktreePath)
        let conflictNotes = await readConflictResolutionFile(worktreePath)
        let changes = await readChangesFile(worktreePath)
        // 提交信息必须在 `clearOrchestrationFiles` **之前**拼：已完成事项就在
        // 即将删掉的 `progress.json` 里。快照失败只丢标题，不阻断结算。
        const taskSnapshot = await deps
          .loadSnapshot(input.projectId, input.taskId)
          .catch(() => undefined)
        const commitMessage = await resolveTaskCommitMessage({
          projectId: input.projectId,
          taskId: input.taskId,
          ...(taskSnapshot
            ? { title: taskSnapshot.taskTitle, body: taskSnapshot.taskBody }
            : {}),
          ...(deps.progress ? { progress: deps.progress } : {}),
        })
        await clearOrchestrationFiles(worktreePath)

        // 先落盘再对齐基线：worktree 有未提交或未跟踪文件时 `git merge` 会拒绝
        // （"would be overwritten by merge"）。以前这里直接抛错，用户只看到「操作失败」。
        await deps.git.commitWorktree(input.projectId, input.taskId, commitMessage, { deferPendingMerge: true })

        const baseBranch = deps.baseBranchFor(input.projectId)
        /**
         * 把最新基线合进 worktree；真冲突就叫工人修一轮。
         *
         * 返回 undefined 表示可以继续。最终检查阶段发现冲突时会再调一次：那时冲突
         * 还留在基线侧，不先合进 worktree，工人那一轮根本没有可修的东西
         * （ORC-MERGE-01 的残余窗口：对齐与探针之间基线又动了）。
         */
        const alignWithBase = async (
          fallbackFiles: readonly string[],
        ): Promise<SettleTaskResult | undefined> => {
          const merge = async (...repair: [repairedFiles?: readonly string[]]) => {
            const result = await deps.git.mergeBaseIntoWorktree(
              input.projectId,
              input.taskId,
              baseBranch,
              ...repair,
            )
            if (typeof result.remoteUnpulled === 'number' && result.remoteUnpulled > remoteUnpulled) {
              remoteUnpulled = result.remoteUnpulled
            }
            return result
          }
          let aligned = await merge()
          if (aligned.status === 'worktree-dirty') {
            // 提交与合并之间又冒出新文件（工人后台进程、编辑器写盘）→ 再落盘一次。
            await deps.git.commitWorktree(input.projectId, input.taskId, commitMessage)
            aligned = await merge()
          }
          if (aligned.status === 'worktree-dirty') {
            return failed(
              `任务目录仍有未提交改动（${aligned.files.join('、') || '未列出文件'}），git 拒绝合并，未提交、未发卡。`,
            )
          }
          if (aligned.status !== 'conflict') return undefined
          const repairSnapshot =
            taskSnapshot ?? (await deps.loadSnapshot(input.projectId, input.taskId))
          const repair = await runRepairRound(
            deps,
            input,
            repairSnapshot,
            aligned.files.length > 0 ? aligned.files : fallbackFiles,
          )
          if (repair) return repair
          const remerged = await merge(aligned.files)
          if (remerged.status === 'conflict') {
            return failed(
              `一轮修复后仍有冲突（${remerged.files.join('、') || '未列出文件'}）。${remerged.reason ?? ''}已保留现场，未提交、未发卡。`,
            )
          }
          if (remerged.status === 'worktree-dirty') {
            return failed(
              `冲突修复后任务目录仍有未提交改动（${remerged.files.join('、') || '未列出文件'}），未提交、未发卡。`,
            )
          }
          // 修复轮重写了编排文件：卡片用这一份，且同样不能进任务分支。
          const freshArtifacts = await readArtifactsFile(worktreePath)
          if (freshArtifacts.artifacts.length > 0) artifacts = freshArtifacts
          conflictNotes =
            (await readConflictResolutionFile(worktreePath)) ?? conflictNotes
          const freshChanges = await readChangesFile(worktreePath)
          if (freshChanges.summaries.size > 0) changes = freshChanges
          await clearOrchestrationFiles(worktreePath)
          // 修复与合并结果必须落盘，否则随 worktree 删除一起消失。
          await deps.git.commitWorktree(input.projectId, input.taskId, commitMessage)
          return undefined
        }

        const alignFailure = await alignWithBase(input.conflictFiles ?? [])
        if (alignFailure) return alignFailure

        const probe = () => deps.git.probeMerge(input.projectId, input.taskId)
        let checked = await probe()
        if (checked.status === 'conflict') {
          // 面板「提交」与聊天 `/force-settle` 原先在这里直接失败，只有卡片批准那条
          // 路径会起修复轮；同一份冲突两种入口两种结果。现在统一：再对齐一次，把
          // 真实冲突带回 worktree，复用同一个修复轮，修完再探。
          const lateFailure = await alignWithBase(checked.files)
          if (lateFailure) return lateFailure
          checked = await probe()
          if (checked.status === 'conflict') {
            return failed(
              `最终合并检查仍有冲突（${checked.files.join('、') || '未列出文件'}），未发卡、未合并。`,
            )
          }
        }
        if (checked.status === 'blocked') {
          // 基线脏不是冲突：重跑一轮工人修复解决不了，也不是用户点错了。git 只说
          // 「Your local changes would be overwritten」，用户看不懂该动哪里；这里
          // 换成两个能点的选项（提交 / 丢弃基线改动后合并），点完递归回批准流程。
          await deps.notify.sendBaselineCard({
            projectId: input.projectId,
            taskId: input.taskId,
            files: checked.files,
            detail: checked.detail,
          })
          return blocked(
            `基线工作区有未提交改动（${checked.files.join('、') || '未列出文件'}），git 拒绝合并；已发「基线处理」卡，请在上面选择提交或丢弃后合并。`,
          )
        }

        if (input.mode !== 'card') {
          const result = await finishDecision(deps, input, commitMessage)
          if (result.status === 'merged') {
            await deliverArtifacts(deps, input.projectId, input.taskId, artifacts)
            if (remoteUnpulled > 0) {
              return {
                ...result,
                message: `${result.message}\n${remoteUnpulledWarning(baseBranch, remoteUnpulled)}`,
              }
            }
          }
          return result
        }

        if (remoteUnpulled > 0) {
          warnings.unshift(remoteUnpulledWarning(baseBranch, remoteUnpulled))
        }

        await deps.notify.sendMergeCard({
          projectId: input.projectId,
          taskId: input.taskId,
          title: `任务 ${input.taskId} 待合并修改`,
          summary:
            '已完成与原始仓库的冲突检查，请决定是否批准合并（批准后仍可继续聊天；彻底结束任务请用 /delete）。',
          ...(conflictNotes ? { conflictNotes } : {}),
          ...(changedFiles.length > 0 ? { changedFiles } : {}),
          ...(gateOutcomes.length > 0 ? { gates: gateOutcomes } : {}),
          ...(changes.summaries.size > 0 ? { fileSummaries: changes.summaries } : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
        })
        await deliverArtifacts(deps, input.projectId, input.taskId, artifacts)
        return { status: 'card', message: '已重新发送合并卡片，请再次决定。' }
      })
      logSettle(input, result, Date.now() - startedAt)
      return result
    } catch (error) {
      const result = failed(errorMessage(error))
      logSettle(input, result, Date.now() - startedAt)
      return result
    }
  }
}
