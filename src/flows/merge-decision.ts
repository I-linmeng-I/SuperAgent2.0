/**
 * 合并卡片的三个出口（docs/orchestration.md §9.3 R5、§7.1）。
 *
 * 批准 / 驳回 / 打回。所有 git 动作经 `GitPort`，不在这里拼命令。
 *
 * 两件事由外层 `handleMergeDecision` 统一兜住，不给每个分支各写一遍：
 * 1. **幂等**（§11.4）：飞书卡片会被重投，用户也会连点。同一张卡片上的同一个动作
 *    只能生效一次 —— 否则第二次 `removeWorktree` 直接抛错，`closeTask` 重复关单。
 * 2. **失败可见**（§11.2）：`probeMerge` / `commitMerge` 抛错时原先只在上层
 *    `src/index.ts` 打一条 console，用户点了「批准」什么也收不到。
 */

import type { MergeAction } from '../domain/ports.js'
import { toFailure } from '../harness/failures.js'
import type { ActiveTaskExtra } from '../memory/index.js'
import { computeEffectKey } from './effect-key.js'
import type { GitPort, MemoryPort, TranscriptPort } from './ports.js'
import type { Notifier } from './notify.js'
import type { SettleTaskInput, SettleTaskResult } from './settle.js'

export interface MergeDecisionDeps {
  git: GitPort
  memory: MemoryPort
  transcript: TranscriptPort
  notify: Notifier
  /**
   * 结单前的记忆兼底（memory.md §7.1 #2/#3）：先补最后几轮归纳 + reconcile，再关任务。
   *
   * 可选：缺省时只关任务，记忆靠下次启动的 #6 收敛。
   */
  maintenance?: { onClose(projectId: string, taskId: string): Promise<boolean> }
  /** 打回（rework）时重建空 `gates.json`，让工人重写门禁 */
  resetGatesFile?: (projectId: string, taskId: string) => Promise<void>
  /**
   * 驳回（reject）时删整个任务目录 `data/projects/<pid>/<tid>/`。
   *
   * 含 `raw_turn.db` / `checklist.md` / `attachfile/` / `flow_effects` —— 任务已作废，
   * 不留残骸。可选：缺省时只删 worktree（与旧行为一致）。
   *
   * **由 `handleMergeDecision` 在所有写入之后调用**：记账与播报都会 `openDb` 重建
   * `raw_turn.db`，在分支里删完再记账等于把目录又建回来。
   */
  removeTaskDir?: (projectId: string, taskId: string) => Promise<void>
  /**
   * 结单时把任务从 L1 `active-tasks.md` 摘掉。
   *
   * 那份 md 是项目包工头判定「新任务 vs 并入旧任务」的依据：不清就等于把已结的
   * 任务永远当成活跃任务。可选：缺省时 md 不动（旧行为）。
   */
  removeTaskBinding?: (projectId: string, taskId: string) => Promise<void>
  /**
   * 删 worktree / 任务目录前释放该任务的常驻会话（工人 + 审计）。
   *
   * 必须的：工人会话的 MCP 子进程 cwd 就是 worktree，Windows 上目录被当 cwd 占着时
   * `git worktree remove --force` 也删不掉；`disconnect` 会连带终止子进程
   * （实测 `tests/live/mcp-release-probe.ts`）。释放失败不得阻断结单 —— 退化成旧行为，
   * 由 `removeWorktree` 自己报错。
   */
  releaseSessions?: (projectId: string, taskId: string) => Promise<void>
  loadCharter: (projectId: string, taskId: string) => Promise<ActiveTaskExtra | undefined>
  /** 打回后把任务推回 active 的补丁提交（`flows/` 独占字段） */
  patchCharter: (
    projectId: string,
    taskId: string,
    patch: Partial<ActiveTaskExtra>,
  ) => Promise<void>
  /**
   * 生产卡片入口注入共享结算；direct 面板决定故意不注入，避免冲突时递归结算。
   * 冲突修复只保留现有产出并对齐基线，绝不 rewind 工人上一棒。
   */
  settleConflict?: (input: SettleTaskInput) => Promise<SettleTaskResult>
}

export interface MergeDecisionInput {
  projectId: string
  taskId: string
  action: MergeAction
  /**
   * 触发源（飞书卡片事件的 `messageId`）。
   *
   * 幂等键的语义就是「同一次点击」：同一张卡片上点两次「批准」只生效一次，
   * 点「驳回」不会被先前「批准」的记账挡掉（动作进了键）。
   * 缺省退化为任务级键（手工/脚本调用可重入一次）。
   */
  sourceId?: string
  /**
   * 点按钮的人（飞书 `operator.open_id`）。
   *
   * 与建单时写入的 `initiator_user_id` 比对：只允许任务发起人做合并决定。
   * 群里任何人都看得到卡片 —— 不校验等于把「是否合进基线」交给任意路人。
   * 缺省 / 卡片里没记发起人（旧任务）= 不校验，保持旧行为。
   */
  operatorId?: string
}

export interface MergeDecisionResult {
  /**
   * `denied` = 点卡片的人不是任务发起人，什么都没做。
   *
   * 不算终态，**不能**记进 effect 账本：换成发起人来点还得能真的执行。
   */
  outcome: 'merged' | 'rejected' | 'rework' | 'conflict' | 'denied'
  taskClosed: boolean
  /** 冲突时带回的冲突文件清单，供上层补进卡片/通知 */
  conflictFiles?: string[]
}

/**
 * 合并冲突的统一出口：不结单、不删 worktree。
 *
 * 生产卡片入口会真实驱动共享结算：工人只在 worktree 修当前基线冲突，门禁与
 * 最终探针通过后重新发一张合并卡片。这里不能自动 approve —— 第一次批准遇到
 * 冲突后，用户必须对修复结果再做一次明确决定。
 *
 * direct 面板决定不注入 `settleConflict`：若 probe 与 commit 之间发生竞态，只
 * 如实返回 conflict，由本次面板请求报错，绝不在 decide 内递归发起结算。
 */
async function reworkForConflict(
  deps: MergeDecisionDeps,
  input: MergeDecisionInput,
  files: string[],
): Promise<MergeDecisionResult> {
  if (!deps.settleConflict) {
    return { outcome: 'conflict', taskClosed: false, conflictFiles: files }
  }
  const source = input.sourceId ?? input.taskId
  await deps.notify.sendText({
    projectId: input.projectId,
    taskId: input.taskId,
    sourceId: `merge-conflict-start:${source}`,
    text: `[planner] 合并冲突（${files.join('、') || '未列出文件'}）。已启动一轮自动修复；完成后会重新发合并卡片，请你再次决定。`,
  })
  const settled = await deps.settleConflict({
    projectId: input.projectId,
    taskId: input.taskId,
    mode: 'card',
    sourceId: `merge-conflict:${source}`,
    ...(input.operatorId ? { operatorId: input.operatorId } : {}),
    conflictFiles: files,
  })
  if (settled.status === 'failed') {
    await deps.notify.sendText({
      projectId: input.projectId,
      taskId: input.taskId,
      sourceId: `merge-conflict-failed:${source}`,
      text: `[planner] 冲突自动修复未完成：${settled.message} 任务未结单。`,
    })
  }
  return { outcome: 'conflict', taskClosed: false, conflictFiles: files }
}

/**
 * 只允许任务发起人点合并卡片。
 *
 * 返回 `undefined` = 放行；返回 `denied` 结果 = 已回话、什么都不做。
 * 三种情况放行：卡片没记录发起人（旧任务）、调用方没带操作人（脚本/单测）、
 * 操作人就是发起人。宁放行不误拦 —— 拦错了用户完全无法自救。
 */
async function checkOperator(
  deps: MergeDecisionDeps,
  input: MergeDecisionInput,
): Promise<MergeDecisionResult | undefined> {
  if (!input.operatorId) return undefined
  const charter = await deps.loadCharter(input.projectId, input.taskId)
  const initiator = charter?.initiator_user_id
  if (!initiator || initiator === input.operatorId) return undefined

  await deps.notify.sendText({
    projectId: input.projectId,
    taskId: input.taskId,
    sourceId: `merge-denied:${input.taskId}:${input.operatorId}`,
    text: '[planner] 这张合并卡片只认任务发起人，你这次的点击没有生效。需要处理的话请让发起人来点，或让他直接跟我说。',
  })
  return { outcome: 'denied', taskClosed: false }
}

export async function handleMergeDecision(
  deps: MergeDecisionDeps,
  input: MergeDecisionInput,
): Promise<MergeDecisionResult> {
  /*
   * 先验人，再查账，最后才动 git。
   *
   * 顺序：非发起人的点击不能借「幂等重放」拿到结果（那等于泄露进度），
   * 也不能先记账再验人 —— 否则发起人还没点，路人就先把这张卡片占了。
   */
  const denied = await checkOperator(deps, input)
  if (denied) return denied

  const effectKey = mergeEffectKey(input)

  // 先查账：同一张卡片的同一个动作已经做完，直接回放结果，不再动 git。
  const done = deps.transcript.getEffect(input.projectId, input.taskId, effectKey)
  const replayed = done ? replayMergeResult(done.payload) : undefined
  if (replayed) {
    // 上次记账成功但删目录失败（目录被占用 / 进程重启）：重放时补删，不重复播报
    await dropRejectedTaskDir(deps, input, replayed)
    return replayed
  }

  let result: MergeDecisionResult
  try {
    result = await runMergeDecision(deps, input)
  } catch (error) {
    // 失败必须可见：点击卡片的用户是唯一能补救的人
    await deps.notify.sendFailure({
      projectId: input.projectId,
      taskId: input.taskId,
      scene: `合并卡片（${ACTION_LABELS[input.action]}）`,
      failure: toFailure(error, { projectId: input.projectId, taskId: input.taskId }),
    })
    throw error
  }

  // 只给终态记账。`conflict` 是「打回了、等工人重来」—— 工人修好后再点批准
  // 必须能真的再试一次；把它记成已完成等于永久锁死这条任务。
  // `denied` 同理：发起人本人来了还得能点。
  if (result.outcome !== 'conflict' && result.outcome !== 'denied') {
    try {
      deps.transcript.recordEffect(input.projectId, input.taskId, {
        effectKey,
        kind: 'merge',
        payload: {
          outcome: result.outcome,
          taskClosed: result.taskClosed,
          action: input.action,
          ...(result.conflictFiles ? { conflictFiles: result.conflictFiles } : {}),
        },
      })
    } catch {
      // 记账失败只是下次可能重做一遍（这三个分支本身可重入），
      // 不该把已完成的动作报成失败
    }
  }

  /*
   * 删任务目录必须是最后一件事：本轮记账和播报的 `markEffect` 都会 `openDb`，
   * 一旦排在前面，目录连同刚写好的 raw_turn.db 会被原样重建回来 ——
   * 用户看到的就是「说已清理，文件全在」。
   */
  await dropRejectedTaskDir(deps, input, result)
  return result
}

/** 驳回终态收尾：删整个任务目录（其它出口不动目录） */
async function dropRejectedTaskDir(
  deps: MergeDecisionDeps,
  input: MergeDecisionInput,
  result: MergeDecisionResult,
): Promise<void> {
  if (result.outcome !== 'rejected' || !deps.removeTaskDir) return
  await deps.removeTaskDir(input.projectId, input.taskId)
}

const ACTION_LABELS: Record<MergeAction, string> = {
  approve: '批准',
  reject: '驳回',
  rework: '打回',
}

function mergeEffectKey(input: MergeDecisionInput): string {
  return computeEffectKey({
    projectId: input.projectId,
    taskId: input.taskId,
    // 批准 = 真的提交合并；驳回 / 打回都以 abort 起手
    step: input.action === 'approve' ? 'merge-commit' : 'merge-abort',
    // 同一张卡片三个按钮共用一个 `messageId`，动作必须进键
    sourceId: `${input.sourceId ?? input.taskId}:${input.action}`,
    ordinal: 0,
  })
}

/** 把记账 payload 还原成结果；不认识（或写坏）就当没记过，重跑一次 */
function replayMergeResult(payload: Record<string, unknown>): MergeDecisionResult | undefined {
  const outcome = payload['outcome']
  if (outcome !== 'merged' && outcome !== 'rejected' && outcome !== 'rework') return undefined
  const files = payload['conflictFiles']
  return {
    outcome,
    taskClosed: payload['taskClosed'] === true,
    ...(Array.isArray(files) ? { conflictFiles: files.filter((f): f is string => typeof f === 'string') } : {}),
  }
}

/**
 * 批准出口的统一收尾：清 worktree → 补归纳 → 关任务 → 播报。
 *
 * 顺序不可颠倒：`onClose` 要读 transcript，必须早于 `closeTask`。
 * 合并成功与「已经在基线里」共用这条出口，只有播报文案不同。
 */
async function closeAsMerged(
  deps: MergeDecisionDeps,
  input: MergeDecisionInput,
  text: string,
): Promise<MergeDecisionResult> {
  // 先腾出目录再删：会话还在，worktree 就是它的 cwd。释放失败退化成旧行为，
  // 由 `removeWorktree` 自己报错，不在这里静默丢掉整次结单。
  await deps.releaseSessions?.(input.projectId, input.taskId).catch(() => undefined)
  await deps.git.removeWorktree(input.projectId, input.taskId)
  await deps.maintenance?.onClose(input.projectId, input.taskId)
  await deps.memory.closeTask({
    projectId: input.projectId,
    taskId: input.taskId,
    reason: '用户批准合并',
  })
  await deps.removeTaskBinding?.(input.projectId, input.taskId)
  await deps.notify.sendText({
    projectId: input.projectId,
    taskId: input.taskId,
    sourceId: `merge-approve:${input.taskId}`,
    text,
  })
  return { outcome: 'merged', taskClosed: true }
}

async function runMergeDecision(
  deps: MergeDecisionDeps,
  input: MergeDecisionInput,
): Promise<MergeDecisionResult> {
  switch (input.action) {
    case 'approve': {
      // 先探一次：干净才真正提交。冲突直接打回，不赌运气。
      const probe = await deps.git.probeMerge(input.projectId, input.taskId)
      if (probe.status === 'conflict') {
        return reworkForConflict(deps, input, probe.files)
      }
      /*
       * 分支已经在基线里了（重复点击 / 用户手动合过）—— 没有可合的东西，但任务
       * 该结的还是要结。以前这条路会走 `commitMerge`，git 回一句
       * "Already up to date" 也退出 0，于是被当成「刚合完」播报，接着
       * `removeWorktree` 因 worktree 已在上一轮删掉而抛错。
       */
      if (probe.status === 'up-to-date') {
        return closeAsMerged(deps, input, '[planner] 该任务的改动已在基线里，无需再合并；worktree 已清理，任务结单。')
      }
      // 探时干净 → 原子合并。并发下仍可能冲突（别人先合了），兜底同样打回。
      const merged = await deps.git.commitMerge(input.projectId, input.taskId)
      if (merged.status === 'conflict') {
        return reworkForConflict(deps, input, merged.files)
      }
      // 预演干净、提交时却发现 HEAD 没动：并发下别人抢先合了同一个分支
      if (merged.status === 'up-to-date') {
        return closeAsMerged(deps, input, '[planner] 该任务的改动已在基线里，无需再合并；worktree 已清理，任务结单。')
      }
      return closeAsMerged(deps, input, '[planner] 已合并并清理 worktree，任务结单。')
    }

    case 'reject': {
      await deps.git.abortMerge(input.projectId)
      // 同 `closeAsMerged`：任务目录也要删（审计会话 cwd = 任务目录）
      await deps.releaseSessions?.(input.projectId, input.taskId).catch(() => undefined)
      await deps.git.removeWorktree(input.projectId, input.taskId)
      await deps.maintenance?.onClose(input.projectId, input.taskId)
      await deps.memory.closeTask({
        projectId: input.projectId,
        taskId: input.taskId,
        reason: '用户驳回合并',
      })
      await deps.removeTaskBinding?.(input.projectId, input.taskId)
      await deps.notify.sendText({
        projectId: input.projectId,
        taskId: input.taskId,
        sourceId: `merge-reject:${input.taskId}`,
        text: '[planner] 已驳回，任务结单。worktree 与任务目录随后清理。',
      })
      return { outcome: 'rejected', taskClosed: true }
    }

    case 'rework': {
      await deps.git.abortMerge(input.projectId)
      await deps.patchCharter(input.projectId, input.taskId, { phase: 'active' })
      if (deps.settleConflict) {
        const source = input.sourceId ?? input.taskId
        const settled = await deps.settleConflict({
          projectId: input.projectId,
          taskId: input.taskId,
          mode: 'card',
          sourceId: `merge-rework:${source}`,
          ...(input.operatorId ? { operatorId: input.operatorId } : {}),
        })
        if (settled.status === 'failed') {
          await deps.notify.sendText({
            projectId: input.projectId,
            taskId: input.taskId,
            sourceId: `merge-rework-failed:${source}`,
            text: `[planner] 自动结算未完成：${settled.message} 任务未结单。`,
          })
          return { outcome: 'conflict', taskClosed: false }
        }
        return { outcome: 'rework', taskClosed: false }
      }
      // 未接共享结算的嵌入式调用保留旧的显式降级，不伪称已经修复。
      await deps.resetGatesFile?.(input.projectId, input.taskId)
      await deps.notify.sendText({
        projectId: input.projectId,
        taskId: input.taskId,
        sourceId: `merge-rework:${input.taskId}`,
        text: '[planner] 自动结算未接入；任务已回到 active，未提交、未结单。',
      })
      return { outcome: 'rework', taskClosed: false }
    }
  }
}
