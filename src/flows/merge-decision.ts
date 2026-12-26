/**
 * 合并决定的三条出口（docs/orchestration.md §9.3 R5、§7.1）。
 *
 * 批准 / 打回来自合并卡按钮；删除（旧称驳回）不在卡片上 —— 由用户在话题里手打
 * `/delete`（旧 `/reject` 仍兼容）触发（不可反悔操作只认打字确认）。三条出口在
 * `merge-decision` 内共用同一条权限、幂等与结单清理流水线。所有 git 动作经
 * `GitPort`，不在这里拼命令。
 *
 * **结单（批准合并）不再清理 worktree / 任务目录 / 话题绑定**：合并成功后任务保留，
 * 用户可在同一话题继续对话、继续修改并再次合并；只有「删除」才移除 worktree、清理
 * 任务目录并让任务彻底无法继续。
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
import { computeEffectKey, type EffectStep } from './effect-key.js'
import type { GitPort, MemoryPort, TranscriptPort } from './ports.js'
import type { Notifier } from './notify.js'
import { buildResetProjectPositionOp, pickProjectPosition } from './project-position.js'
import type { ProgressStore } from './progress-file.js'
import { resolveTaskCommitMessage } from './commit-message.js'
import type { TaskSnapshot } from './worker-report.js'
import type { SettleTaskInput, SettleTaskResult } from './settle.js'
import type { MergeWatermark, WatermarkStore } from './watermark-file.js'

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
  maintenance?: {
    onClose(projectId: string, taskId: string): Promise<boolean>
    /**
     * `watermark` 有值时为「合并过的任务」：只回退水位之后的轮次证据，水位以下
     * 保留；缺省（无水位）时全量回退（旧行为）。
     */
    onReject?(projectId: string, taskId: string, watermark?: number): Promise<boolean>
  }
  /** 打回（rework）时重建空 `gates.json`，让工人重写门禁 */
  resetGatesFile?: (projectId: string, taskId: string) => Promise<void>
  /**
   * 合并水位读写（`data/projects/<pid>/<tid>/watermark.json`）。
   *
   * 合并成功写水位 → 之后删除只裁掉水位之后的轮次与记忆证据；没有水位（从没
   * 合并过）才整份删目录。可选：缺省时删除按旧行为全删。
   */
  watermark?: WatermarkStore
  /**
   * `/delete` 有水位时：清空累积态的 `changes.json` / `progress.json` 条目。
   *
   * 这两个文件没有轮次粒度（`progress.json` 只有 `done`/`todos` 字符串数组），
   * 硬按水位切会切碎，索性整体清空；水位以下的 `raw_turn.db` 原话还在。
   * 可选：缺省时不动。
   */
  clearTaskChanges?: (projectId: string, taskId: string) => Promise<void>
  /**
   * 删除任务时删整个任务目录 `data/projects/<pid>/<tid>/`。
   *
   * 含 `raw_turn.db` / `progress.json` / `attachments/` / `flow_effects` —— 任务已删除，
   * 不留残骸。可选：缺省时只删 worktree（与旧行为一致）。
   *
   * **由 `handleMergeDecision` 在所有写入之后调用**：记账与播报都会 `openDb` 重建
   * `raw_turn.db`，在分支里删完再记账等于把目录又建回来。
   *
   * **只有「没有合并水位」的删除才走这条**（从没合并过的任务）。有水位时改为只
   * 裁剪水位之后的轮次（`pruneTurnsAfter`），水位以下数据与记忆保留。
   *
   * **批准合并绝不能走这条**：任务要保留继续对话；且删掉 `raw_turn.db` 会让记忆条目
   * 的 `source_ref` 全部变成死引用，`pruneDeadRefs` 随即把 `calibration.project-position`
   * 等项目记忆 invalidate + 物理删除，项目被判回未初始化（真实事故 2026-12-05）。
   */
  removeTaskDir?: (projectId: string, taskId: string) => Promise<void>
  /**
   * @deprecated 结单不再删附件（任务保留、可继续对话）；保留字段仅为装配兼容。
   */
  removeTaskAttachments?: (projectId: string, taskId: string) => Promise<void>
  /**
   * 删除任务时把任务从 L1 `active-tasks.md` 摘掉。
   *
   * 结单保留绑定，任务仍可继续对话；只有删除才摘掉。可选：缺省时 md 不动（旧行为）。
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
  releaseSessions: (projectId: string, taskId: string) => Promise<void>
  loadCharter: (projectId: string, taskId: string) => Promise<ActiveTaskExtra | undefined>
  /**
   * 任务快照：合并提交信息要取任务标题（章程 title / body）。
   * 缺省时提交信息退化为 `合并：任务 <taskId>`，不阻断合并。
   */
  loadSnapshot?: (projectId: string, taskId: string) => Promise<TaskSnapshot>
  /** 已完成事项来源（任务级 `progress.json`），拼进合并提交信息 */
  progress?: ProgressStore
  /**
   * 任务 worktree 的绝对路径。
   *
   * 冲突播报要告诉用户「去哪看、去哪改」；缺省时不写路径（不伪造位置）。
   */
  worktreePathFor?: (projectId: string, taskId: string) => string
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
   * 触发源（飞书卡片事件的 `messageId`，或 `/reject` 指令的用户消息 id）。
   *
   * 幂等键的语义就是「同一次触发」：同一张卡片上点两次「批准」只生效一次，
   * 点「驳回」不会被先前「批准」的记账挡掉（动作进了键）。
   * 缺省退化为任务级键（手工/脚本调用可重入一次）。
   */
  sourceId?: string
  /**
   * 触发决定的人（飞书卡片 `operator.open_id`，或 `/reject` 指令的发送者）。
   *
   * 与建单时写入的 `initiator_user_id` 比对：只允许任务发起人做合并决定。
   * 群里任何人都看得到卡片 —— 不校验等于把「是否合进基线」交给任意路人。
   * 缺省 / 卡片里没记发起人（旧任务）= 不校验，保持旧行为。
   */
  operatorId?: string
  /**
   * 合并提交信息。
   *
   * 结算流水线会在删掉 `progress.json` **之前**按「标题 + 已完成事项」拼好并
   * 带进来；缺省时这里自己取快照与进度拼（卡片批准路径）。
   */
  commitMessage?: string
}

export interface MergeDecisionResult {
  /**
   * `denied` = 点卡片的人不是任务发起人，什么都没做。
   *
   * 不算终态，**不能**记进 effect 账本：换成发起人来点还得能真的执行。
   *
   * `blocked` = 基线工作区有未提交改动，git 拒绝合并；已发「基线待处理」卡，
   * 用户选提交还是丢弃后继续。同样不是终态，同样不记账。
   */
  outcome: 'merged' | 'deleted' | 'rejected' | 'rework' | 'conflict' | 'denied' | 'blocked'
  taskClosed: boolean
  /** 冲突时带回的冲突文件清单，供上层补进卡片/通知 */
  conflictFiles?: string[]
}

/**
 * 该 @ 谁：点卡片的人优先（他刚做了决定），否则退到建单时记下的发起人。
 *
 * 旧任务没有 `initiator_user_id` 时返回 `undefined` = 沿用不带 @ 的话题投递，不猜收件人。
 * 只在 `closeTask` **之前**调用：章程关掉后就读不到发起人了。
 */
async function mentionTarget(
  deps: MergeDecisionDeps,
  input: MergeDecisionInput,
): Promise<{ userId: string; userName?: string } | undefined> {
  const id =
    input.operatorId ?? (await deps.loadCharter(input.projectId, input.taskId))?.initiator_user_id
  return id ? { userId: id } : undefined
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
  const mention = await mentionTarget(deps, input)
  const worktreePath = deps.worktreePathFor?.(input.projectId, input.taskId)
  await deps.notify.sendText({
    projectId: input.projectId,
    taskId: input.taskId,
    sourceId: `merge-conflict-start:${source}`,
    text: `[planner] 合并修改冲突（${files.join('、') || '未列出文件'}）。已启动一轮自动修复；完成后会重新发合并卡片，请等待工人完成。`,
    ...(mention ? { mention } : {}),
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
      text: `[planner] 冲突自动修复未完成：${settled.message} 修改未合并。${
        worktreePath
          ? `请前往临时工作区 \`${worktreePath}\` 手动或让 AI 帮忙修复冲突`
          : '请前往临时工作区手动或让 AI 帮忙修复冲突'
      }`,
      ...(mention ? { mention } : {}),
    })
  }
  return { outcome: 'conflict', taskClosed: false, conflictFiles: files }
}

/**
 * 基线工作区有未提交改动 → 发「提交 / 丢弃后合并」卡。
 *
 * 只是把 git 的拒绝翻译成两个用户能点的选项：不结单、不记账、不动 worktree。
 */
async function announceBlocked(
  deps: MergeDecisionDeps,
  input: MergeDecisionInput,
  blocked: { files: string[]; detail: string },
): Promise<MergeDecisionResult> {
  await deps.notify.sendBaselineCard({
    projectId: input.projectId,
    taskId: input.taskId,
    files: blocked.files,
    detail: blocked.detail,
  })
  return { outcome: 'blocked', taskClosed: false }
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
    // 路人点了，该被叫醒的是发起人 —— 否则他永远不知道卡片还等着他
    mention: { userId: initiator },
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
    const replayedWatermark = await readMergeWatermark(deps, input)
    await dropClosedTaskDir(deps, input, replayed, replayedWatermark?.mergedTurnSeq)
    return replayed
  }

  let result: MergeDecisionResult
  try {
    result = await runMergeDecision(deps, input)
  } catch (error) {
    // 失败必须可见：点击卡片的用户是唯一能补救的人
    const mention = await mentionTarget(deps, input)
    await deps.notify.sendFailure({
      projectId: input.projectId,
      taskId: input.taskId,
      scene: `合并卡片（${ACTION_LABELS[input.action]}）`,
      failure: toFailure(error, { projectId: input.projectId, taskId: input.taskId }),
      ...(mention ? { mention } : {}),
    })
    throw error
  }

  // 只给终态记账。`conflict` 是「打回了、等工人重来」—— 工人修好后再点批准
  // 必须能真的再试一次；把它记成已完成等于永久锁死这条任务。
  // `denied` 同理：发起人本人来了还得能点。
  // `blocked` 同理：基线脏的卡片点过一次后，用户处理完基线还得再点。
  if (
    result.outcome !== 'conflict' &&
    result.outcome !== 'denied' &&
    result.outcome !== 'blocked'
  ) {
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
  const closedWatermark = await readMergeWatermark(deps, input)
  await dropClosedTaskDir(deps, input, result, closedWatermark?.mergedTurnSeq)
  return result
}

/**
 * 读合并水位。
 *
 * 水位文件不存在时退一步看**合并记账**（`kind: 'merge'` 的 effect 写在
 * `raw_turn.db` 里，任务库此时还在）：记账里有 `merged` 就说明这个任务合并过，
 * 只是水位文件丢了 —— 这时按「合并过」处理（不退记忆、不删目录），宁可多留垃圾，
 * 也不能因为水位文件丢了就把整任务的记忆清空。
 *
 * 都没有 → 确实从没合并过，返回 `undefined`（旧行为）。
 */
async function readMergeWatermark(
  deps: MergeDecisionDeps,
  input: MergeDecisionInput,
): Promise<MergeWatermark | undefined> {
  if (!deps.watermark) return undefined
  try {
    const fromFile = await deps.watermark.read(input.projectId, input.taskId)
    if (fromFile) return fromFile
  } catch {
    // 读坏当没有，继续看记账
  }
  // 水位文件缺失：用「已合并」记账兜底，水位取当时能拿到的最大轮次
  if (!hasMergedEffect(deps, input)) return undefined
  try {
    const seq = deps.transcript.mergedTurnSeq(input.projectId, input.taskId)
    return { mergedTurnSeq: seq ?? 0 }
  } catch {
    return { mergedTurnSeq: 0 }
  }
}

/**
 * 该任务是否合并过：扫本任务库里的 `merge` 记账。
 *
 * 不看 effectKey（审批与删除的 `sourceId` 不同，键对不上），只看
 * `kind = 'merge'` 且 `payload.outcome = 'merged'`。
 */
function hasMergedEffect(deps: MergeDecisionDeps, input: MergeDecisionInput): boolean {
  try {
    return deps.transcript.hasMergedEffect(input.projectId, input.taskId)
  } catch {
    return false
  }
}

/**
 * 有水位的删除：只裁掉水位之后的轮次（`raw_turns` / `handoff_logs`）。
 *
 * 水位以下原样保留 —— 记忆条目的 `source_ref` 还要靠它解析，不然全成死引用。
 */
async function pruneAfterWatermark(
  deps: MergeDecisionDeps,
  input: MergeDecisionInput,
  watermark: number,
): Promise<void> {
  try {
    deps.transcript.pruneTurnsAfter(input.projectId, input.taskId, watermark)
  } catch (error) {
    console.warn(
      `[merge] 水位裁剪失败（删除结论不变）task=${input.projectId}/${input.taskId}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  }
}

/**
 * 结单终态收尾。
 *
 * - 批准合并（`merged`）：**什么都不删** —— 任务保留，worktree、任务目录（含
 *   `raw_turn.db` / `progress.json` / `attachments/`）和话题绑定都留着，用户可继续
 *   对话与修改。任务目录一删，记忆条目的 `source_ref` 也会成为死引用（真实事故
 *   2026-12-05）。
 * - 删除（`deleted` / 旧兼容 `rejected`）：
 *   - **有合并水位**：只裁掉水位之后的轮次（已在 `pruneAfterWatermark` 做完），
 *     水位以下数据、`watermark.json`、`progress.json` 保留，不删整个任务目录；
 *   - **没有水位**（从没合并过）：删掉任务级 `progress.json` 与整个任务目录。
 *
 * 只清理、不改结论：删不掉只能留垃圾，不能把「已删除」报成「处理失败」。
 * 记账已在调用前落盘，重放时会再试一次。
 */
async function dropClosedTaskDir(
  deps: MergeDecisionDeps,
  input: MergeDecisionInput,
  result: MergeDecisionResult,
  watermarkSeq: number | undefined,
): Promise<void> {
  if (!result.taskClosed) return
  if (result.outcome !== 'rejected' && result.outcome !== 'deleted') return
  // 有水位：水位以下要保留，目录整删就白搭了 —— 什么都不删，水位文件留着
  if (watermarkSeq !== undefined) return
  // 任务级 `progress.json` 只在真正删除时删；结单保留任务后还要继续用。
  await deps.progress?.remove(input.projectId, input.taskId).catch(() => undefined)
  if (!deps.removeTaskDir) return
  try {
    await deps.removeTaskDir(input.projectId, input.taskId)
  } catch (error) {
    console.warn(
      `[merge] 删除后清理失败（已删除，留待重放清理）task=${input.projectId}/${input.taskId}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

const ACTION_LABELS: Record<MergeAction, string> = {
  approve: '批准',
  delete: '删除',
  reject: '驳回',
  rework: '打回',
  'commit-baseline': '提交基线改动并合并',
  'discard-baseline': '丢弃基线改动并合并',
}

/** 记账步名：同一张卡片的同一个动作只生效一次 */
const MERGE_STEPS: Record<MergeAction, EffectStep> = {
  approve: 'merge-commit',
  delete: 'merge-abort',
  reject: 'merge-abort',
  rework: 'merge-abort',
  'commit-baseline': 'baseline-commit',
  'discard-baseline': 'baseline-discard',
}

function mergeEffectKey(input: MergeDecisionInput): string {
  return computeEffectKey({
    projectId: input.projectId,
    taskId: input.taskId,
    step: MERGE_STEPS[input.action],
    // 同一张卡片上的按钮共用一个 `messageId`；/reject 用它自己的消息 id —— 动作必须进键
    sourceId: `${input.sourceId ?? input.taskId}:${input.action}`,
    ordinal: 0,
  })
}

/** 把记账 payload 还原成结果；不认识（或写坏）就当没记过，重跑一次 */
function replayMergeResult(payload: Record<string, unknown>): MergeDecisionResult | undefined {
  const outcome = payload['outcome']
  if (
    outcome !== 'merged' &&
    outcome !== 'deleted' &&
    outcome !== 'rejected' &&
    outcome !== 'rework'
  ) {
    return undefined
  }
  const files = payload['conflictFiles']
  return {
    outcome,
    taskClosed: payload['taskClosed'] === true,
    ...(Array.isArray(files) ? { conflictFiles: files.filter((f): f is string => typeof f === 'string') } : {}),
  }
}

/**
 * 终态播报：任务是**已经结完**才播的，投递失败不能再把结单报成失败。
 *
 * `sendToTask` 靠话题绑定定位，而结单本身会摘绑定 —— 卡片重投 / 用户连点时绑定
 * 可能已经不在了，那时确实没什么可播的；真投递失败改用 `sendFailure` 报到人。
 */
async function announceClosed(
  deps: MergeDecisionDeps,
  input: MergeDecisionInput,
  sourceId: string,
  text: string,
  mention?: { userId: string; userName?: string },
): Promise<void> {
  try {
    await deps.notify.sendText({
      projectId: input.projectId,
      taskId: input.taskId,
      sourceId,
      text,
      ...(mention ? { mention } : {}),
    })
  } catch (error) {
    await deps.notify.sendFailure({
      projectId: input.projectId,
      taskId: input.taskId,
      scene: `操作已完成，仅「${ACTION_LABELS[input.action]}」播报未发出`,
      failure: toFailure(error, { projectId: input.projectId, taskId: input.taskId }),
      ...(mention ? { mention } : {}),
    })
  }
}

/**
 * 删 worktree（只给「删除」用）：删不掉**不阻断删除，也不单独报「运行时错误」**。
 *
 * 删除是既成事实。残留进程（工人起在别的端口的后台进程、没有网页端口的
 * 任务）把它锁住时，`removeWorktree` 退避重试后仍会抛错 —— 若照旧上抛，用户点
 * 「删除」只会收到「处理失败」，而任务其实已经删除。
 *
 * 但 `EBUSY` 原文对用户毫无用处（看不懂，只留下「出大事了」的印象），而同一次删除的
 * 播报已经把「任务临时工作区删不掉、请手动删除」连同路径说得更清楚。故只留日志，
 * `worktree-sweep` 会随后兜底重试。
 *
 * 返回 `false` 时播报不得说「已清理」。
 */
async function cleanupWorktree(
  deps: MergeDecisionDeps,
  input: MergeDecisionInput,
): Promise<boolean> {
  try {
    await deps.git.removeWorktree(input.projectId, input.taskId)
    return true
  } catch (error) {
    console.warn(
      `[merge] worktree 清理失败（已删除，留待清扫）task=${input.projectId}/${input.taskId}: ${error instanceof Error ? error.message : String(error)}`,
    )
    return false
  }
}

/** 播报里的清理结论：失败时给出**具体目录**，让人知道该删哪个。 */
function cleanupNote(
  deps: MergeDecisionDeps,
  input: MergeDecisionInput,
  cleaned: boolean,
): string {
  if (cleaned) return '临时工作区已清理'
  const path = deps.worktreePathFor?.(input.projectId, input.taskId)
  return path
    ? `临时工作区（\`${path}\`）没能自动删除，请稍后手动删除`
    : '临时工作区没能自动删除，请稍后手动删除'
}

/**
 * 合并成功 → 打水位：记下「这一刻任务走到第几轮」。
 *
 * 水位取 `transcript.mergedTurnSeq`（`handoff_logs` 里 PASS 的最大轮次）。
 * 写失败只降级（不写水位 = 下次删除按旧行为全删），绝不能让水位文件挡住合并播报。
 */
async function writeMergeWatermark(
  deps: MergeDecisionDeps,
  input: MergeDecisionInput,
): Promise<void> {
  if (!deps.watermark) return
  const seq = (() => {
    try {
      return deps.transcript.mergedTurnSeq(input.projectId, input.taskId)
    } catch {
      return undefined
    }
  })()
  if (seq === undefined) return
  const watermark: MergeWatermark = { mergedTurnSeq: seq }
  // 写失败必须重试：写不进去 = 下次删除按「没合并过」全删记忆（静默降级成最坏结果）
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await deps.watermark.write(input.projectId, input.taskId, watermark)
      return
    } catch (error) {
      if (attempt === 1) {
        console.warn(
          `[merge] 写合并水位失败两次，删除该任务时将保留任务目录（不清记忆）task=${input.projectId}/${input.taskId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      }
    }
  }
}

/**
 * 批准出口的统一收尾：补归纳 → 播报。
 *
 * **不删 worktree、不删任务目录、不摘话题绑定、不关任务**：合并成功后任务保留，
 * 用户可以在同一话题里继续对话、继续修改并再次合并；只有「删除」才是终态。
 * `onClose` 仍用于结单边界的记忆整合（它不会使 active-tasks 条目失效）。合并成功与
 * 「已经在基线里」共用这条出口，只有播报文案不同。
 */
async function closeAsMerged(
  deps: MergeDecisionDeps,
  input: MergeDecisionInput,
  merged: boolean,
): Promise<MergeDecisionResult> {
  await deps.maintenance?.onClose(input.projectId, input.taskId)
  await writeMergeWatermark(deps, input)
  const mention = await mentionTarget(deps, input)
  const text = merged
    ? '[planner] 已合并修改，改动已合并进原始仓库，可以到原始文件夹确认效果了。临时工作区保留，任务仍可继续对话；后续继续在本话题发消息即可。需要彻底清理并结束任务请在面板点「删除」或发 /delete。'
    : '[planner] 该任务的改动已并进原始仓库了，无需再次合并。临时工作区已保留，任务仍可继续对话；后续继续在本话题发消息即可。需要彻底清理并结束任务请在面板点「删除」或发 /delete。'
  await announceClosed(
    deps,
    input,
    `merge-approve:${input.sourceId ?? input.taskId}`,
    text,
    mention,
  )
  return { outcome: 'merged', taskClosed: true }
}

/**
 * 删除（旧驳回）初始化任务 = 本次初始化作废（docs/orchestration.md §3.3）。
 *
 * 「初始化完成」只看本项目 L1 库里的 `calibration.project-position` 是否 active，不看任何任务状态；
 * 而这条在初始化对话**中途**就由 `afterHandoff` 落盘，早于结单 —— 只关单会把它留在
 * active，项目从此永久判定已初始化、绕过初始化闸门（真实 bug：驳回后下一条消息被
 * 当成普通任务处理）。所以凡让本次初始化作废的出口都得显式撤销它。
 *
 * 只在章程标了 `bootstrap: true` 时调用：删除普通任务不得动项目定位。
 * 失败只报到人，绝不影响结单结论。
 */
async function resetBootstrapPosition(
  deps: MergeDecisionDeps,
  input: MergeDecisionInput,
  isDelete: boolean,
): Promise<boolean> {
  try {
    const active = await deps.memory.listActive('L1', input.projectId, 'project-memory')
    // `invalidate` 对非 active 条目返回 `accepted:false`，所以先判存在，没得撤就不提交。
    if (!pickProjectPosition(active)) return false
    const result = await deps.memory.commitBatch({
      scope: 'L1',
      project_id: input.projectId,
      trigger_source: 'task_close',
      caller: 'flow',
      ops: [
        buildResetProjectPositionOp(
          isDelete ? '初始化任务被用户删除' : '初始化任务被用户驳回',
        ),
      ],
    })
    return result.accepted
  } catch (error) {
    // 报到人也可能失败（绑定已摘），那时静默：结单结论不允许被这条支路改写。
    // 章程此时已关，`mentionTarget` 只能靠操作人；没有就退化为不 @。
    const mention = input.operatorId ? { userId: input.operatorId } : undefined
    await deps.notify
      .sendFailure({
        projectId: input.projectId,
        taskId: input.taskId,
        scene: isDelete
          ? '删除初始化任务后重置初始化状态'
          : '驳回初始化任务后重置初始化状态',
        failure: toFailure(error, { projectId: input.projectId, taskId: input.taskId }),
        ...(mention ? { mention } : {}),
      })
      .catch(() => undefined)
    return false
  }
}

/**
 * 合并提交的 message：任务标题 + 已完成事项（`progress.json` 的 done）。
 *
 * 调用方已经拼好（结算流水线在删 `progress.json` 之前读的 done）就先用它；
 * 否则这里现场取快照与进度。任何一步取不到都只丢内容，标题 / 任务 ID 兜底。
 */
async function resolveMergeCommitMessage(
  deps: MergeDecisionDeps,
  input: MergeDecisionInput,
): Promise<string> {
  if (input.commitMessage) return input.commitMessage
  const snapshot = deps.loadSnapshot
    ? await deps.loadSnapshot(input.projectId, input.taskId).catch(() => undefined)
    : undefined
  return resolveTaskCommitMessage({
    projectId: input.projectId,
    taskId: input.taskId,
    ...(snapshot ? { title: snapshot.taskTitle, body: snapshot.taskBody } : {}),
    ...(deps.progress ? { progress: deps.progress } : {}),
    merge: true,
  })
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
      if (probe.status === 'blocked') {
        return announceBlocked(deps, input, probe)
      }
      /*
       * 分支已经在基线里了（重复点击 / 用户手动合过）—— 没有可合的东西，但任务
       * 该结的还是要结。以前这条路会走 `commitMerge`，git 回一句
       * "Already up to date" 也退出 0，于是被当成「刚合完」播报，接着
       * `removeWorktree` 因 worktree 已在上一轮删掉而抛错。
       */
      if (probe.status === 'up-to-date') {
        return closeAsMerged(deps, input, false)
      }
      // 探时干净 → 原子合并。并发下仍可能冲突（别人先合了），兜底同样打回。
      const message = await resolveMergeCommitMessage(deps, input)
      const merged = await deps.git.commitMerge(input.projectId, input.taskId, message)
      if (merged.status === 'conflict') {
        return reworkForConflict(deps, input, merged.files)
      }
      if (merged.status === 'blocked') {
        return announceBlocked(deps, input, merged)
      }
      // 预演干净、提交时却发现 HEAD 没动：并发下别人抢先合了同一个分支
      if (merged.status === 'up-to-date') {
        return closeAsMerged(deps, input, false)
      }
      return closeAsMerged(deps, input, true)
    }

    case 'delete':
    case 'reject': {
      const isDelete = input.action === 'delete'
      await deps.git.abortMerge(input.projectId)
      // 任务目录也要删（审计会话 cwd = 任务目录），先释放会话再删 worktree
      await deps.releaseSessions(input.projectId, input.taskId).catch(() => undefined)
      const cleaned = await cleanupWorktree(deps, input)
      // 合并过（有水位）的任务：只裁掉水位之后的轮次与记忆证据；没有水位才全删
      const watermark = await readMergeWatermark(deps, input)
      const watermarkSeq = watermark?.mergedTurnSeq
      if (watermarkSeq !== undefined) {
        await pruneAfterWatermark(deps, input, watermarkSeq)
      }
      // 删除/驳回任务绝不跑 `onClose` 归纳：改为立刻回退该任务产生的记忆证据（并恢复被其覆盖的旧条）
      if (deps.maintenance?.onReject) {
        await deps.maintenance.onReject(input.projectId, input.taskId, watermarkSeq)
      } else {
        await deps.maintenance?.onClose(input.projectId, input.taskId)
      }
      // 有水位：累积态 changes/progress 整体清空（没有轮次粒度，硬切会切碎）
      if (watermarkSeq !== undefined) {
        await deps.clearTaskChanges?.(input.projectId, input.taskId).catch(() => undefined)
      }
      // 必须在 `closeTask` 之前读：章程条目关掉后读不到 `bootstrap` 标记。
      const charter = await deps.loadCharter(input.projectId, input.taskId)
      await deps.memory.closeTask({
        projectId: input.projectId,
        taskId: input.taskId,
        reason: isDelete ? '用户删除任务' : '用户驳回合并',
      })
      const reset =
        charter?.bootstrap === true && watermarkSeq === undefined
          ? await resetBootstrapPosition(deps, input, isDelete)
          : false
      const mention = input.operatorId ?? charter?.initiator_user_id
      const cleanup = cleanupNote(deps, input, cleaned)
      // 同 `closeAsMerged`：播报要绑定还在，先发再摘；播不出去也不回滚删除结论。
      await announceClosed(
        deps,
        input,
        `${isDelete ? 'merge-delete' : 'merge-reject'}:${input.taskId}`,
        reset
          ? watermarkSeq !== undefined
            ? `[planner] 已删除任务。${cleanup}，水位（第 ${watermarkSeq} 轮）之前的记录与记忆保留，之后的已清理；任务已彻底结束、无法继续对话。初始化状态已重置，下一条消息会重新进入初始化。`
            : `[planner] 已删除任务。${cleanup}，任务目录随后清理；任务已彻底结束、无法继续对话。初始化状态已重置，下一条消息会重新进入初始化。`
          : watermarkSeq !== undefined
            ? `[planner] 已删除任务。${cleanup}，水位（第 ${watermarkSeq} 轮）之前的记录与记忆保留，之后的已清理；任务已彻底结束、无法继续对话。`
            : `[planner] 已删除任务。${cleanup}，任务目录随后清理；任务已彻底结束、无法继续对话。`,
        mention ? { userId: mention } : undefined,
      )
      await deps.removeTaskBinding?.(input.projectId, input.taskId)
      return { outcome: isDelete ? 'deleted' : 'rejected', taskClosed: true }
    }

    case 'rework': {
      await deps.git.abortMerge(input.projectId)
      await deps.resetGatesFile?.(input.projectId, input.taskId)
      await deps.patchCharter(input.projectId, input.taskId, { phase: 'active' })
      const mention = await mentionTarget(deps, input)
      // 打回返工：不直接重跑无冲突结算，等用户在话题内回复修改意见后再驱动工人返工
      const source = input.sourceId ?? input.taskId
      await announceClosed(
        deps,
        input,
        `merge-rework:${source}`,
        '[planner] 已打回返工，任务回到进行中，门禁清单已重置。请在话题内直接回复需要修改的地方，我会让工人按你的意见返工。',
        mention,
      )
      return { outcome: 'rework', taskClosed: false }
    }

    /*
     * 基线自助处理：先把挡住合并的未提交改动提交 / 丢弃，再走标准批准流程。
     *
     * 「提交」在已经干净时不提交也不报错 —— 用户可能自己动手处理过了，
     * 这时点这个按钮就直接继续合并。
     */
    case 'commit-baseline':
    case 'discard-baseline': {
      const committed =
        input.action === 'commit-baseline'
          ? await deps.git.commitBaselineChanges(
              input.projectId,
              `chore(baseline): 合并 ${input.taskId} 前保存基线工作区改动`,
            )
          : await deps.git.discardBaselineChanges(input.projectId)
      const done =
        input.action === 'commit-baseline'
          ? committed
            ? '已把基线工作区的改动提交到基线'
            : '基线工作区已经是干净的'
          : committed
            ? '已丢弃基线工作区的未提交改动'
            : '基线工作区已经是干净的'
      const mention = await mentionTarget(deps, input)
      await deps.notify.sendText({
        projectId: input.projectId,
        taskId: input.taskId,
        sourceId: `baseline:${input.action}:${input.sourceId ?? input.taskId}`,
        text: `[planner] ${done}，继续合并。`,
        ...(mention ? { mention } : {}),
      })
      return runMergeDecision(deps, { ...input, action: 'approve' })
    }
  }
}
