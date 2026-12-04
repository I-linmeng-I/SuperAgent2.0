import { parseChecklist, type GateResultSummary } from './gate.js'
import { isOrchestrationFile } from '../domain/orchestration-files.js'
import { readArtifactsFile, removeArtifactsFile } from './artifacts-file.js'
import {
  readConflictResolutionFile,
  removeConflictResolutionFile,
} from './conflict-resolution.js'
import { removeGatesFile } from './gates-file.js'
import { readChangesFile, removeChangesFile } from './changes-file.js'
import { removeStatusFile } from './status-file.js'
import {
  deliverArtifacts,
  deliverRoundArtifacts,
  interruptedWorkerRoundRewindPoint,
  rewindWorkerToEvent,
  syncGatesForRound,
  writeBackWorkerSession,
  type InboundDeps,
} from './inbound.js'
import { DEFAULT_WORKER_ROLE, entryAgentOf } from './lifecycle.js'
import type {
  MergeDecisionInput,
  MergeDecisionResult,
} from './merge-decision.js'
import {
  renderCharterText,
  runWorkerRound,
  type TaskSnapshot,
} from './worker-report.js'

export type SettleMode = 'card' | 'approve' | 'reject'

export interface SettleTaskInput {
  projectId: string
  taskId: string
  /** card = 只发合并卡片；approve / reject = 面板直接做最终决定。 */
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
  status: 'card' | 'merged' | 'rejected' | 'failed'
  message: string
  decision?: MergeDecisionResult
}

export type SettleTaskDeps = Pick<
  InboundDeps,
  | 'runtime'
  | 'memory'
  | 'transcript'
  | 'git'
  | 'notify'
  | 'director'
  | 'loadSnapshot'
  | 'readChecklist'
  | 'writeChecklist'
  | 'removeChecklist'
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function repairPrompt(files: readonly string[]): string {
  return [
    '当前任务 worktree 正在合入最新基线，合并冲突必须在这一轮内解决。',
    `冲突文件：${files.join('、') || '请用 git status 查看'}。`,
    '请保留任务已有产出与基线新改动，逐个解决冲突并完成必要的代码调整。',
    '解决后必须执行 git add -A 标记冲突已解决；不要提交 commit，不要回退任务成果，不要扩大任务范围。',
    '请重新生成或更新 gates.json，并在 conflict-resolution.md 说明冲突取舍。',
    '完成后给出解决摘要；编排层会重新同步清单、校验 lockedHash、执行门禁并提交。',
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
  const roleBlock = deps.roleBlockFor(toAgent)
  const tools = deps.toolsFor(input.projectId, 'worker')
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
 * 的改动量，丢掉就只剩一句空话。没有门禁清单的任务返回空对象（不是失败）。
 */
async function runCurrentGates(
  deps: SettleTaskDeps,
  input: SettleTaskInput,
): Promise<{ blocked?: SettleTaskResult; summary?: GateResultSummary }> {
  const raw = await deps.readChecklist(input.projectId, input.taskId)
  if (!raw) return {}
  if (!deps.runGate) {
    return { blocked: failed('任务存在门禁清单，但门禁执行器未接入。') }
  }
  const webPort = await deps
    .loadSnapshot(input.projectId, input.taskId)
    .then((snap) => snap.charter.web_port)
    .catch(() => undefined)
  const gate = await deps.runGate({
    // 必须解析修复后的最新原文，不能复用修复前的 snapshot。
    checklist: parseChecklist(raw),
    worktreePath: deps.worktreePathFor(input.projectId, input.taskId),
    ...(webPort !== undefined ? { port: webPort } : {}),
  })
  if (gate.tampered) {
    return { blocked: failed('门禁清单 lockedHash 校验失败，未提交、未发卡。') }
  }
  if (gate.summary.status === 'fail') {
    const detail = gate.summary.detail ? `：${gate.summary.detail}` : ''
    return { blocked: failed(`门禁未通过${detail}，未提交、未发卡。`) }
  }
  return { summary: gate.summary }
}

async function finishDecision(
  deps: SettleTaskDeps,
  input: SettleTaskInput,
): Promise<SettleTaskResult> {
  const decision = await deps.decide({
    projectId: input.projectId,
    taskId: input.taskId,
    action: input.mode === 'approve' ? 'approve' : 'reject',
    sourceId: input.sourceId,
    ...(input.operatorId ? { operatorId: input.operatorId } : {}),
  })
  if (decision.outcome === 'merged') {
    return { status: 'merged', message: '已提交并结单。', decision }
  }
  if (decision.outcome === 'rejected') {
    return { status: 'rejected', message: '已驳回并结单。', decision }
  }
  if (decision.outcome === 'denied') return failed('只有任务发起人可以执行此操作。')
  if (decision.outcome === 'conflict') {
    return failed('提交时基线再次变化并产生冲突，请重试；未结单。')
  }
  if (decision.outcome === 'blocked') {
    return failed('基线工作区有未提交改动，git 拒绝合并；请到合并卡片处理后再试。')
  }
  return failed('最终决定未完成，请检查任务状态。')
}

/**
 * 删掉本轮编排中间文件。
 *
 * 必须在 `commitWorktree` **之前**删：`git add -A` 会把它们带进任务分支，最后
 * 混进基线仓库。`progress.json` 在任务目录（worktree 之外），与另五个同批清。
 */
async function clearOrchestrationFiles(
  deps: SettleTaskDeps,
  input: SettleTaskInput,
  worktreePath: string,
): Promise<void> {
  removeGatesFile(worktreePath)
  await removeArtifactsFile(worktreePath)
  await removeChangesFile(worktreePath)
  await removeStatusFile(worktreePath)
  await deps.progress?.remove(input.projectId, input.taskId)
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
    try {
      // abort 必须立即执行，不能排在 director 的长任务后面。
      if (input.abortWorker) {
        await deps.runtime.abort(`worker:${input.projectId}/${input.taskId}`)
      }
      return await deps.director.run(input.taskId, async () => {
        // 驳回 = 作废任务，与基线无关：不读编排文件、不跑门禁、不提交、不合并。
        // 以前与提交共用下面这条流水线，worktree 一脏就报「git merge ... failed」，
        // 用户根本驳不掉任务。
        if (input.mode === 'reject') return await finishDecision(deps, input)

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
            if (!rewind.rewound) return failed(rewind.note)
          }
        }

        // 门禁必须在落盘之前跑：`git_diff` 只看未提交改动，先 commit 就永远通过。
        const gates = await runCurrentGates(deps, input)
        if (gates.blocked) return gates.blocked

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
        await clearOrchestrationFiles(deps, input, worktreePath)

        // 先落盘再对齐基线：worktree 有未提交或未跟踪文件时 `git merge` 会拒绝
        // （"would be overwritten by merge"）。以前这里直接抛错，用户只看到「操作失败」。
        await deps.git.commitWorktree(
          input.projectId,
          input.taskId,
          `chore: settle ${input.taskId}`,
        )

        const baseBranch = deps.baseBranchFor(input.projectId)
        let aligned = await deps.git.mergeBaseIntoWorktree(
          input.projectId,
          input.taskId,
          baseBranch,
        )
        if (aligned.status === 'worktree-dirty') {
          // 提交与合并之间又冒出新文件（工人后台进程、编辑器写盘）→ 再落盘一次。
          await deps.git.commitWorktree(
            input.projectId,
            input.taskId,
            `chore: settle ${input.taskId}`,
          )
          aligned = await deps.git.mergeBaseIntoWorktree(
            input.projectId,
            input.taskId,
            baseBranch,
          )
        }
        if (aligned.status === 'worktree-dirty') {
          return failed(
            `任务目录仍有未提交改动（${aligned.files.join('、') || '未列出文件'}），git 拒绝合并，未提交、未发卡。`,
          )
        }
        if (aligned.status === 'conflict') {
          const snapshot = await deps.loadSnapshot(input.projectId, input.taskId)
          const repair = await runRepairRound(
            deps,
            input,
            snapshot,
            aligned.files.length > 0
              ? aligned.files
              : (input.conflictFiles ?? []),
          )
          if (repair) return repair
          aligned = await deps.git.mergeBaseIntoWorktree(
            input.projectId,
            input.taskId,
            baseBranch,
          )
          if (aligned.status === 'conflict') {
            return failed(
              `一轮修复后仍有冲突（${aligned.files.join('、') || '未列出文件'}），未提交、未发卡。`,
            )
          }
          if (aligned.status === 'worktree-dirty') {
            return failed(
              `冲突修复后任务目录仍有未提交改动（${aligned.files.join('、') || '未列出文件'}），未提交、未发卡。`,
            )
          }
          // 修复轮重写了编排文件：卡片用这一份，且同样不能进任务分支。
          const freshArtifacts = await readArtifactsFile(worktreePath)
          if (freshArtifacts.artifacts.length > 0) artifacts = freshArtifacts
          conflictNotes =
            (await readConflictResolutionFile(worktreePath)) ?? conflictNotes
          const freshChanges = await readChangesFile(worktreePath)
          if (freshChanges.summaries.size > 0) changes = freshChanges
          await clearOrchestrationFiles(deps, input, worktreePath)
          // 修复与合并结果必须落盘，否则随 worktree 删除一起消失。
          await deps.git.commitWorktree(
            input.projectId,
            input.taskId,
            `chore: settle ${input.taskId}`,
          )
        }

        const probe = await deps.git.probeMerge(input.projectId, input.taskId)
        if (probe.status === 'conflict') {
          return failed(
            `最终合并检查仍有冲突（${probe.files.join('、') || '未列出文件'}），未发卡、未结单。`,
          )
        }
        if (probe.status === 'blocked') {
          // 基线脏不是冲突：重跑一轮工人修复解决不了，如实说明由用户处理。
          return failed(
            `基线工作区有未提交改动（${probe.files.join('、') || '未列出文件'}），git 拒绝合并，未发卡、未结单。`,
          )
        }

        if (input.mode !== 'card') {
          const result = await finishDecision(deps, input)
          if (result.status === 'merged') {
            await deliverArtifacts(deps, input.projectId, input.taskId, artifacts)
          }
          return result
        }

        await deps.notify.sendMergeCard({
          projectId: input.projectId,
          taskId: input.taskId,
          title: `任务 ${input.taskId} 待合并`,
          summary: '已完成基线对齐、冲突检查与门禁复核，请决定是否合入。',
          ...(conflictNotes ? { conflictNotes } : {}),
          ...(changedFiles.length > 0 ? { changedFiles } : {}),
          ...(gateOutcomes.length > 0 ? { gates: gateOutcomes } : {}),
          ...(changes.summaries.size > 0 ? { fileSummaries: changes.summaries } : {}),
        })
        await deliverArtifacts(deps, input.projectId, input.taskId, artifacts)
        return { status: 'card', message: '已重新发送合并卡片，请再次决定。' }
      })
    } catch (error) {
      return failed(errorMessage(error))
    }
  }
}
