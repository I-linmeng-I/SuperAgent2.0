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
  rewindWorkerToTurnStart,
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
  const gate = await deps.runGate({
    // 必须解析修复后的最新原文，不能复用修复前的 snapshot。
    checklist: parseChecklist(raw),
    worktreePath: deps.worktreePathFor(input.projectId, input.taskId),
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
  return failed('最终决定未完成，请检查任务状态。')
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
        if (input.rewindLatestWorker) {
          const turn = await deps.transcript.lastWorkerTurn(input.projectId, input.taskId)
          if (turn) {
            const rewind = await rewindWorkerToTurnStart(
              deps,
              input.projectId,
              input.taskId,
              turn.turnSeq,
            )
            if (!rewind.rewound) return failed(rewind.note)
          }
        }

        const baseBranch = deps.baseBranchFor(input.projectId)
        let aligned = await deps.git.mergeBaseIntoWorktree(
          input.projectId,
          input.taskId,
          baseBranch,
        )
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
        }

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
        const artifacts = await readArtifactsFile(worktreePath)
        const conflictNotes = await readConflictResolutionFile(worktreePath)
        const changes = await readChangesFile(worktreePath)
        removeGatesFile(worktreePath)
        await removeArtifactsFile(worktreePath)
        await removeChangesFile(worktreePath)
        await removeStatusFile(worktreePath)
        // `progress.json` 在任务目录（worktree 之外），与另四个编排文件同批清。
        await deps.progress?.remove(input.projectId, input.taskId)
        await removeConflictResolutionFile(worktreePath)
        await deps.git.commitWorktree(
          input.projectId,
          input.taskId,
          `chore: settle ${input.taskId}`,
        )

        const probe = await deps.git.probeMerge(input.projectId, input.taskId)
        if (probe.status === 'conflict') {
          return failed(
            `最终合并检查仍有冲突（${probe.files.join('、') || '未列出文件'}），未发卡、未结单。`,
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
