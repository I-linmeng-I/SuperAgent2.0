/**
 * 入口消息全链路（docs/orchestration.md §2 架构图）。
 *
 * 顺序：控制面短路 → 归属判定（router）→ 建/并任务 → 逐棒驱动（含门禁同步）。
 * 不判定语义（`planner` 判）、不改写原文（逐字落盘后投递）。
 */

import path from 'node:path'
import { HarnessError } from '../domain/errors.js'
import { toFailure } from '../harness/failures.js'
import type {
  AttachmentBundleManifest,
  AttachmentFileRecord,
  InboundMessage,
} from '../domain/message.js'
import type { RawTurnAttachment } from '../session/transcript.js'
import type {
  MergeCardInput,
  RecallTaskMessagesInput,
  RecallTaskMessagesResult,
  ReplyTarget,
} from '../domain/ports.js'
import { DEFAULT_ORCHESTRATION_CONFIG } from '../config/defaults.js'
import { decideProject } from '../agents/router.js'
import { callPlanner, charterSessionKey, plannerSessionKey } from '../agents/planner.js'
import { buildRestartPrompt, resolveRestateVerdict } from './deviation.js'
import { buildCreateTaskOps, DEFAULT_WORKER_ROLE, entryAgentOf, parseWorkflow, toTaskTitle } from './lifecycle.js'
import { helpText, parseResetArgs, resolveCommand } from './commands.js'
import { buildHandoffPrompt } from './handoff.js'
import { renderRoleScope } from './role-scope.js'
import { evaluateCircuit, type CircuitLimits, type CircuitState } from './circuit.js'
import type { TaskDecision } from '../agents/decision.js'
import { computeEffectKey } from './effect-key.js'
import type { WorktreeSnapshot } from '../git/snapshot.js'
import { checkPhaseTransition, type Phase } from './task-state.js'
import {
  auditRound,
  discardPlannerRound,
  emptyOutputNote,
  progressReportFromLimits,
  renderCharterText,
  runWorkerRound,
  type AuditRoundInput,
  type AuditRoundResult,
  type TaskSnapshot,
} from './worker-report.js'
import { mergeCharterPatch } from './charter-sync.js'
import type { CharterExtractRequest, CharterExtractResult } from './charter-sync.js'
import {
  buildBootstrapWorkflowOp,
  buildUniversalDefaultWorkflowOp,
  describeWorkflowFallback,
  isBootstrapPlaceholderWorkflow,
  type WorkflowFallbackReason,
} from './workflow-resolve.js'
import {
  BOOTSTRAP_FIRST_INPUT,
  BOOTSTRAP_OPENING,
  BOOTSTRAP_SCRIPT,
  BOOTSTRAP_START_OUTSIDE_NOTICE,
  BOOTSTRAP_TASK_BODY,
  BOOTSTRAP_TASK_TITLE,
  bootstrapBusyNotice,
  findBootstrapTask,
  isProjectInitialized,
} from './bootstrap.js'
import { removeGatesFile, syncGatesFromWorktree, writeEmptyGatesFile } from './gates-file.js'
import {
  readChangesFile,
  removeChangesFile,
  writeEmptyChangesFile,
} from './changes-file.js'
import { removeStatusFile, writeEmptyStatusFile } from './status-file.js'
import { removeServiceFile, writeEmptyServiceFile } from './service-file.js'
import { resolveTaskCommitMessage } from './commit-message.js'
import { renderPermissionReport } from './render-card.js'
import { withOpeningNotice } from './worktree-notice.js'
import { messageFromIntent, type PendingCreateStore } from './pending-create.js'
import type { ChatCompletion, ProgressStore } from './progress-file.js'
import {
  readArtifactsFile,
  removeArtifactsFile,
  writeEmptyArtifactsFile,
  type ArtifactsReadResult,
  type ResolvedArtifact,
} from './artifacts-file.js'
import {
  readConflictResolutionFile,
  removeConflictResolutionFile,
} from './conflict-resolution.js'
import { allocateWebPort } from './port-alloc.js'
import { type GateResultSummary, type GateRunInput } from './gate.js'
import type { FileChangeStat } from '../git/index.js'
import type { MemoryOp, SourceRef } from '../memory/index.js'
import {
  buildResetProjectPositionOp,
  pickProjectPosition,
} from './project-position.js'
import type { AnnounceDetail } from '../domain/gates.js'
import type { PermissionCheckResult, ProjectChannelStatus } from '../domain/channel-status.js'
import { renderProgressForRouter } from '../domain/progress.js'
import type { TaskDirector } from './director.js'
import type { MaintenanceScheduler } from './maintenance.js'
import type { WorkerWatchdogLimits } from '../agents/worker.js'
import type { SettleTaskInput, SettleTaskResult } from './settle.js'

export interface InboundDeps {
  runtime: import('../agents/runtime.js').AgentRuntimePort
  memory: import('./ports.js').MemoryPort
  transcript: import('./ports.js').TranscriptPort
  git: import('./ports.js').GitPort
  /**
   * worktree 里相对 HEAD 有改动的文件（`git status --porcelain`）。
   *
   * 工人轮次用它判断「这一棒工作区有没有推进」：被看门狗掐掉的轮次常常零文本，
   * 但文件一直在长，只看文本会把「做了事没汇报」误判成停滞。
   */
  listChangedFiles?: (worktreePath: string) => Promise<string[]>
  command: import('./ports.js').CommandPort
  notify: import('./notify.js').Notifier
  director: TaskDirector
  maintenance: MaintenanceScheduler
  /** 强制结算由装配层注入，避免 inbound 反向持有 merge-decision。 */
  settleTask?: (input: SettleTaskInput) => Promise<SettleTaskResult>
  /**
   * 可重试失败的登记处（进程内）。
   *
   * 工人轮次失败时登记「这一次入站调用」，失败卡片上的「重试」据此重放；
   * 缺省 = 只发文字失败播报，不发重试卡片。
   */
  retryRegistry?: import('./retry.js').RetryRegistry
  loadSnapshot: (projectId: string, taskId: string) => Promise<TaskSnapshot>
  /** 任务级进度存取（`progress.json`）；装配层不给则卡片只显本轮待办 */
  progress?: ProgressStore
  /** 裸 HTTP 补全（合并已完成条目用）；不给则超限时直接截断 */
  chatCompletion?: ChatCompletion
  worktreePathFor: (projectId: string, taskId: string) => string
  commitOps: (projectId: string, taskId: string, ops: MemoryOp[]) => Promise<void>
  /**
   * 用户轮次的章程提炼入口（`update_charter` 模式，`flows/charter-sync.ts`）。
   *
   * **缺省 = 不提炼**：章程 `confirmed_facts` 保持原样。生产必须接上 ——
   * 否则 planner 引不出可引用条款，`REJECT` 永远不成立，只剩 `PASS` / `UNCERTAIN`
   * 两条路（2026-11-30 初始化任务因此无法结单）。
   */
  extractCharter?: (request: CharterExtractRequest) => Promise<CharterExtractResult | undefined>
  runGate?: (input: GateRunInput) => Promise<GateResultSummary>
  /**
   * 工作目录相对基线的逐文件改动量（`git diff --numstat`）。
   *
   * 合并卡的「本轮修改」靠它出 `+N −M`；缺省时该节不出现（不伪造数据）。
   */
  diffStat?: (worktreePath: string) => Promise<FileChangeStat[]>
  /** 任务话题的建/并入（`lark.openTaskTopic` / `relayUserMessageToTask`） */
  taskTopic: {
    open(input: {
      projectId: string
      taskId: string
      chatId: string
      triggerMessageId: string
      /** 卡片发送失败后用它降级重发 */
      initialText: string
      /** 建单开场卡（「打开工作目录」按钮）；缺省则只发 `initialText` */
      initialCard?: MergeCardInput
      title?: string
    }): Promise<{ topicId: string; rootMessageId: string }>
    relay(input: { projectId: string; taskId: string; text: string }): Promise<void>
  }
  baseBranchFor: (projectId: string) => string
  toolsFor: (
    projectId: string,
    role: 'router' | 'planner' | 'worker' | 'memory',
  ) => readonly string[] | undefined
  roleBlockFor: (agent: string) => string | undefined
  /**
   * router 判定的角色块（`router.md` 产物）。
   *
   * 不能复用 `roleBlockFor('router')`：那条路径是给执行角色准备的，遇到管理角色名
   * 会主动回退成 `worker` 提示词（`executorRoleBlock` 的保护），router 拿到的就成了
   * 「亲手把活干完」，而不是「判定归属」。缺省时模型只看到一句产出要求，等于让它猜。
   */
  routerRoleBlock?: string
  /**
   * 播报详细度。优先级：任务级 `/verbose` 覆盖 > 项目配置 `orchestration.detail` > `full`。
   */
  detailFor?: (projectId: string, taskId: string) => Promise<AnnounceDetail>
  /** `/verbose on|off` 的写入口；缺省时指令如实回复「未接入」 */
  setTaskVerbose?: (projectId: string, taskId: string, on: boolean) => Promise<void>
  /**
   * 通信层只读能力（`/perms` `/outbox` 用）+ 撤回本任务时间窗内的飞书消息。
   *
   * 缺省时这些指令**如实回复「未接入」**，不静默吞掉（原先就是静默无回应的缺陷）。
   */
  channel?: {
    permissions(projectId: string): Promise<PermissionCheckResult>
    /** 带 TTL 的查询（建单闸门用）；缺省时退回 `permissions`（每次实时查） */
    ensurePermissions?(projectId: string): Promise<PermissionCheckResult>
    status(projectId: string): ProjectChannelStatus | undefined
    recallTaskMessages?(input: RecallTaskMessagesInput): Promise<RecallTaskMessagesResult>
  }
  /**
   * 停掉任务端口上的监听进程（`/undo` 撤回服务启动卡时用）。
   *
   * 返回被杀掉的 PID；空数组 = 端口上本来就没有进程。缺省 = 停止服务未接入。
   */
  killServicePort?: (port: number) => Promise<number[]>
  /**
   * 被权限闸门挡下的建单意图（重试卡片用它接着原来的请求开工）。
   *
   * 缺省 = 不支持重试：闸门仍会拦截，但只能回一段文字让用户重发消息。
   */
  pendingCreate?: PendingCreateStore
  newTaskId: () => string
  /**
   * 新任务建好后点火即忘地跑一次更新检查（有新版则推飞书）。
   *
   * 不放 `await`：检查要打外部服务器，慢或挂掉都不能拖住建单的第一棒。
   */
  onTaskStarted?: () => void
  now: () => string
  /**
   * 网页端口分配（缺省 `flows/port-alloc.ts` 的真实探测）。
   *
   * 单独给出注入点：真实探测会 `net.connect` 本机端口，离线测试不能依赖机器状态。
   */
  allocatePort?: (taken: readonly number[]) => Promise<number | undefined>
  /** 产物回传（每棒结束、结单时调用）。 */
  deliverArtifacts?: (input: {
    projectId: string
    taskId: string
    sourceId: string
    artifacts: readonly ResolvedArtifact[]
  }) => Promise<void>
  /** 将建单前暂存于 `_staging/attachments/<message-id>/` 的附件迁入任务目录并入账（ORC-IN-04） */
  promoteAttachments?: (
    projectId: string,
    taskId: string,
    messageId: string,
  ) => Promise<AttachmentBundleManifest | undefined>
  /** 单次入口最多允许自动推进几棒（防死循环） */
  maxRounds?: number
  /** 编排运行参数（来自 `data/orchestration.json`）；缺省全用代码默认 */
  limits?: {
    /** 熔断上限 */
    circuit?: CircuitLimits
    /** 工人看门狗阈值 */
    watchdog?: WorkerWatchdogLimits
    /** 工人续跑上限 */
    nudgeLimit?: number
    /** 长轮进度播报间隔（毫秒）；缺省不发，`0` 关闭 */
    progressEveryMs?: number
    /** 播报里思考链末尾字数 */
    progressReasoningChars?: number
    /** 单轮等待超时（毫秒）；缺省不设时限 */
    turnTimeoutMs?: number
  }
}

export interface InboundOutcome {
  kind: 'command' | 'created' | 'attached' | 'ignored'
  taskId?: string
}

const DEFAULT_MAX_ROUNDS = DEFAULT_ORCHESTRATION_CONFIG.inbound.maxRounds

/**
 * `/stop` / `/undo` 的 `abort` 最多等多久。
 *
 * RPC 没有取消接口：请求发出后会话若已僵死，`raw.abort()` 可能永不返回。
 * 等不到就不等 —— 回执与回退不能被它一起拖住（否则用户看到的仍然是「发了指令没反应」）。
 */
const STOP_ABORT_TIMEOUT_MS = 15_000

/** 至多等 `ms` 后返回 `false`；底层 promise 不会被取消，只是不再等它。 */
export async function settleWithin(ms: number, promise: Promise<void>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function sourceRef(projectId: string, taskId: string, turnSeq: number, ts: string): SourceRef {
  return { kind: 'task_turn', project_id: projectId, task_id: taskId, turn_seq: turnSeq, ts }
}

/**
 * 阶段转移守卫（docs/framework.md §4.2）。
 *
 * 非法转移：**不写库、不中断**，记一条 `handoff_logs`（`action = '非法阶段转移'`），
 * 返回原阶段继续用。返回值直接就是该写进 `extra.phase` 的值。
 */
function guardPhase(
  deps: Pick<InboundDeps, 'transcript'>,
  args: { projectId: string; taskId: string; sessionId: string; from: string; to: string },
): Phase {
  const check = checkPhaseTransition(args.from, args.to)
  if (check.ok) return check.phase
  deps.transcript.appendHandoff(args.projectId, args.taskId, {
    sessionId: args.sessionId,
    fromAgent: null,
    toAgent: null,
    verdict: 'UNCERTAIN',
    action: '非法阶段转移',
    reason: check.reason ?? `phase ${args.from} → ${args.to} 非法`,
    sourceTurnSeq: null,
  })
  return check.phase
}

/**
 * 非 `PASS + 有下一棒` 出口处的记忆维护（`UNCERTAIN` / 熔断 / 停滞 / 等待用户）。
 *
 * 原先只在那一条路上调 `maintenance.afterHandoff`，其余出口全部直接 `return` ——
 * 而 `UNCERTAIN` 恰恰最常发生、也最需要归纳（初始化任务每轮都判它）：
 * `calibration.project-position` 归纳不出来 → `isProjectInitialized` 恒假 →
 * 初始化闸门把之后**所有**消息挡成「只回一句」，项目彻底卡死。
 *
 * 维护本身幂等（水位驱动）且失败只降级（`maintenance.ts` 内部已记日志），这里不抛。
 */
async function maintainQuietly(
  deps: Pick<InboundDeps, 'maintenance'>,
  projectId: string,
  taskId: string,
  bootstrap?: boolean,
): Promise<void> {
  try {
    await deps.maintenance.afterHandoff(
      projectId,
      taskId,
      bootstrap ? { triggerSource: 'bootstrap' } : undefined,
    )
  } catch {
    // 记忆降级不该中断任务（R7）
  }
}

/**
 * 失败可见性的统一出口（docs/orchestration.md §11.2）。
 *
 * 原先 `commitOps` / `runtime.abort` / `runtime.restart` / `memory.readCharter`
 * 的失败一律 `.catch(() => undefined)` 吞掉：编排层自己看得见异常，用户那边只看到
 * 「发了指令毫无反应」。这些不是可降级的旁路，而是**指令落地与工人生命周期**本身，
 * 必须通知到人。
 *
 * 返回一个 catch 处理器，供调用点就地 `.catch(reportFailure(...))`。
 *
 * 返回 `Promise<undefined>`（而非 `void`）是为了让 `.catch()` 的结果类型退化成
 * `T | undefined` —— 与原先 `.catch(() => undefined)` 完全一致，调用点无需改类型。
 */
/**
 * 只要是「发给谁」就够的调用点（回执 / 失败通知）的最小入参。
 *
 * 抽出来是因为撤回触发的中止拿不到完整的 `InboundMessage`（飞书撤回事件不带
 * 发送者与话题），又必须复用同一套回执与失败通知。
 */
export interface NotifyTarget {
  projectId: string
  userId?: string
  senderName?: string
}

function reportFailure(
  deps: InboundDeps,
  msg: NotifyTarget,
  taskId: string,
  scene: string,
): (error: unknown) => Promise<undefined> {
  return async (error: unknown) => {
    await deps.notify.sendFailure({
      projectId: msg.projectId,
      taskId,
      scene,
      failure: toFailure(error, { projectId: msg.projectId, taskId }),
      ...mentionField(msg),
    })
    return undefined
  }
}

/** 指令回执 / 失败的收件人：发指令的那个人 */
function mentionOf(msg: NotifyTarget): { userId: string; userName?: string } | undefined {
  return msg.userId
    ? { userId: msg.userId, ...(msg.senderName ? { userName: msg.senderName } : {}) }
    : undefined
}

/** 直接铺进 `sendText` / `sendFailure` 入参的 `mention` 字段 */
function mentionField(msg: NotifyTarget): {
  mention?: { userId: string; userName?: string }
} {
  const mention = mentionOf(msg)
  return mention ? { mention } : {}
}


/** 话题内未查到任务绑定（已结单旧话题或普通非任务话题）时的明确提示 */
export const UNBOUND_TOPIC_NOTICE = [
  '[提示] 当前话题未绑定进行中的任务（可能已结单或不是任务话题），这条消息**未被处理**。',
  '如需继续或发起新任务，请回到群主聊天窗口 @我 发送消息。',
].join('\n')

/**
 * 将当轮入站附件转成 `raw_turns.attachments` 记录：
 * - 普通文件 / 回退原样 `.zip` 记 1 条
 * - 已安全解压的 `.zip` 将解压出的每个子文件分别记 1 条
 */
export function toRawTurnAttachments(
  records: readonly AttachmentFileRecord[],
): RawTurnAttachment[] {
  const out: RawTurnAttachment[] = []
  for (const r of records) {
    if (r.archiveStatus === 'extracted' && r.extractedEntries && r.extractedEntries.length > 0) {
      for (const sub of r.extractedEntries) {
        out.push({
          hash: sub.sha256,
          filename: `${r.safeName}/${sub.relativePath}`,
          mime: 'application/octet-stream',
          size: sub.size,
          path: sub.absolutePath,
        })
      }
      continue
    }
    if (r.archiveStatus === 'extracted' && r.extractedFiles && r.extractedFiles.length > 0) {
      for (const rel of r.extractedFiles) {
        out.push({
          hash: r.sha256,
          filename: `${r.safeName}/${rel}`,
          mime: 'application/octet-stream',
          size: 0,
          path: path.resolve(r.absolutePath, rel),
        })
      }
      continue
    }
    out.push({
      hash: r.sha256,
      filename: r.safeName,
      mime: r.mimeType,
      size: r.size,
      path: r.absolutePath,
    })
  }
  return out
}

/**
 * 渲染注入给工人的「本轮用户附件」清单（仅含当轮消息附件，不带历史轮次）。
 */
export function formatTurnAttachmentsForWorker(
  records: readonly AttachmentFileRecord[],
): string {
  if (records.length === 0) return ''
  const lines: string[] = ['[本轮用户附件（已下载并校验，仅限本轮）]']
  for (const r of records) {
    if (r.archiveStatus === 'extracted') {
      lines.push(`- ${r.originalName}（已解压目录：${r.absolutePath}）`)
      if (r.extractedEntries && r.extractedEntries.length > 0) {
        for (const sub of r.extractedEntries) {
          lines.push(`  - ${sub.relativePath} → ${sub.absolutePath}`)
        }
      } else if (r.extractedFiles && r.extractedFiles.length > 0) {
        for (const rel of r.extractedFiles) {
          lines.push(`  - ${rel} → ${path.resolve(r.absolutePath, rel)}`)
        }
      }
    } else {
      lines.push(`- ${r.originalName} → ${r.absolutePath}`)
    }
  }
  return lines.join('\n')
}

async function promoteStagedAttachmentsIfNeeded(
  deps: InboundDeps,
  msg: InboundMessage,
  taskId: string,
): Promise<InboundMessage> {
  if (!msg.attachmentBundle?.staged || !deps.promoteAttachments) return msg
  const promoted = await deps.promoteAttachments(msg.projectId, taskId, msg.messageId)
  if (!promoted) return msg
  return {
    ...msg,
    taskId,
    attachments: promoted.files,
    attachmentBundle: promoted,
  }
}

function replyTargetFrom(msg: InboundMessage): ReplyTarget {
  return {
    chatId: msg.chatId,
    messageId: msg.messageId,
    ...(msg.topicId ? { threadId: msg.topicId } : {}),
  }
}

/**
 * `/undo`（撤回）与「用户撤回话题内最后一条消息」共用的中止-回退上下文。
 *
 * 字段刻意与 `NotifyTarget` + `projectId`/`messageId` 对齐，所以下面这具身体可以
 * 原样沿用 `msg.projectId` / `msg.messageId` / `mentionField(msg)`。
 */
export interface UndoContext extends NotifyTarget {
  taskId: string
  /** 触发这次撤回的消息 id；用作回执与结果播报的幂等键 */
  messageId: string
  /** 回执正文。用户撤回消息触发时没有指令，文案不同 */
  ackText: string
}

/** 撤回本轮：中止在跑的轮次 → 回退工人/审计会话与文件 → 撤回本轮消息 → 写回 `waiting_user`。 */
async function undoTask(deps: InboundDeps, msg: UndoContext): Promise<void> {
  const { taskId } = msg
  // **先回执再干活**：abort 卡住、director 排队、回退慢，任何一步都不该让用户
  // 只看到「发了指令毫无反应」。这条不排队、不等任何 RPC，失败也要继续往下走。
  await deps.notify
    .sendText({
      projectId: msg.projectId,
      taskId,
      sourceId: `undo-ack:${msg.messageId}`,
      text: msg.ackText,
      ...mentionField(msg),
    })
    .catch(reportFailure(deps, msg, taskId, '/undo 回执'))

  // 中止信号**不进队列**：它的作用就是打断此刻正在跑的那一轮，排进 `director`
  // 等于「等它跑完再中止」，`/undo` 就彻底失效了。
  //
  // 审计轮（`review:`）也要一起中止：原先只中止工人会话，planner 会把这一轮审计
  // 继续跑完（2026-12-12 补的设计缺口）—— 用户随后重发的需求，是在一份
  // 「带着已作废产出」的审计上下文上判的。判据是**此刻审计是否在飞**：
  // `plannerPrevEventId` 不落库，无法从 `flow_effects` 反查有没有未完成的审计轮。
  const plannerKey = `review:${msg.projectId}/${taskId}`
  const plannerInFlight = deps.runtime.progress(plannerKey) !== undefined
  const aborted = await settleWithin(
    STOP_ABORT_TIMEOUT_MS,
    Promise.all([
      deps.runtime
        .abort(`worker:${msg.projectId}/${taskId}`)
        .catch(reportFailure(deps, msg, taskId, '/undo 中止工人会话')),
      ...(plannerInFlight
        ? [
            deps.runtime
              .abort(plannerKey)
              .catch(reportFailure(deps, msg, taskId, '/undo 中止审计会话')),
          ]
        : []),
    ]).then(() => undefined),
  )
  // 超时不再等：会话可能仍在收尾，回退结果由下面的 `rewind.note` 如实带出。
  if (!aborted) {
    console.warn(`[undo] abort 超过 ${STOP_ABORT_TIMEOUT_MS}ms 未返回，继续回退 task=${taskId}`)
  }

  // 回退与阶段写回**必须**排队：被打断的那一轮可能仍在收尾、仍在写轮次与流水，
  // 不排队就会和它抢同一条任务（`/undo` 后才写回 phase，收尾又改回去 = 状态错乱）。
  await deps.director.run(taskId, async () => {
    // §4.1 步骤 2：回退到本棒开始前。事件 id 只从 `flow_effects` 取回，不猜。
    // 必须取**工人**轮次：用户回话也落 `raw_turns`，拿用户轮算出的键找不到本棒起点。
    const lastTurn = deps.transcript.lastWorkerTurn(msg.projectId, taskId)
    // 正在跑的那一轮没有轮次记录，`lastTurn` 是**上一棒已完成轮**；在飞的轮次存在时
    // 必须退在飞的那一轮，否则 /undo 删的是上一棒的产出（与 /force-settle 同一根因）。
    // 空闲时（没有更新的回退点）保持原语义：撤销最后一棒。
    const inFlight = await interruptedWorkerRoundRewindPoint(deps, msg.projectId, taskId)
    const rewind =
      inFlight === undefined
        ? await rewindWorkerToTurnStart(deps, msg.projectId, taskId, lastTurn?.turnSeq)
        : await rewindWorkerToEvent(deps, msg.projectId, taskId, inFlight)

    // 审计会话同样要退：只中止不回退，planner 下次审计会读到自己那份被打断的上下文。
    // 只在「审计此刻在飞」时退 —— 此时会话侧最后一个回退点正好等于被打断那一轮的
    // 起点，退它不会误删**已完成**的审计；审计空闲时一步都不碰 planner（工人被退到
    // 第 k 棒起点、planner 保留第 k 棒审计，正好自洽）。
    const plannerNote =
      plannerInFlight && !(await discardPlannerRound(deps.runtime, msg.projectId, taskId))
        ? '判定会话没能回退，下次判定可能仍带着被打断的那一轮，必要时用 /reset。'
        : undefined

    // 撤回本轮飞书消息（播报卡 / 服务启动卡 / 合并卡 / 产物图文件）。
    // 时间窗起点 = 本棒快照时间，因此不会碰到上一轮的播报；自己的回执按
    // `sourceId` 排除（它也在窗口内，但不该被自己撤掉）。
    const recall = await recallRoundMessages(deps, msg, taskId, rewind.roundStartedAt)
    // 撤了服务启动卡，却让服务继续跑 = 回退没回干净；本轮发过服务卡就停任务端口。
    const serviceNote = await stopRoundService(deps, msg.projectId, taskId, recall.serviceCards)
    const stopNote =
      rewind.rewound && rewind.filesRestored
        ? '已撤回本轮输出，文件已还原到这一轮开始前。'
        : rewind.note
    const resend = rewind.rewound
      ? '👉 请把要重做的需求重新发送一遍。'
      : '👉 处理完上面的问题后，请把要重做的需求重新发送一遍。'

    await deps.notify
      .sendText({
        projectId: msg.projectId,
        taskId,
        sourceId: `undo:${msg.messageId}`,
        // 撤回结果不播报（飞书自己会提示撤回了一条消息），只留回退结论与异常
        text: [stopNote, ...(serviceNote ? [serviceNote] : []), ...(plannerNote ? [plannerNote] : []), resend].join('\n'),
        ...mentionField(msg),
      })
      .catch(reportFailure(deps, msg, taskId, '/undo 回退结果播报'))

    const charter = await deps.memory.readCharter(msg.projectId, taskId)
    if (!charter || !lastTurn) return
    // §4.1 步骤 4：留一条 REJECT 流水但不动计数器
    deps.transcript.appendHandoff(msg.projectId, taskId, {
      sessionId: charter.worker_session_id,
      fromAgent: null,
      toAgent: null,
      verdict: 'REJECT',
      action: '用户撤回',
      reason: rewind.note,
      sourceTurnSeq: lastTurn.turnSeq,
    })
    await deps.commitOps(msg.projectId, taskId, [
      {
        op: 'merge',
        bucket: 'active-tasks',
        entry_key: taskId,
        // 中止只改阶段，任务目标正文原样带回（否则用户目标被这句标记永久覆盖）
        body: await currentTaskBody(deps, msg.projectId, taskId),
        extra: {
          ...charter,
          phase: guardPhase(deps, {
            projectId: msg.projectId,
            taskId,
            sessionId: charter.worker_session_id,
            from: charter.phase,
            to: 'waiting_user',
          }),
        },
        source_ref: sourceRef(msg.projectId, taskId, lastTurn.turnSeq, lastTurn.createdAt),
      },
    ]).catch(reportFailure(deps, msg, taskId, '/undo 写回任务阶段'))
  })
}

/** `/stop` 的入参：定位任务、回执与结果播报。 */
export interface StopOutputContext extends NotifyTarget {
  taskId: string
  messageId: string
  ackText: string
}

/**
 * `/stop`：只停止本轮输出（中止在跑的工人 / 审计生成），**不**撤回输出、
 * **不**回退文件与会话。撤回输出是独立指令 `/undo`。
 */
async function stopOutputTask(deps: InboundDeps, msg: StopOutputContext): Promise<void> {
  const { taskId } = msg
  // 中止信号不进队列：它的作用就是打断此刻正在跑的那一轮。
  // 审计轮（`review:`）在飞时一起中止，避免思考/判定继续输出。
  const workerKey = `worker:${msg.projectId}/${taskId}`
  const plannerKey = `review:${msg.projectId}/${taskId}`
  const workerInFlight = deps.runtime.progress(workerKey) !== undefined
  const plannerInFlight = deps.runtime.progress(plannerKey) !== undefined
  const wasRunning = workerInFlight || plannerInFlight

  // 先发起中止（不 await）、再发回执：回执往返期间到达的新消息也能立刻看到「已 stop」，
  // 不会被当成仍在思考而走插话回退合并。
  const abortPromise = settleWithin(
    STOP_ABORT_TIMEOUT_MS,
    Promise.all([
      deps.runtime
        .abort(workerKey)
        .catch(reportFailure(deps, msg, taskId, '/stop 中止工人会话')),
      ...(plannerInFlight
        ? [
            deps.runtime
              .abort(plannerKey)
              .catch(reportFailure(deps, msg, taskId, '/stop 中止审计会话')),
          ]
        : []),
    ]).then(() => undefined),
  )

  // 先回执再等中止结果：abort 最长要等 15 s，这期间用户不该只看到自己的消息。
  await deps.notify
    .sendText({
      projectId: msg.projectId,
      taskId,
      sourceId: `stop-ack:${msg.messageId}`,
      text: msg.ackText,
      ...mentionField(msg),
    })
    .catch(reportFailure(deps, msg, taskId, '/stop 回执'))

  const aborted = await abortPromise
  if (!aborted) {
    console.warn(`[stop] abort 超过 ${STOP_ABORT_TIMEOUT_MS}ms 未返回 task=${taskId}`)
  }

  // 只改阶段（等用户下一步），不碰文件、会话与消息。
  await deps.director.run(taskId, async () => {
    const charter = await deps.memory.readCharter(msg.projectId, taskId).catch(() => undefined)
    const lastTurn =
      deps.transcript.lastTurn(msg.projectId, taskId) ??
      deps.transcript.lastWorkerTurn(msg.projectId, taskId)
    if (!charter || !lastTurn) return
    await deps.commitOps(msg.projectId, taskId, [
      {
        op: 'merge',
        bucket: 'active-tasks',
        entry_key: taskId,
        body: await currentTaskBody(deps, msg.projectId, taskId),
        extra: {
          ...charter,
          phase: guardPhase(deps, {
            projectId: msg.projectId,
            taskId,
            sessionId: charter.worker_session_id,
            from: charter.phase,
            to: 'waiting_user',
          }),
        },
        source_ref: sourceRef(msg.projectId, taskId, lastTurn.turnSeq, lastTurn.createdAt),
      },
    ]).catch(reportFailure(deps, msg, taskId, '/stop 写回任务阶段'))
  })

  const text = wasRunning
    ? aborted
      ? '已停止本轮输出。已发出的消息和文件都保留；要撤回输出请发 /undo。'
      : `已发出停止信号，但执行层 ${STOP_ABORT_TIMEOUT_MS / 1000} 秒内未确认停止；已发出的消息和文件都保留，可再发 /stop。`
    : '当前没有正在输出的轮次。要撤回上一轮输出，请发 /undo。'
  await deps.notify
    .sendText({
      projectId: msg.projectId,
      taskId,
      sourceId: `stop:${msg.messageId}`,
      text,
      ...mentionField(msg),
    })
    .catch(reportFailure(deps, msg, taskId, '/stop 结果播报'))
}

/**
 * 此刻哪一侧在跑：工人轮 / 审计轮 / 空闲。
 *
 * 判定单一来源是 harness 的 `running` 表（`router.ts` 在 `run()` 里登记、`finally` 删），
 * 不猜章程、不看投递标记 —— `InboundMessage.deliveryMode` 就是个死标记：`lark/inbound.ts`
 * 算了它、编排层从不读它，正因为没人读，插话才会被当成新一轮排进 `director`。
 */
function inFlightStage(
  runtime: InboundDeps['runtime'],
  projectId: string,
  taskId: string,
): 'worker' | 'review' | 'idle' {
  if (runtime.progress(`worker:${projectId}/${taskId}`)) return 'worker'
  if (runtime.progress(`review:${projectId}/${taskId}`)) return 'review'
  return 'idle'
}

/**
 * 工人轮在跑时的「插话」：回退这一轮，把插话并进原话，立刻重开一棒。
 *
 * 为什么不排队：真实 harness（Copilot / codex / zcode）里用户在一轮的中途补一句话，
 * 得到的都是「撤回上一句 + 把两句并成一句重新提交」，而不是「等这一轮跑完再发下一条」。
 * 三家 harness 的轮中插话能力并不统一（只有 copilot 有 `mode:'immediate'` 的 steering），
 * 而体验必须统一，所以走三家都支持的路径：`/undo` 那套完整回退（git 文件快照还原 +
 * 工人会话 rewind + 撤回本轮飞书消息）→ 合并进原话 → 重发。
 *
 * 返回 `false` = 不按插话处理，交回原排队路径。不处理的情形：
 * - **审计阶段**（工人已输出、planner 在判）：`progress.json`、门禁、产物都已落盘，
 *   回退成本远大于收益（用户 2026-12-12 明确要求这种情况排队发）；
 * - 空闲：那就是普通的一条新消息，照常新增一条轮次；
 * - **已成链的第 k>1 棒**（最后一条轮次是工人）：`continueTask` 会从第 1 棒重新数，
 *   前面几棒的活白干、熔断计数器也跟着失真，宁可排队；
 * - **带附件**：附件要先迁进任务目录并入账，回退后旧路径可能已失效，宁可排队。
 */
async function interjectIntoRunningWorker(
  deps: InboundDeps,
  msg: InboundMessage,
  taskId: string,
  text: string,
): Promise<boolean> {
  if (msg.attachments.length > 0) return false
  if (inFlightStage(deps.runtime, msg.projectId, taskId) !== 'worker') return false
  // 状态检测：这一轮已经被 `/stop`（或 `/undo`）停掉时，下一条消息按普通消息发送，
  // 不再走「撤回 + 合并重发」；只有仍在思考（未 stop）的同一工人会话才先 stop 再合并重发。
  const workerKey = `worker:${msg.projectId}/${taskId}`
  if (deps.runtime.wasStopped?.(workerKey)) return false
  const last = deps.transcript.lastTurn(msg.projectId, taskId)
  if (last?.speakerRole !== 'user') return false

  // 回执先发：abort 最长要等 15 s、回退与撤回还要几秒，这期间用户不该只看到自己的消息。
  await deps.notify
    .sendText({
      projectId: msg.projectId,
      taskId,
      sourceId: `steer-ack:${msg.messageId}`,
      text: '收到，正在中止这一轮，把这句话并进原需求重发…（结果随后发）',
      ...mentionField(msg),
    })
    .catch(reportFailure(deps, msg, taskId, '插话回执'))

  // 中止信号**不进队列**（进了队列 = 等这一轮跑完再中止，插话就回到排队老路上）。
  const aborted = await settleWithin(
    STOP_ABORT_TIMEOUT_MS,
    deps.runtime
      .abort(`worker:${msg.projectId}/${taskId}`)
      .catch(reportFailure(deps, msg, taskId, '插话中止工人会话')),
  )
  if (!aborted) {
    console.warn(`[steer] abort 超过 ${STOP_ABORT_TIMEOUT_MS}ms 未返回，继续回退 task=${taskId}`)
  }

  // 与 `/undo` 同理：回退与重发必须排队 —— 被打断那一轮可能仍在收尾、仍在写轮次与流水。
  await deps.director.run(taskId, async () => {
    const say = async (body: string): Promise<void> => {
      await deps.notify
        .sendText({
          projectId: msg.projectId,
          taskId,
          sourceId: `steer:${msg.messageId}`,
          text: body,
          ...mentionField(msg),
        })
        .catch(reportFailure(deps, msg, taskId, '插话结果播报'))
    }
    const steerFailed =
      '这一轮已经中止，但自动插话失败了。\n👉 可以发 /undo 先回退再发一遍完整的消息。'

    const inFlight = await interruptedWorkerRoundRewindPoint(deps, msg.projectId, taskId)
    if (inFlight === undefined) {
      // 拿不到在飞轮的起点：按「上一棒」回退会连它一起删掉，宁可不退也不退错一轮。
      await say(steerFailed)
      return
    }
    const rewind = await rewindWorkerToEvent(deps, msg.projectId, taskId, inFlight)
    // 撤回本轮飞书消息；自己的回执与结果卡按 `sourceId` 排除。
    const recall = await recallRoundMessages(deps, msg, taskId, rewind.roundStartedAt, [
      'steer-ack',
      'steer',
    ])
    await stopRoundService(deps, msg.projectId, taskId, recall.serviceCards)
    // 回退没做干净就不重发：会话里还留着被打断的那一轮，重发等于在脏上下文上继续跑。
    if (!rewind.rewound) {
      await say(steerFailed)
      return
    }

    const merged = deps.transcript.mergeIntoLastTurn(msg.projectId, taskId, text)
    const charter = await deps.memory
      .readCharter(msg.projectId, taskId)
      .catch(reportFailure(deps, msg, taskId, '读取任务章程'))
    // 留痕而不是改写历史：回退重发不是一次新交接，只追加一行说明这一轮发生了什么。
    deps.transcript.appendHandoff(msg.projectId, taskId, {
      sessionId: merged?.sessionId ?? charter?.worker_session_id ?? `pending-${taskId}`,
      fromAgent: null,
      toAgent: null,
      verdict: 'REJECT',
      action: '插话回退重发',
      reason: rewind.note,
      ...(merged ? { sourceTurnSeq: merged.turnSeq } : {}),
    })
    await say('已把这句话并进原需求，重新发送。')

    // 不写 `waiting_user`：这里不是「等用户」，是立刻重开一棒；`continueTask` 自己会把
    // 非 active 的 phase 拉回 active。合并失败（最后一条已不是用户轮次）时退化成新增一条。
    // shortcut: 重发轮拿不到「原话那条消息」的附件块（形状与 `RawTurnRecord` 不同、不重建），
    // 要支持就在 `mergeIntoLastTurn` 里一并接 `RawTurnAttachment[]`。
    await continueTask(deps, msg, taskId, merged?.content ?? text, {
      recordUserTurn: merged === undefined,
    })
  })
  return true
}

/** 撤回触发的中止入参（飞书撤回事件不带发送者与话题，只有消息 id） */
export interface RecalledUserMessageInput {
  projectId: string
  taskId: string
  messageId: string
  userId?: string
  senderName?: string
}

/**
 * 用户撤回了话题内**最后一条**用户消息 = 撤回，与 `/undo` 同一条流水线。
 *
 * 中间消息由调用方（lark 层）过滤，这里不再判。任务已结单则没有可回滚的东西。
 */
export async function handleRecalledUserMessage(
  deps: InboundDeps,
  input: RecalledUserMessageInput,
): Promise<void> {
  const charter = await deps.memory.readCharter(input.projectId, input.taskId)
  if (!charter) return
  await undoTask(deps, {
    ...input,
    ackText: '收到消息撤回，正在撤回本轮输出…（结果随后发）',
  })
}

/**
 * 入口处理。
 *
 * 指令一律短路；`card_action` 不在这里处理（走 `merge-decision`）。
 */
export async function handleInbound(
  deps: InboundDeps,
  msg: InboundMessage,
): Promise<InboundOutcome> {
  if (msg.kind === 'card_action') return { kind: 'ignored' }
  if (!msg.text.trim() && msg.attachments.length === 0) return { kind: 'ignored' }

  const command = resolveCommand(msg.text, { hasTask: Boolean(msg.taskId) })
  if (command) {
    await handleCommand(deps, msg, command)
    return { kind: 'command', ...(msg.taskId ? { taskId: msg.taskId } : {}) }
  }

  // ★ 初始化闸门（docs/orchestration.md §3.3）：没有 `project-position` 一律走初始化任务。
  //
  // 位置必须在指令短路之后：否则用户被卡在初始化里时，连 `/help` `/reinit` 都发不出去。
  // 判定零 LLM、零猜测；用户原话只作为 `<user_message>` 数据投递，改变不了固定剧本。
  const initialized = isProjectInitialized(
    await deps.memory.listActive('L1', msg.projectId, 'project-memory'),
  )
  if (!initialized) {
    // 项目未初始化期间只允许**一个**初始化任务：找到就沿用它，找不到才新建。
    const bootstrapTask = findBootstrapTask(
      await deps.memory.listActive('L1', msg.projectId, 'active-tasks'),
    )

    if (bootstrapTask && msg.taskId === bootstrapTask.entryKey) {
      const taskId = bootstrapTask.entryKey
      // 工人轮在跑时插话 = 回退重发（见 `interjectIntoRunningWorker`），不排队。
      if (await interjectIntoRunningWorker(deps, msg, taskId, msg.text)) {
        return { kind: 'attached', taskId }
      }
      await deps.director.run(taskId, () => continueTask(deps, msg, taskId, msg.text))
      return { kind: 'attached', taskId }
    }

    // 还没有初始化任务、消息也落在话题外：这就是「触发初始化」的那条，新建它
    if (!bootstrapTask && !msg.taskId && !msg.topicId) {
      const taskId = await createTask(deps, msg, BOOTSTRAP_TASK_TITLE, { bootstrap: true })
      return taskId ? { kind: 'created', taskId } : { kind: 'ignored' }
    }

    // 落到别处（群里 / 别的任务话题）：**只回一句**，不落盘、不推进、不新建任务或话题。
    // 用户 2026-11-30 明确要求：未初始化期间这些文本本地不留任何记录。
    await deps.notify.askUser({
      projectId: msg.projectId,
      ...(msg.taskId ? { taskId: msg.taskId } : {}),
      target: replyTargetFrom(msg),
      userId: msg.userId,
      ...(msg.senderName ? { userName: msg.senderName } : {}),
      text: bootstrapTask ? bootstrapBusyNotice(bootstrapTask) : BOOTSTRAP_START_OUTSIDE_NOTICE,
    })
    return { kind: 'ignored' }
  }

  if (msg.taskId) {
    const taskId = msg.taskId
    // 工人轮在跑时插话 = 回退重发（见 `interjectIntoRunningWorker`），不排队。
    if (await interjectIntoRunningWorker(deps, msg, taskId, msg.text)) {
      return { kind: 'attached', taskId }
    }
    await deps.director.run(taskId, () => continueTask(deps, msg, taskId, msg.text))
    return { kind: 'attached', taskId }
  }

  // 话题内但未命中活跃任务绑定（如已结单旧话题或普通话题）：不走项目包工头，原话题提示回群主聊天
  if (msg.topicId) {
    await deps.notify.askUser({
      projectId: msg.projectId,
      target: replyTargetFrom(msg),
      userId: msg.userId,
      ...(msg.senderName ? { userName: msg.senderName } : {}),
      text: UNBOUND_TOPIC_NOTICE,
    })
    return { kind: 'ignored' }
  }

  // 话题外：归属判定
  const snapshotList = await deps.memory.listActive('L1', msg.projectId, 'active-tasks')
  // 判定依据是「每个任务已经干到哪了」：任务清单本身在记忆段的 `active-tasks` 里已有，
  // 再塞一份进章程段只是重复。`progress.json` 每棒都在变，而标题看不出进展。
  const progressStore = deps.progress
  const progressText = progressStore
    ? renderProgressForRouter(
        await Promise.all(
          snapshotList.map(async (entry) => {
            const snapshot = await progressStore.read(msg.projectId, entry.entryKey)
            return { taskId: entry.entryKey, title: entry.title, done: snapshot.done, todos: snapshot.todos }
          }),
        ),
      )
    : ''
  const chooserPrompt = buildHandoffPrompt({
    action: 'user',
    toAgent: 'router',
    memoryText: await deps.memory.renderFor('router', { projectId: msg.projectId }),
    ...(progressText ? { progressText } : {}),
    expectedOutput: '判断这条消息是并入已有任务还是新建任务',
    userMessage: msg.text,
    instruction: 'mode=attach_or_create',
    // 判定规则与输出协议只写在 `router.md` 里；不注入等于模型靠一句话猜格式。
    ...(deps.routerRoleBlock ? { roleBlock: deps.routerRoleBlock } : {}),
  })

  const decision = await decideProject(deps.runtime, {
    projectId: msg.projectId,
    prompt: chooserPrompt,
    ...(deps.toolsFor(msg.projectId, 'router') ? { tools: deps.toolsFor(msg.projectId, 'router') } : {}),
  })

  // 白名单校验：attach 的 task_id 必须真在活跃任务清单里。
  // 零活跃任务或模型把标题误填进 task_id 时无条件降级为 create，防止 sendToTask 无绑定炸毁整条消息。
  const validTaskIds = new Set(snapshotList.map((e) => e.entryKey))
  if (decision.decision === 'attach' && decision.task_id && validTaskIds.has(decision.task_id)) {
    const taskId = decision.task_id
    // 话题外发的消息要在旧任务话题内复述一条，否则用户看不到上下文（逐字投递，零改写）
    await deps.taskTopic.relay({ projectId: msg.projectId, taskId, text: msg.text })
    // 暂存附件原子迁入目标任务目录并入账，再刷新当轮附件路径（ORC-IN-04）
    const promotedMsg = await promoteStagedAttachmentsIfNeeded(deps, msg, taskId)
    await deps.director.run(taskId, () => continueTask(deps, promotedMsg, taskId, promotedMsg.text))
    return { kind: 'attached', taskId }
  }

  const fallbackTitle = decision.title ?? decision.task_id ?? msg.text
  const taskId = await createTask(deps, msg, fallbackTitle)
  return taskId ? { kind: 'created', taskId } : { kind: 'ignored' }
}

async function handleCommand(
  deps: InboundDeps,
  msg: InboundMessage,
  command: NonNullable<ReturnType<typeof resolveCommand>>,
): Promise<void> {
  if (command.kind === 'unknown') {
    await deps.notify.askUser({
      projectId: msg.projectId,
      ...(msg.taskId ? { taskId: msg.taskId } : {}),
      target: replyTargetFrom(msg),
      userId: msg.userId,
      text: `未知指令 /${command.cmd.name}。\n${helpText()}`,
    })
    return
  }
  if (command.kind === 'scope-violation') {
    await deps.notify.askUser({
      projectId: msg.projectId,
      target: replyTargetFrom(msg),
      userId: msg.userId,
      text: `/${command.cmd.name} 只能在任务话题内使用。`,
    })
    return
  }

  const taskId = msg.taskId
  if (command.cmd.name === 'help') {
    await deps.notify.askUser({
      projectId: msg.projectId,
      ...(taskId ? { taskId } : {}),
      target: replyTargetFrom(msg),
      userId: msg.userId,
      text: helpText(),
    })
    return
  }

  // `/perms` `/outbox` 是项目级指令：话题内外都要能答
  if (command.cmd.name === 'perms') {
    const text = await describePermissions(deps, msg.projectId)
    await deps.notify.askUser({
      projectId: msg.projectId,
      ...(taskId ? { taskId } : {}),
      target: replyTargetFrom(msg),
      userId: msg.userId,
      text,
      format: 'markdown',
    })
    return
  }

  if (command.cmd.name === 'outbox') {
    const text = describeOutbox(deps, msg.projectId)
    await deps.notify.askUser({
      projectId: msg.projectId,
      ...(taskId ? { taskId } : {}),
      target: replyTargetFrom(msg),
      userId: msg.userId,
      text,
    })
    return
  }

  // `/default`：本任务回归通用默认单角色工作流。后面的文字就是本轮输入。
  // 位置在 `!taskId` 早退之前：话题外也必须能用（开新任务）。
  if (command.cmd.name === 'default') {
    const rest = command.cmd.rest
    if (taskId) {
      const switched = await switchTaskToDefaultWorkflow(deps, msg, taskId, rest)
      if (switched && rest) await continueTask(deps, msg, taskId, rest)
      return
    }
    if (!rest) {
      await deps.notify.askUser({
        projectId: msg.projectId,
        target: replyTargetFrom(msg),
        userId: msg.userId,
        text: '用法：/default <这一轮要做的事>。话题内发 = 当前任务改用默认工作流；话题外发 = 新建一个用默认工作流的任务。',
      })
      return
    }
    await createTask(deps, msg, rest, { workflowOverride: 'default', userText: rest })
    return
  }

  if (!taskId) return

  if (command.cmd.name === 'force-settle') {
    if (!deps.settleTask) {
      await deps.notify.askUser({
        projectId: msg.projectId,
        taskId,
        userId: msg.userId,
        text: '强制结算未接入，请检查服务装配。',
      })
      return
    }
    // 先回执再干活：abort、门禁、基线对齐都可能在跑，不能让用户只看到「发了指令没反应」
    await deps.notify
      .sendText({
        projectId: msg.projectId,
        taskId,
        sourceId: `force-settle-ack:${msg.messageId}`,
        text: '收到 /force-settle，正在中止当前轮、重跑检查项并对齐基线…',
        ...mentionField(msg),
      })
      .catch(reportFailure(deps, msg, taskId, '/force-settle 回执'))

    const result = await deps.settleTask({
      projectId: msg.projectId,
      taskId,
      mode: 'card',
      sourceId: msg.messageId,
      operatorId: msg.userId,
      abortWorker: true,
      rewindLatestWorker: true,
    })
    if (result.status === 'failed') {
      await deps.notify.sendText({
        projectId: msg.projectId,
        taskId,
        sourceId: `force-settle:${msg.messageId}`,
        text: [
          `⚠️ 强制结算失败：${result.message}`,
          '👉 建议操作：任务产出没有丢，可以重发 `/force-settle` 再试着强制结算一次。或者去网页面板直接强制提交或驳回，跳过结算。',
        ].join('\n'),
        ...mentionField(msg),
      })
      // 门禁越界不再拦结算，也不再补卡：失败详情已经写在合并卡的提醒区里
    }
    // blocked（基线脏）的基线处理卡由 settleTask 自己发，这里不再补文本
    // merged / rejected 由 merge-decision 自己播报结单，这里只补「卡已发出」这一种
    if (result.status === 'card') {
      await deps.notify
        .sendText({
          projectId: msg.projectId,
          taskId,
          sourceId: `force-settle-card:${msg.messageId}`,
          text: '✅ 基线检查已通过，合并卡片发送中，请等待卡片发送并选择批准 / 打回（驳回请手打 /reject）。',
          ...mentionField(msg),
        })
        .catch(reportFailure(deps, msg, taskId, '/force-settle 发卡回执'))
    }
    return
  }

  if (command.cmd.name === 'status') {
    const text = await describeStatus(deps, msg.projectId, taskId)
    await deps.notify.sendText({
      projectId: msg.projectId,
      taskId,
      sourceId: `status:${msg.messageId}`,
      text,
      ...mentionField(msg),
    })
    return
  }

  if (command.cmd.name === 'reinit') {
    // 初始化状态的真源只有 `calibration.project-position`：重置 = 把它置为 invalidated。
    // 下一条普通消息会重新命中初始化闸门，进入固定剧本。
    const target = pickProjectPosition(
      await deps.memory.listActive('L1', msg.projectId, 'project-memory'),
    )
    if (target) {
      const charter = await deps.memory.readCharter(msg.projectId, taskId)
      const userTurn = deps.transcript.appendTurn(msg.projectId, taskId, {
        sessionId: charter?.worker_session_id ?? `pending-${taskId}`,
        speakerRole: 'user',
        content: '/reinit',
      })
      const ops: MemoryOp[] = [
        buildResetProjectPositionOp(
          '用户 /reinit 主动重置初始化状态',
          sourceRef(msg.projectId, taskId, userTurn.turnSeq, userTurn.createdAt),
        ),
      ]
      await deps
        .commitOps(msg.projectId, taskId, ops)
        .catch(reportFailure(deps, msg, taskId, '/reinit 重置初始化状态'))
    }
    await deps.notify.sendText({
      projectId: msg.projectId,
      taskId,
      sourceId: `reinit:${msg.messageId}`,
      text: target
        ? '已重置初始化状态。下一条消息会重新进入初始化（项目定位 → 工作流）。'
        : '当前项目尚未初始化，无需重置。',
      ...mentionField(msg),
    })
    return
  }

  if (command.cmd.name === 'stop') {
    // 用户实际输入的叫法（`/stop`），回执里原样带出
    const typed = (command.cmd.raw.split(/\s+/)[0] ?? '/stop').split('@')[0] ?? '/stop'
    await stopOutputTask(deps, {
      projectId: msg.projectId,
      taskId,
      messageId: msg.messageId,
      ...(msg.userId ? { userId: msg.userId } : {}),
      ...(msg.senderName ? { senderName: msg.senderName } : {}),
      ackText: `收到 ${typed}，正在停止本轮输出…`,
    })
    return
  }

  if (command.cmd.name === 'undo') {
    // 用户实际输入的叫法（`/undo`、`/回退`、`/撤回`），回执里原样带出
    const typed = (command.cmd.raw.split(/\s+/)[0] ?? '/undo').split('@')[0] ?? '/undo'
    await undoTask(deps, {
      projectId: msg.projectId,
      taskId,
      messageId: msg.messageId,
      ...(msg.userId ? { userId: msg.userId } : {}),
      ...(msg.senderName ? { senderName: msg.senderName } : {}),
      ackText: `收到 ${typed}，正在撤回本轮输出…（结果随后发）`,
    })
    return
  }

  if (command.cmd.name === 'reset') {
    const request = parseResetArgs(command.cmd.args)
    await deps.runtime.restart(msg.projectId, plannerSessionKey(msg.projectId, taskId))
    await deps.runtime.restart(msg.projectId, charterSessionKey(msg.projectId, taskId))
    await deps.runtime.restart(msg.projectId, `worker:${msg.projectId}/${taskId}`)
    const charter = await deps.memory.readCharter(msg.projectId, taskId)
    const lastTurn = deps.transcript.lastTurn(msg.projectId, taskId)
    if (charter && lastTurn) {
      await deps.commitOps(msg.projectId, taskId, [
        {
          op: 'merge',
          bucket: 'active-tasks',
          entry_key: taskId,
          // 重开只改阶段/计数器，任务目标正文原样带回
          body: await currentTaskBody(deps, msg.projectId, taskId),
          extra: {
            ...charter,
            phase: guardPhase(deps, {
              projectId: msg.projectId,
              taskId,
              sessionId: charter.worker_session_id,
              from: charter.phase,
              to: 'active',
            }),
            counters: { auto_restart: 0, reject_streak: 0, gate_fail_streak: 0 },
            ...(request.tier === 'all' ? { confirmed_facts: [] } : {}),
            ...(request.tier === 'all' && request.purgeDeviationPatterns
              ? { deviation_patterns: [] }
              : {}),
          },
          source_ref: sourceRef(msg.projectId, taskId, lastTurn.turnSeq, lastTurn.createdAt),
        },
      ])
    }
    await deps.notify.sendWorktreeCard({
      projectId: msg.projectId,
      taskId,
      title: `已重开（${request.tier}）。新会话已建立。`,
      body: withOpeningNotice('', deps.worktreePathFor(msg.projectId, taskId)),
    })
    return
  }

  if (command.cmd.name === 'reject') {
    if (!deps.settleTask) {
      await deps.notify.askUser({
        projectId: msg.projectId,
        taskId,
        userId: msg.userId,
        text: '驳回未接入，请检查服务装配。',
      })
      return
    }
    // 已结单 / 不存在的任务没有可驳回的东西；先答清楚，别让底层去关一个空任务。
    const active = await deps.memory.listActive('L1', msg.projectId, 'active-tasks')
    if (!active.some((entry) => entry.entryKey === taskId)) {
      await deps.notify.sendText({
        projectId: msg.projectId,
        taskId,
        sourceId: `reject:${msg.messageId}`,
        text: '这个任务已经结单或不存在，没有可驳回的内容。',
        ...mentionField(msg),
      })
      return
    }
    const typed = (command.cmd.raw.split(/\s+/)[0] ?? '/reject').split('@')[0] ?? '/reject'
    // 先回执再干活：清理工作区、释放会话可能要一会儿，不能让用户以为指令没反应。
    await deps.notify
      .sendText({
        projectId: msg.projectId,
        taskId,
        sourceId: `reject-ack:${msg.messageId}`,
        text: `收到 ${typed}，正在驳回任务并清理工作区…（结果随后发）`,
        ...mentionField(msg),
      })
      .catch(reportFailure(deps, msg, taskId, '/reject 回执'))
    const result = await deps.settleTask({
      projectId: msg.projectId,
      taskId,
      mode: 'reject',
      sourceId: msg.messageId,
      ...(msg.userId ? { operatorId: msg.userId } : {}),
      // 驳回 = 作废任务：正在跑的这一棒也一并中止，不必等它跑完。
      abortWorker: true,
    })
    if (result.status !== 'rejected') {
      await deps.notify
        .sendText({
          projectId: msg.projectId,
          taskId,
          sourceId: `reject:${msg.messageId}`,
          text: `驳回未完成：${result.message}`,
          ...mentionField(msg),
        })
        .catch(reportFailure(deps, msg, taskId, '/reject 结果播报'))
    }
    return
  }

  if (command.cmd.name === 'verbose') {
    if (!deps.setTaskVerbose) {
      await deps.notify.askUser({
        projectId: msg.projectId,
        taskId,
        userId: msg.userId,
        text: '播报控制项未接入（缺少任务级覆盖的写入口）。',
      })
      return
    }
    const arg = (command.cmd.args[0] ?? '').toLowerCase()
    if (arg !== 'on' && arg !== 'off') {
      await deps.notify.askUser({
        projectId: msg.projectId,
        taskId,
        userId: msg.userId,
        text: '用法：/verbose on|off（on = 每轮完整播报；off = 每轮只发工人行 + 判定词）',
      })
      return
    }
    await deps.setTaskVerbose(msg.projectId, taskId, arg === 'on')
    const detail = (await deps.detailFor?.(msg.projectId, taskId)) ?? 'full'
    await deps.notify.sendText({
      projectId: msg.projectId,
      taskId,
      sourceId: `verbose:${msg.messageId}`,
      text:
        detail === 'full'
          ? '已切到完整播报（每轮附检查项摘要与任务要求变更）。'
          : '已切到精简播报（每轮只发工人行 + 判定词；仍每轮都发）。',
      ...mentionField(msg),
    })
    return
  }

  // 已登记但没有实现的指令也必须回一句：静默会让用户以为消息丢了
  await deps.notify.askUser({
    projectId: msg.projectId,
    taskId,
    userId: msg.userId,
    text: `/${command.cmd.name} 已登记但尚未实现。\n${helpText()}`,
  })
}

/** `/perms`：项目 Bot 的权限预检（未接入通信层时如实说明） */
export async function describePermissions(
  deps: Pick<InboundDeps, 'channel'>,
  projectId: string,
): Promise<string> {
  if (!deps.channel) return '权限预检未接入（通信层未提供只读状态端口）。'
  const result = await inspectPermissions(deps, projectId, 'fresh')
  if (!result) return '权限预检未接入（通信层未提供只读状态端口）。'
  return renderPermissionReport(result)
}

/** `/outbox`：连接状态与出站队列积压（未接入通信层时如实说明） */
export function describeOutbox(
  deps: Pick<InboundDeps, 'channel'>,
  projectId: string,
): string {
  const status = deps.channel?.status(projectId)
  if (!status) return '出站队列查询未接入（通信层未提供只读状态端口）。'
  const lastError = status.lastError ? ` · 最近错误 ${status.lastError.message}` : ''
  return `通道 ${status.status} · 待补发 ${status.pendingOutboxCount} 条 · 连续重连 ${status.reconnectAttempts} 次${lastError}`
}

function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return rest === 0 ? `${minutes}m` : `${minutes}m${rest}s`
}

/**
 * `/status`：章程 + **运行时**（harness 侧到底在不在跑）+ 最近一轮 + 最近交接是否已播报。
 *
 * 后三项是 2026-11-30 补的：当时用户问「任务卡在这不动了」，只看章程（角色 / 计数器）
 * 完全看不出「工人正在跑」「跑完了但播报被去重吞掉」这两种截然不同的情况。
 *
 * 全部只读，零 LLM。
 */
export async function describeStatus(
  deps: Pick<InboundDeps, 'memory' | 'transcript' | 'runtime' | 'worktreePathFor'>,
  projectId: string,
  taskId: string,
): Promise<string> {
  const lines: string[] = []
  const charter = await deps.memory.readCharter(projectId, taskId)
  lines.push(
    charter
      ? `[planner] 当前角色 ${charter.current_agent || '-'}・ 重开 ${charter.counters.auto_restart} /驳回 ${charter.counters.reject_streak}`
      : '[planner] 该任务还没有任务要求。',
  )

  const workerProgress = deps.runtime.progress(`worker:${projectId}/${taskId}`)
  const reviewProgress = deps.runtime.progress(`review:${projectId}/${taskId}`)
  if (workerProgress) {
    lines.push(
      `运行状态：工人进行中（${formatElapsed(workerProgress.elapsedMs)}，工具调用 ${workerProgress.toolCalls} 次）`,
    )
  } else if (reviewProgress) {
    lines.push(
      `运行状态：判定进行中（${formatElapsed(reviewProgress.elapsedMs)}，工具调用 ${reviewProgress.toolCalls} 次）`,
    )
  } else {
    lines.push('运行状态：空闲（没有在跑的会话）')
  }

  const lastTurn = deps.transcript.lastTurn(projectId, taskId)
  if (lastTurn) {
    const who = lastTurn.workerName ? `${lastTurn.speakerRole} (${lastTurn.workerName})` : lastTurn.speakerRole
    lines.push(`最近一轮：第${lastTurn.turnSeq}轮 ${who}・${lastTurn.createdAt}`)
  }

  const lastHandoff = deps.transcript.lastHandoff(projectId, taskId)
  if (lastHandoff) {
    // 播报去重键只用落库的 handoff_seq，与 `Notifier.sendHandoff` 同口径
    const sent = deps.transcript.getEffect(
      projectId,
      taskId,
      computeEffectKey({
        projectId,
        taskId,
        step: 'send-handoff',
        sourceId: String(lastHandoff.handoffSeq),
        ordinal: 0,
      }),
    )
    lines.push(
      `最近交接：第${lastHandoff.handoffSeq}次 ${lastHandoff.verdict} / ${lastHandoff.action} — ` +
        (sent ? '已播报' : '**未播报**（交接已落库但没发出去，链路断了）'),
    )
  }

  if (charter?.next_step) lines.push(`下一步：${charter.next_step}`)
  return `${lines.join('\n')}\n\n临时工作目录：\`${deps.worktreePathFor(projectId, taskId)}\``
}

/**
 * `/undo` 的回退（§4.1 步骤 2）。
 *
 * 两半各自独立、各自降级：
 * - **会话**：只回退工人会话（任务会话的回退点没有落库）。事件 id 只从
 *   `flow_effects`（`runWorkerRound` 登记）取回，用 `turn_seq` 重算 `effectKey`，不猜 id。
 * - **文件**：用本棒开始前拍的 git 快照还原（`git/snapshot.ts`），不再依赖 harness 的
 *   文件还原能力 —— 这是换 zcode 后仍要成立的那一半。
 *
 * 会话回退点不可用时仍然还原文件（快照独立存在），只有两样都做不到才如实说「未回退」。
 */
export async function rewindWorkerToTurnStart(
  deps: Pick<InboundDeps, 'runtime' | 'transcript' | 'git'>,
  projectId: string,
  taskId: string,
  turnSeq: number | undefined,
): Promise<RewindResult> {
  if (turnSeq === undefined) {
    return { rewound: false, note: '已中止（该任务还没有可回退的轮次）。' }
  }
  const eventId = rewindPointForTurn(deps, projectId, taskId, turnSeq)
  return rewindWorkerRound(deps, projectId, taskId, eventId)
}

/** `/undo` 回退结果。`roundStartedAt` = 本轮开始前的快照时间（撤回本轮消息的时间窗起点）。 */
export interface RewindResult {
  rewound: boolean
  note: string
  /** 工作区文件是否真的还原到了本棒开始前 */
  filesRestored?: boolean
  /**
   * ISO；只在**真的还原了**本棒快照时出现。
   *
   * 不从 `flow_effects` 的历史快照兜底：快照被上一次中止消费后，同一条指令
   * 再发一次不该把上次的回执与结果当成本轮产出撤掉。拿不到就留空，
   * 调用方如实说「无法确定本轮起点」。
   */
  roundStartedAt?: string
}

/**
 * 某一棒开始前的工作区快照（`runWorkerRound` 记进 `flow_effects` 的 `snapshot`）。
 *
 * 偏离重开要「还原**对应棒**」而不是「最近一次」：同一 inbound 跑过好几棒时，
 * 落盘记录早被下一棒覆盖了。字段不全就返回 `undefined`（宁可不还原，也不猜）。
 */
function snapshotForTurn(
  deps: Pick<InboundDeps, 'transcript'>,
  projectId: string,
  taskId: string,
  turnSeq: number,
): WorktreeSnapshot | undefined {
  const effect = deps.transcript.getEffect(
    projectId,
    taskId,
    computeEffectKey({
      projectId,
      taskId,
      step: 'snapshot',
      sourceId: String(turnSeq),
      ordinal: 0,
    }),
  )
  const payload = effect?.payload
  if (payload === undefined) return undefined
  const { commitOid, treeOid, baseOid, takenAt, untracked } = payload
  if (
    typeof commitOid !== 'string' ||
    typeof treeOid !== 'string' ||
    typeof baseOid !== 'string' ||
    typeof takenAt !== 'string' ||
    !Array.isArray(untracked)
  ) {
    return undefined
  }
  return {
    commitOid,
    treeOid,
    baseOid,
    takenAt,
    untracked: untracked.filter((item): item is string => typeof item === 'string'),
  }
}

/** 某一轮的回退点事件 id：只从 `flow_effects` 取回，不猜。 */
function rewindPointForTurn(
  deps: Pick<InboundDeps, 'transcript'>,
  projectId: string,
  taskId: string,
  turnSeq: number,
): string | undefined {
  const effect = deps.transcript.getEffect(
    projectId,
    taskId,
    computeEffectKey({
      projectId,
      taskId,
      step: 'rewind-point',
      sourceId: String(turnSeq),
      ordinal: 0,
    }),
  )
  return typeof effect?.payload['eventId'] === 'string' ? effect.payload['eventId'] : undefined
}

/**
 * 被**中止**的那一轮的起点事件 id（`/force-settle` 用）。
 *
 * 中止轮不落 `raw_turns` —— 轮次与 `rewind-point` 都是 `runWorkerRound` 返回后才写的，
 * 所以 `lastWorkerTurn` 拿到的是**上一棒已完成轮**。按它回退会把上一棒的产出一起删掉
 * （2026-12-02 实机事故：`/force-settle` 把最后一棒的 `AGENTS.md` / `package.json` /
 * `public/` / `server/` 全删了，随后门禁自然不过、结算失败）。
 *
 * 在飞那一轮的起点只存在于会话侧：中止之后 `listRewindPoints()` 的最后一点。
 * 它与已完成轮记录的点相同 = 根本没有在飞的轮次，返回 `undefined`（什么都不退）。
 * 取不到会话历史、或无法确认「更新」时同样返回 `undefined` —— **宁可不退，也不退错一轮**。
 */
export async function interruptedWorkerRoundRewindPoint(
  deps: Pick<InboundDeps, 'runtime' | 'transcript'>,
  projectId: string,
  taskId: string,
): Promise<string | undefined> {
  let latest: string | undefined
  try {
    const points = await deps.runtime.listRewindPoints(
      projectId,
      `worker:${projectId}/${taskId}`,
    )
    if (points.unavailableReason === undefined) latest = points.points.at(-1)?.eventId
  } catch {
    return undefined
  }
  if (latest === undefined) return undefined
  const lastWorker = deps.transcript.lastWorkerTurn(projectId, taskId)
  if (!lastWorker) return latest
  const recorded = rewindPointForTurn(deps, projectId, taskId, lastWorker.turnSeq)
  return recorded === undefined || recorded === latest ? undefined : latest
}

/**
 * 回退工人会话与工作区文件。不抛错，失败如实返回。
 *
 * `eventId` 可以缺省（无法确认在飞轮次时）：会话不动，**文件仍还原到本棒快照**。
 * 会话回退用 `conversation` 模式 —— 文件由 git 快照负责，两套文件还原不能叠加执行。
 */
export async function rewindWorkerToEvent(
  deps: Pick<InboundDeps, 'runtime' | 'git'>,
  projectId: string,
  taskId: string,
  eventId: string | undefined,
): Promise<RewindResult> {
  return rewindWorkerRound(deps, projectId, taskId, eventId)
}

/** `rewindWorkerToEvent` / `rewindWorkerToTurnStart` 的共同实现。 */
async function rewindWorkerRound(
  deps: Pick<InboundDeps, 'runtime' | 'git'>,
  projectId: string,
  taskId: string,
  eventId: string | undefined,
): Promise<RewindResult> {
  const problems: string[] = []
  let conversation: 'ok' | 'unavailable' | 'skipped' = 'skipped'

  if (eventId !== undefined) {
    try {
      const result = await deps.runtime.rewind(
        projectId,
        `worker:${projectId}/${taskId}`,
        eventId,
        'conversation',
      )
      if (result.outcome === 'success') conversation = 'ok'
      else {
        conversation = 'unavailable'
        problems.push(`回退失败（${result.outcome}）`)
      }
    } catch (error) {
      conversation = 'unavailable'
      problems.push(`回退失败（${error instanceof Error ? error.message : String(error)}）`)
    }
  }

  let files: 'restored' | 'absent' | 'failed' = 'absent'
  let roundStartedAt: string | undefined
  const git = deps.git
  if (git !== undefined) {
    try {
      const restored = await git.restoreRoundSnapshot(projectId, taskId)
      if (restored.status === 'restored') {
        files = 'restored'
        roundStartedAt = restored.snapshot.takenAt
      }
    } catch (error) {
      files = 'failed'
      problems.push(`文件回退失败（${error instanceof Error ? error.message : String(error)}）`)
    }
  }

  if (problems.length === 0 && (conversation === 'ok' || files === 'restored')) {
    const parts = [
      conversation === 'ok' ? '会话已回退' : '会话未动（在飞轮次不可确认）',
      files === 'restored' ? '文件已还原到这一轮开始前' : '没有可用的工作区快照',
    ]
    return {
      rewound: true,
      note: `已中止并回退本轮，${parts.join('，')}。`,
      filesRestored: files === 'restored',
      ...(roundStartedAt !== undefined ? { roundStartedAt } : {}),
    }
  }
  if (problems.length > 0) {
    return {
      rewound: false,
      note: `${problems.join('；')}，已停在当前状态，请检查后 /reset。`,
      ...(roundStartedAt !== undefined ? { roundStartedAt } : {}),
    }
  }
  return {
    rewound: false,
    note: '已中止，但本轮起点与工作区快照都不可用，未回退文件。请检查后 /reset。',
    ...(roundStartedAt !== undefined ? { roundStartedAt } : {}),
  }
}

/**
 * 撤回本轮在飞书发出的消息（播报卡 / 服务启动卡 / 合并卡 / 产物图文件）。
 *
 * 只撤「本棒快照时间之后」的消息，所以上一轮的播报不会被连带撤掉；本次指令的
 * 回执按 `sourceId` 排除。撤回失败**不推翻**回退结论：回退与撤回是两件事，
 * 一件失败不能把另一件的真实结果改写成成功或失败。
 *
 * `ownPrefixes`：本次触发者的幂等键前缀（`/undo` 用缺省的 `undo-ack`/`undo`，
 * 插话用 `steer-ack`/`steer`）—— 自己的回执与结果卡也在时间窗内，不该被自己撤掉。
 */
async function recallRoundMessages(
  deps: Pick<InboundDeps, 'channel'>,
  msg: Pick<InboundMessage, 'projectId' | 'messageId'>,
  taskId: string,
  since: string | undefined,
  ownPrefixes: readonly [string, string] = ['undo-ack', 'undo'],
): Promise<{ note: string; serviceCards: number }> {
  const recall = deps.channel?.recallTaskMessages
  if (recall === undefined) return { note: '本轮消息撤回未接入。', serviceCards: 0 }
  if (since === undefined) return { note: '无法确定本轮起点，未撤回本轮消息。', serviceCards: 0 }
  try {
    const result = await recall({
      projectId: msg.projectId,
      taskId,
      since,
      excludeSourceIds: ownPrefixes.map((prefix) => `${prefix}:${msg.messageId}`),
    })
    if (result.recalled === 0 && result.failed === 0) {
      return { note: '本轮没有可撤回的飞书消息。', serviceCards: result.serviceCards }
    }
    const parts = [`已撤回 ${result.recalled} 条本轮消息`]
    if (result.failed > 0) {
      parts.push(`${result.failed} 条未撤回（可能超过飞书撤回时限）`)
    }
    return { note: parts.join('，') + '。', serviceCards: result.serviceCards }
  } catch (error) {
    return {
      note: `本轮消息撤回失败：${error instanceof Error ? error.message : String(error)}。`,
      serviceCards: 0,
    }
  }
}

/**
 * 撤回服务启动卡时停掉本轮启动的进程。
 *
 * `serviceCards === 0` = 本轮没发过服务卡，不动任务端口（避免误杀上一轮仍在跑的服务）。
 * 端口只认章程里的 `web_port`（与建卡、结单回收同一真源），不从消息里猜。
 */
async function stopRoundService(
  deps: Pick<InboundDeps, 'memory' | 'killServicePort'>,
  projectId: string,
  taskId: string,
  serviceCards: number,
): Promise<string | undefined> {
  if (serviceCards === 0) return undefined
  const charter = await deps.memory.readCharter(projectId, taskId).catch(() => undefined)
  const port = charter?.web_port
  if (port === undefined) {
    return '服务启动卡已撤回，但章程里没有端口记录，进程可能仍在运行。'
  }
  const kill = deps.killServicePort
  if (kill === undefined) {
    return `服务启动卡已撤回，但停止服务未接入（端口 ${port} 可能仍在运行）。`
  }
  try {
    const pids = await kill(port)
    return pids.length > 0
      ? `已停掉本轮启动的服务（端口 ${port}，进程 ${pids.join('、')}）。`
      : `服务启动卡已撤回；端口 ${port} 上本来就没有正在运行的进程。`
  } catch (error) {
    return `服务启动卡已撤回，但停止服务失败：${
      error instanceof Error ? error.message : String(error)
    }。`
  }
}

/**
 * 工人一轮之后同步门禁（§8.0）。
 *
 * 工人可能在任意一轮写 `gates.json`（也可能永远不写），所以**每棒都读一次**：
 * 代码机械校验后直接执行（不再落 `checklist.md`）—— 本棒的审计立刻能拿到
 * `gate_result`。校验问题只记流水（`action = '门禁条目被忽略'`），不中断任务、
 * 不打回工人、不重开：那只会烧钱，而且真强制不了。
 */
export async function syncGatesForRound(
  deps: Pick<InboundDeps, 'worktreePathFor' | 'transcript'>,
  msg: Pick<InboundMessage, 'projectId'>,
  taskId: string,
  snapshot: TaskSnapshot,
  turn: { turnSeq: number; createdAt: string },
): Promise<{ gateTypes: string[] }> {
  const worktreePath = deps.worktreePathFor(msg.projectId, taskId)
  const result = await syncGatesFromWorktree({ worktreePath })

  if (result.problems.length > 0) {
    deps.transcript.appendHandoff(msg.projectId, taskId, {
      sessionId: snapshot.charter.worker_session_id,
      fromAgent: 'worker',
      toAgent: null,
      verdict: 'PASS',
      action: '门禁条目被忽略',
      reason: result.problems.join('；').slice(0, 200),
      sourceTurnSeq: turn.turnSeq,
    })
  }

  return { gateTypes: result.gateTypes }
}

/**
 * 把当前任务切到通用默认工作流（`/default`）。
 *
 * 只写**任务级**覆盖（`active-tasks.extra.workflow_override`），不动项目 `workflow` 桶：
 * 桶是项目共享的，改了会连带其他任务。覆盖后 `loadSnapshot` 用默认单角色流程、
 * 且不再向 planner 渲染项目工作流（避免「记忆里写着 writer/checker、校验只认 worker」）。
 *
 * 不换 worker 会话：角色定义变了，但历史上下文（这个任务做过什么）仍然有效，
 * 换了等于白丢一轮上下文。需要重来用 `/reset`。
 *
 * 返回 `false` = 章程缺失，什么都没做（调用方不要再跑一轮）。
 */
async function switchTaskToDefaultWorkflow(
  deps: InboundDeps,
  msg: InboundMessage,
  taskId: string,
  rest: string,
): Promise<boolean> {
  const charter = await deps.memory.readCharter(msg.projectId, taskId)
  if (!charter) {
    await deps.notify.askUser({
      projectId: msg.projectId,
      taskId,
      userId: msg.userId,
      text: '这个任务没有任务要求（建单时写入失败），改不了工作流。请在话题之外重新发一条消息开新任务。',
    })
    return false
  }

  const userTurn = deps.transcript.appendTurn(msg.projectId, taskId, {
    sessionId: charter.worker_session_id,
    speakerRole: 'user',
    content: rest ? `/default ${rest}` : '/default',
  })

  await deps.commitOps(msg.projectId, taskId, [
    {
      op: 'merge',
      bucket: 'active-tasks',
      entry_key: taskId,
      // 切默认工作流只改 extra，任务目标正文原样带回
      body: await currentTaskBody(deps, msg.projectId, taskId),
      extra: {
        ...charter,
        workflow_override: 'default',
        phase: guardPhase(deps, {
          projectId: msg.projectId,
          taskId,
          sessionId: charter.worker_session_id,
          from: charter.phase,
          to: 'active',
        }),
        current_agent: DEFAULT_WORKER_ROLE,
        next_step: '',
      },
      source_ref: sourceRef(msg.projectId, taskId, userTurn.turnSeq, userTurn.createdAt),
    },
  ])

  await deps.notify.sendText({
    projectId: msg.projectId,
    taskId,
    sourceId: `default:${msg.messageId}`,
    text: rest
      ? '已切到默认单角色工作流（worker，可多轮继续也可直接结单）。本轮用你这句输入开始。'
      : '已切到默认单角色工作流（worker）。下一条消息按默认流程处理。',
    ...mentionField(msg),
  })
  return true
}

interface CreateTaskOptions {
  bootstrap?: boolean
  workflowOverride?: 'default'
  userText?: string
}

/** 权限卡标题：查询失败与缺权限是两回事，标题不要混着说 */
function permissionCardTitle(result: PermissionCheckResult): string {
  if (result.error !== undefined) return '飞书权限查询失败 —— 稍后点「重试」'
  const subscriptionMissing =
    (result.missingEvents?.length ?? 0) + (result.missingCallbacks?.length ?? 0)
  return subscriptionMissing > 0
    ? '飞书事件/回调订阅缺失 —— 添加后点「重试」'
    : '飞书权限不足 —— 开通后点「重试」'
}

/**
 * 建单前的飞书权限闸门。
 *
 * 只在**建单**时查（不是每条消息）：权限不全时建出来的任务连播报都发不出去，
 * 白白占一个 worktree 和一轮模型调用。缺权限 / 查询失败一律**不建任务**，
 * 改发一张只有「重试」按钮的卡片；用户补完权限点一下，就接着原来那次建单开工。
 *
 * 返回 `true` = 放行；`false` = 已经回过卡片（或文字），本次到此为止。
 */
async function passPermissionGate(
  deps: InboundDeps,
  msg: InboundMessage,
  title: string,
  options: CreateTaskOptions,
): Promise<boolean> {
  const result = await inspectPermissions(deps, msg.projectId, 'ensure')
  if (!result || result.ok) return true

  const body = renderPermissionReport(result)
  const store = deps.pendingCreate
  if (!store) {
    // 没有暂存能力（离线 / 未接线）：如实回文字，让用户补完权限后重发消息
    await deps.notify.askUser({
      projectId: msg.projectId,
      target: replyTargetFrom(msg),
      userId: msg.userId,
      ...(msg.senderName ? { userName: msg.senderName } : {}),
      text: body,
      format: 'markdown',
    })
    return false
  }

  const draft = {
    projectId: msg.projectId,
    chatId: msg.chatId,
    messageId: msg.messageId,
    ...(msg.topicId ? { topicId: msg.topicId } : {}),
    userId: msg.userId,
    ...(msg.senderName ? { senderName: msg.senderName } : {}),
    text: options.userText ?? msg.text,
    title,
    bootstrap: options.bootstrap === true,
    ...(options.workflowOverride ? { workflowOverride: options.workflowOverride } : {}),
  }
  const token = await store.create(draft)
  await deps.notify.sendPermissionCard({
    projectId: msg.projectId,
    target: replyTargetFrom(msg),
    title: permissionCardTitle(result),
    body,
    token,
  })
  return false
}

/**
 * 权限查询（闸门专用）。
 *
 * 查询抛错也归一成一条 `ok: false`：**飞书都查不清就不该继续建任务**，
 * 与缺权限同一处置（用户可点「重试」，不会因为一次网络抖动就永久卡死）。
 */
async function inspectPermissions(
  deps: Pick<InboundDeps, 'channel'>,
  projectId: string,
  mode: 'ensure' | 'fresh',
): Promise<PermissionCheckResult | undefined> {
  const channel = deps.channel
  if (!channel) return undefined
  try {
    const query =
      mode === 'ensure' ? channel.ensurePermissions ?? channel.permissions : channel.permissions
    return await query(projectId)
  } catch (error) {
    return {
      projectId,
      appId: '',
      ok: false,
      checkedAt: Date.now(),
      grantedScopes: [],
      missingRequired: [],
      missingOptional: [],
      scopes: [],
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * 权限卡的「重试」：接着**被挡下的那次建单**继续，不让用户把话重打一遍。
 *
 * 幂等靠 token：先 `remove` 认领再建单 —— 同一张卡连点、或两张旧卡先后被点，
 * 后到的那次只会看到「已失效」，不会建出第二个任务。仍不通过就换新 token
 * 重发一张卡（旧卡随旧 token 一起作废）。
 */
export async function retryPermissionCreate(
  deps: InboundDeps,
  input: { projectId: string; token: string; target: ReplyTarget; operatorId?: string },
): Promise<InboundOutcome> {
  const store = deps.pendingCreate
  const intent = store ? await store.load(input.projectId, input.token) : undefined
  if (!store || !intent) {
    await deps.notify
      .askUser({
        projectId: input.projectId,
        target: input.target,
        userId: input.operatorId ?? '',
        text: '这张权限卡已失效（可能已经重试过，或后面又发了一张新卡）。请用最新的卡片，或把原来的话再发一次。',
      })
      .catch(() => undefined)
    return { kind: 'ignored' }
  }

  // 每次都实时查：用户刚在开放平台补完权限，不能被 TTL 缓存挡住
  const result = await inspectPermissions(deps, input.projectId, 'fresh')
  if (result && !result.ok) {
    await store.remove(input.projectId, input.token)
    const token = await store.create({
      projectId: intent.projectId,
      chatId: intent.chatId,
      messageId: intent.messageId,
      ...(intent.topicId ? { topicId: intent.topicId } : {}),
      userId: intent.userId,
      ...(intent.senderName ? { senderName: intent.senderName } : {}),
      text: intent.text,
      title: intent.title,
      bootstrap: intent.bootstrap,
      ...(intent.workflowOverride ? { workflowOverride: intent.workflowOverride } : {}),
    })
    await deps.notify.sendPermissionCard({
      projectId: input.projectId,
      target: input.target,
      title: permissionCardTitle(result),
      body: renderPermissionReport(result),
      token,
    })
    return { kind: 'ignored' }
  }

  await store.remove(input.projectId, input.token)
  const msg = messageFromIntent(intent)
  const taskId = await createTask(deps, msg, intent.title, {
    ...(intent.bootstrap ? { bootstrap: true } : {}),
    ...(intent.workflowOverride ? { workflowOverride: intent.workflowOverride } : {}),
    userText: intent.text,
  })
  return taskId ? { kind: 'created', taskId } : { kind: 'ignored' }
}

async function createTask(
  deps: InboundDeps,
  msg: InboundMessage,
  title: string,
  options: CreateTaskOptions = {},
): Promise<string | undefined> {
  // 权限闸门必须是第一件事：任何副作用（话题 / worktree / 轮次 / 会话）都不能在它之前
  if (!(await passPermissionGate(deps, msg, title, options))) return undefined

  const bootstrap = options.bootstrap === true
  const userText = options.userText ?? msg.text
  const taskId = deps.newTaskId()
  const worktreePath = deps.worktreePathFor(msg.projectId, taskId)
  // 先建话题：后续所有 handoff 都靠 (projectId, taskId) 定位话题（sendToTask）
  const rawOpening = bootstrap
    ? BOOTSTRAP_OPENING
    : options.workflowOverride
      ? '[planner] 收到，这条任务用默认单角色流程处理。'
      : '[planner] 收到，开始拆解这条任务。'
  const topic = await deps.taskTopic.open({
    projectId: msg.projectId,
    taskId,
    chatId: msg.chatId,
    triggerMessageId: msg.messageId,
    // 卡片发不出去时 `openTaskTopic` 拿这句降级重发 —— 建话题不能因为卡片格式失败而失败
    initialText: withOpeningNotice(rawOpening, worktreePath, { markdown: false }),
    initialCard: {
      projectId: msg.projectId,
      taskId,
      title: rawOpening,
      body: withOpeningNotice('', worktreePath),
      buttons: [{ action: 'open-worktree', label: '📂 打开工作目录', type: 'default' }],
    },
    title: toTaskTitle(title),
  })
  // 建 worktree 是任务的地基：失败必须通知到人，否则用户只看到「开始拆解」然后永远没下文。
  // 通知完仍要抛出去 —— 后面写 gates.json / artifacts.json 都依赖这个目录。
  try {
    await deps.git.createWorktree(msg.projectId, taskId, deps.baseBranchFor(msg.projectId))
  } catch (error) {
    await reportFailure(deps, msg, taskId, '建单时创建任务 worktree')(error)
    throw error
  }
  // 空 gates.json 由代码写入（零 LLM）：工人有东西可覆盖，「空」也是显式语义（= 无门禁）
  await writeEmptyGatesFile(deps.worktreePathFor(msg.projectId, taskId))
  // 空 artifacts.json 同理：工人有东西可覆盖，「空」= 本任务不回传产物
  await writeEmptyArtifactsFile(deps.worktreePathFor(msg.projectId, taskId))
  // 空 changes.json 同理：工人有东西可覆盖，「空」= 本卡片不列文件简介
  await writeEmptyChangesFile(deps.worktreePathFor(msg.projectId, taskId))
  // 空 status.json 同理：工人有东西可覆盖，「空」= 无待办、无风险
  await writeEmptyStatusFile(deps.worktreePathFor(msg.projectId, taskId))
  // 空 service.json 同理：工人有东西可覆盖，「空」= 本棒没有可运行的端口服务
  await writeEmptyServiceFile(deps.worktreePathFor(msg.projectId, taskId))

  // 网页端口在建单时分配（零 LLM）：排除其他活跃任务已登记的端口与真在监听的端口，
  // 工人按它监听，用户在飞书里点 127.0.0.1:<port>。池子满了就不注入，任务照常跑。
  const activeTasks = await deps.memory.listActive('L1', msg.projectId, 'active-tasks')
  const takenPorts = activeTasks
    .map((entry) => entry.extra['web_port'])
    .filter((port): port is number => typeof port === 'number')
  const webPort = deps.allocatePort
    ? await deps
        .allocatePort(takenPorts)
        .catch(reportFailure(deps, msg, taskId, '建单时分配网页端口'))
    : await allocateWebPort({ taken: takenPorts }).catch(
        reportFailure(deps, msg, taskId, '建单时分配网页端口'),
      )

  await deps.runtime
    .restart(msg.projectId, `worker:${msg.projectId}/${taskId}`)
    .catch(reportFailure(deps, msg, taskId, '建单时重启工人运行时'))

  const existingWorkflow = await deps.memory.listActive('L1', msg.projectId, 'workflow')
  // 暂存附件在落盘用户轮次前原子迁入 <taskId>/attachments/<message-id>/（ORC-IN-04）
  const effectiveMsg = await promoteStagedAttachmentsIfNeeded(deps, msg, taskId)
  const turnAttachments = toRawTurnAttachments(effectiveMsg.attachments)
  const userTurn = deps.transcript.appendTurn(effectiveMsg.projectId, taskId, {
    sessionId: `pending-${taskId}`,
    speakerRole: 'user',
    content: userText,
    ...(turnAttachments.length > 0 ? { attachments: turnAttachments } : {}),
  })

  const safeTitle = toTaskTitle(title) || '新任务'
  // 初始化任务的当前角色必须与项目已有 workflow 的入口一致：写死 `worker` 会让
  // planner 沿用它、而 workflow 里没有这个角色，整条消息被交接校验拒绝。
  const workflowEntryAgent = entryAgentOf(parseWorkflow(existingWorkflow))
  const createOps = buildCreateTaskOps({
    projectId: msg.projectId,
    taskId,
    topicId: topic.topicId,
    chatId: msg.chatId,
    rootMessageId: topic.rootMessageId,
    workerSessionId: `pending-${taskId}`,
    title: safeTitle,
    // 初始化任务的目标固定：用户原话里的业务请求不得经章程渗进审计提示词；
    // 普通任务建单只放单行占位，首轮及后续每轮用户发言后由 planner 在 update_charter
    // 结合完整上下文独立归纳当前目标覆盖 body（用户原文完整保留在 raw_turn.db）。
    body: bootstrap ? BOOTSTRAP_TASK_BODY : safeTitle,
    sourceRef: sourceRef(msg.projectId, taskId, userTurn.turnSeq, userTurn.createdAt),
    hasWorkflow: existingWorkflow.length > 0,
    ...(workflowEntryAgent ? { entryAgent: workflowEntryAgent } : {}),
    ...(msg.userId ? { initiatorUserId: msg.userId } : {}),
    ...(bootstrap ? { bootstrap: true } : {}),
    ...(options.workflowOverride ? { workflowOverride: options.workflowOverride } : {}),
    ...(webPort !== undefined ? { webPort } : {}),
  })

  // 初始化占位不能带进普通任务：否则「本棒产出要求」会一直是初始化剧本，
  // 审计也照剧本判。同 key `supersede`，历史留档。
  // 覆盖任务（`/default`）不碰项目 workflow 桶：它本来就不读那个桶。
  if (!bootstrap && !options.workflowOverride) {
    for (const entry of existingWorkflow) {
      if (entry.status === 'active' && isBootstrapPlaceholderWorkflow(entry)) {
        createOps.push(
          buildUniversalDefaultWorkflowOp({
            entryKey: entry.entryKey,
            sourceRef: sourceRef(msg.projectId, taskId, userTurn.turnSeq, userTurn.createdAt),
          }),
        )
      }
    }
  } else {
    // 剧本本身改过时，旧库里存着的旧剧本要跟上 —— 否则新开的初始化任务继续跑旧流程。
    // 只在内容确实不一致时重写，避免每次开新任务都堆一条版本。
    for (const entry of existingWorkflow) {
      if (
        entry.status === 'active' &&
        isBootstrapPlaceholderWorkflow(entry) &&
        entry.extra['expected_output'] !== BOOTSTRAP_SCRIPT
      ) {
        createOps.push(
          buildBootstrapWorkflowOp({
            entryKey: entry.entryKey,
            sourceRef: sourceRef(msg.projectId, taskId, userTurn.turnSeq, userTurn.createdAt),
          }),
        )
      }
    }
  }

  await deps.commitOps(msg.projectId, taskId, createOps)

  // 门禁不在建单时设定：由工人每轮在 `gates.json` 里提出、代码机械校验（`syncGatesForRound`）。
  // 初始化任务天然没有门禁（`gates.json` 是空的），无需特殊分支。
  // 初始化第一轮保留引导前缀并附上用户原话，让工人能看见用户的真实诉求与语气、结合用户画像灵活沟通。
  // 用户原话已在上面（`createOps` 前）逐字落成 `user` 轮次，这里不再重复记。
  //
  // 排队跑：建单后第一棒若绕过 `director`，用户紧接着发的第二条消息会经 `director`
  // 立刻开跑，两轮同时打同一个工人会话 —— 串行保证被直接绕过。
  const firstInput = bootstrap
    ? userText.trim()
      ? `${BOOTSTRAP_FIRST_INPUT}\n\n用户首条消息：\n${userText}`
      : BOOTSTRAP_FIRST_INPUT
    : userText
  // 每次开新任务顺手看一眼有没有新版（点火即忘：检查失败不影响任务）
  try {
    deps.onTaskStarted?.()
  } catch {
    /* 更新检查是附加动作，不能拦住建单 */
  }
  await deps.director.run(taskId, () =>
    continueTask(deps, effectiveMsg, taskId, firstInput, {
      recordUserTurn: false,
    }),
  )
  return taskId
}

/**
 * workflow 被降级时通知用户一次（不中断任务）。
 *
 * 用 `sendText` 而不是 `askUser`：降级不是判决，是「定义修好了再改回来」的提示。
 * `sourceId` 带原因集合，同一任务同一原因只发一次，不刷屏。
 */
async function announceWorkflowFallback(
  deps: Pick<InboundDeps, 'notify'>,
  projectId: string,
  taskId: string,
  reasons: readonly WorkflowFallbackReason[],
  mention?: { userId: string; userName?: string },
): Promise<void> {
  try {
    await deps.notify.sendText({
      projectId,
      taskId,
      sourceId: `workflow-fallback:${reasons.join('+')}`,
      text: `[planner] 工作流不可用（${describeWorkflowFallback(
        reasons,
      )}），已改用默认单角色流程（worker；可自交接继续多轮，也可直接结单）。任务照常进行，请修好工作流定义。`,
      ...(mention ? { mention } : {}),
    })
  } catch {
    // 通知失败不阻断任务：降级本身已生效
  }
}

/**
 * 回传工人声明的产物（`artifacts.json`）。
 *
 * 单人项目的取舍：纯文本 / 图片 / 文档直接发飞书，用户不用去翻文件管理器；
 * 网页发网址、程序发目录路径，由工人在产出正文里写（端口已在建单时分配）。
 *
 * 失败**不阻断**任务：产物只是便利，改动已在任务分支上，用户可以自己看。
 * 返回是否全部送达 —— 调用方据此决定要不要清空清单。
 */
export async function deliverArtifacts(
  deps: Pick<InboundDeps, 'deliverArtifacts'>,
  projectId: string,
  taskId: string,
  read: ArtifactsReadResult,
  sourceId = 'final',
): Promise<boolean> {
  if (!deps.deliverArtifacts || read.artifacts.length === 0) return true
  try {
    await deps.deliverArtifacts({
      projectId,
      taskId,
      sourceId,
      artifacts: read.artifacts,
    })
    return true
  } catch {
    // 产物回传是附加能力：失败只影响这一条通知，不影响任务状态
    return false
  }
}

/**
 * 每棒结束就回传这一棒声明的产物。
 *
 * 不能等合并才发：用户要靠截图随时确认工人干到哪了，等到结单就只剩结果。
 *
 * 发完立刻清空清单：工人下一棒没重写时，不能把上一棒的产物再发一遍。
 * 发送失败时保留清单，让结单的 `final` 那次兜底重试。
 */
export async function deliverRoundArtifacts(
  deps: Pick<InboundDeps, 'deliverArtifacts'>,
  projectId: string,
  taskId: string,
  worktreePath: string,
  sourceId: string,
): Promise<void> {
  const read = await readArtifactsFile(worktreePath)
  if (read.artifacts.length === 0) return
  if (await deliverArtifacts(deps, projectId, taskId, read, sourceId)) {
    await writeEmptyArtifactsFile(worktreePath)
  }
}

/**
 * 同一 inbound 内允许的连续自交接次数上限（`to_agent` 指向本棒自己）。
 *
 * 单角色多轮（工人把活分两次做完）是合法形态，所以要给一次机会；
 * 但「允许无限自交接」等于允许空转：输入永远是工人自己的上一次输出。
 */
export const MAX_SELF_HANDOFF = 1

/**
 * 自交接停滞出口：连续自交接超上限，转人工（阶段置 `waiting_user`）。
 *
 * 不在这里拦，planner 一次漏判 `PASS` 就会空转：下一轮输入只剩工人自己的上次产出。
 * 普通轮与 planner 重试轮共用。
 */
export async function stopSelfHandoff(
  deps: InboundDeps,
  msg: { projectId: string; userId: string; senderName?: string },
  taskId: string,
  args: { snapshot: TaskSnapshot; current: string; turnSeq: number; createdAt: string },
): Promise<void> {
  const reason = `连续自交接超过 ${MAX_SELF_HANDOFF} 次，下一轮只会拿到工人自己的上一次产出`
  deps.transcript.appendHandoff(msg.projectId, taskId, {
    sessionId: args.snapshot.charter.worker_session_id,
    fromAgent: args.current,
    toAgent: null,
    verdict: 'UNCERTAIN',
    action: '占用待用户确认',
    reason,
    sourceTurnSeq: args.turnSeq,
  })
  await deps.commitOps(msg.projectId, taskId, [
    {
      op: 'merge',
      bucket: 'active-tasks',
      entry_key: taskId,
      body: args.snapshot.taskBody,
      extra: {
        ...args.snapshot.charter,
        phase: guardPhase(deps, {
          projectId: msg.projectId,
          taskId,
          sessionId: args.snapshot.charter.worker_session_id,
          from: args.snapshot.charter.phase,
          to: 'waiting_user',
        }),
        next_step: '等待用户回答',
      },
      source_ref: sourceRef(msg.projectId, taskId, args.turnSeq, args.createdAt),
    },
  ])
  await maintainQuietly(deps, msg.projectId, taskId, args.snapshot.charter.bootstrap)
  await deps.notify.askUser({
    projectId: msg.projectId,
    taskId,
    userId: msg.userId,
    ...(msg.senderName ? { userName: msg.senderName } : {}),
    text: `需你确认：${reason}`,
  })
}

/**
 * 熔断出口：任一计数器触顶就发「自动化已暂停」卡片并结束本轮。
 *
 * 返回 `true` 表示已熔断（调用方直接 return，不再往下续跑）。
 * 普通轮与 planner 重试轮共用同一份文案。
 */
export async function haltIfCircuit(
  deps: InboundDeps,
  msg: { projectId: string; userId: string; senderName?: string },
  taskId: string,
  args: {
    counters: CircuitState['counters']
    nudgeCount: number
    restateRound: number
    bootstrap?: boolean
  },
): Promise<boolean> {
  const halted = evaluateCircuit(
    {
      counters: args.counters,
      nudgeCount: args.nudgeCount,
      restateRound: args.restateRound,
    },
    deps.limits?.circuit,
  )
  if (!halted.halt) return false
  await maintainQuietly(deps, msg.projectId, taskId, args.bootstrap)
  await deps.notify
    .sendHaltCard({
      projectId: msg.projectId,
      taskId,
      body: [
        `⚠️ 自动化已暂停：${halted.reason}（原有进度不受影响）。`,
        '👉 想接着干，在话题里照常发消息就行；',
        '想换个方向从头来，发 /reset —— 会开一条干净会话，被判偏离那轮的改动会撤回；',
        '想放弃这条任务，发 /reject —— 工作区连同里面没做完的活一起丢掉。',
      ].join('\n'),
      mention: {
        userId: msg.userId,
        ...(msg.senderName ? { userName: msg.senderName } : {}),
      },
    })
    .catch(reportFailure(deps, msg, taskId, '熔断卡片'))
  return true
}

/**
 * `REJECT` 交给工人那一棒的「打回包」：打回原因 / 涉及条款 / 失败门禁与输出尾部。
 *
 * 普通轮与 planner 重试轮的 REJECT 出口共用同一份拼装，避免两边文案漂移。
 */
export function buildRejectPayload(decision: TaskDecision, summary: GateResultSummary): string {
  const parts: string[] = [
    `打回原因：${decision.reason}`,
    ...(decision.cited_fact_ids.length > 0
      ? [`涉及条款：${decision.cited_fact_ids.join('、')}`]
      : []),
  ]
  if (summary.status === 'fail') {
    const failedGate = summary.gates?.find((g) => !g.ok)
    parts.push(
      `检查项失败：${summary.failedId ?? ''}${summary.detail ? `（${summary.detail}）` : ''}`,
    )
    if (failedGate?.outputTail) {
      parts.push(`检查项输出尾部：\n${failedGate.outputTail.slice(-1200)}`)
    }
  }
  return parts.join('\n')
}

/**
 * `PASS + 无下一棒` 的结单出口：提交任务分支、发合并卡、回传产物、跑记忆维护。
 *
 * 普通轮与 planner 重试轮共用：重试后判通过的那一轮不能只回一句「请合并」，
 * 那样改动既没落任务分支，也没有合并卡可点。
 */
export async function settlePassedTask(
  deps: InboundDeps,
  msg: { projectId: string },
  taskId: string,
  args: { snapshot: TaskSnapshot; audit: AuditRoundResult; workerText: string },
): Promise<void> {
  const { snapshot, audit } = args
  const worktreePath = deps.worktreePathFor(msg.projectId, taskId)
  // 产物清单、冲突说明、文件简介必须在提交前读出来：它们自身不进任务分支
  const artifacts = await readArtifactsFile(worktreePath)
  const conflictNotes = await readConflictResolutionFile(worktreePath)
  const changes = await readChangesFile(worktreePath)
  // 先把工人改动落到 task/<tid> 分支，否则合并预演看不到任何内容
  // 提议合并前删掉 gates.json / artifacts.json / changes.json /
  // status.json / conflict-resolution.md（零 LLM）：别让它们被 `git add -A`
  // 带进任务分支
  await removeGatesFile(worktreePath)
  await removeArtifactsFile(worktreePath)
  await removeChangesFile(worktreePath)
  await removeStatusFile(worktreePath)
  await removeServiceFile(worktreePath)
  await removeConflictResolutionFile(worktreePath)
  // 提交信息用「任务标题 + 已完成事项」：只写任务 ID 的话，git 历史里
  // 谁也不知道这棒干了什么。done 在 `status.json` 删除后仍可从任务级
  // `progress.json` 读到（它在 worktree 之外）。
  const commitMessage = await resolveTaskCommitMessage({
    projectId: msg.projectId,
    taskId,
    title: snapshot.taskTitle,
    body: snapshot.taskBody,
    ...(deps.progress ? { progress: deps.progress } : {}),
  })
  await deps.git.commitWorktree(msg.projectId, taskId, commitMessage)
  // 初始化任务与正式任务同一个出口：同样发合并卡，等用户点「批准合并」。
  // 卡片正文里没有验证节，是因为初始化剧本确实没有门禁（`runGates` 无
  // active gate 时不会产出 `summary.gates`），不是走了另一条渲染分支。
  const probe = await deps.git.probeMerge(msg.projectId, taskId)
  // 改动量优先用门禁执行时算出的那份，没有门禁就退回直接读 numstat
  const changedFiles =
    audit.summary.changedFiles ??
    (deps.diffStat ? await deps.diffStat(worktreePath).catch(() => []) : [])
  await deps.notify.sendMergeCard({
    projectId: msg.projectId,
    taskId,
    title: `任务 ${taskId} 待合并`,
    ...(probe.status === 'conflict' ? { conflictFiles: probe.files } : {}),
    ...(conflictNotes ? { conflictNotes } : {}),
    worktreePath,
    ...(changedFiles.length > 0 ? { changedFiles } : {}),
    ...(audit.summary.gates ? { gates: audit.summary.gates } : {}),
    // changes.json 有内容就用它（结构化）；空则靠 workerText 兜底
    ...(changes.summaries.size > 0 ? { fileSummaries: changes.summaries } : {}),
    workerText: args.workerText,
  })
  console.log(
    `[merge-card] 已发 task=${taskId} probe=${probe.status} 冲突=${'files' in probe ? probe.files.length : 0} 改动=${changedFiles.length}`,
  )
  // 审计已放行 → 才回传产物；失败不阻断结单（改动已在任务分支上）
  await deliverArtifacts(deps, msg.projectId, taskId, artifacts)
  // 提议合并出口也必须跑记忆维护：用户可能在这一轮直接确认了定位/偏好并宣告完成
  await maintainQuietly(deps, msg.projectId, taskId, snapshot.charter.bootstrap)
}


/**
 * 读快照；**任务章程缺失**时给用户一条可执行的说明并结束本轮，其余错误照常抛。
 *
 * 章程缺失只会来自「建单时记忆写入失败」这种半成品任务：话题已建、轮次已落盘，
 * 但没有章程。若直接把原始错误抛给用户，他会在那个话题里反复重试，每次都以同一条
 * 看不懂的报错结束（2026-11-29 实测）。真正的写入失败原因由 `commitOps` 抛在更早的位置。
 */
async function loadSnapshotOrExplain(
  deps: InboundDeps,
  msg: InboundMessage,
  taskId: string,
): Promise<TaskSnapshot | undefined> {
  try {
    return await deps.loadSnapshot(msg.projectId, taskId)
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('has no charter')) throw error
    await deps.notify.askUser({
      projectId: msg.projectId,
      taskId,
      userId: msg.userId,
      text: '这个任务没建成（建单时任务要求写入失败），在本话题里继续发消息也没用。请**在这个话题之外**重新发一条消息，我会开一个新任务。',
    })
    return undefined
  }
}

/**
 * 读当前任务的条目正文（= 建单时用户写的任务目标原文）。
 *
 * `merge` 操作必须带 `body`，所以早期几处指令处置图省事直接塞了一句标记
 * （如「（用户 /undo 撤回）」）—— 后果是用户的任务目标被**永久覆盖**，后续每一棒
 * 看到的「目标」都变成了那句话。指令只该改 `extra`，正文必须原样带回。
 */
async function currentTaskBody(
  deps: Pick<InboundDeps, 'memory'>,
  projectId: string,
  taskId: string,
): Promise<string> {
  const entries = await deps.memory.listActive('L1', projectId, 'active-tasks')
  return entries.find((entry) => entry.entryKey === taskId)?.body ?? ''
}

/**
 * 把工人会话的真实 id 回写进任务章程。
 *
 * 建单时只能写占位值 `pending-${taskId}` —— 真实 `sessionId` 由 harness 在第一棒
 * 返回后才存在。原先没人回写，后果是**整个任务生命周期**里 `worker_session_id`
 * 永远是占位值：`raw_turns.session_id` 带着假的 id、`/undo` 的 rewind 事件也记着它，
 * 事后无法从任何一张表还原「这一棒到底跑在哪个会话里」。
 *
 * 回写必须发生在下一棒开始**之前**（本函数在 `runWorkerRound` 返回后立即调用），
 * 且只改 id 一个字段：`extra` 以库里的最新值为底再改，避免用整轮开始时的旧快照
 * 把中途的 `phase` / `counters` 改动覆盖回去；正文同样按库里最新值带回。
 *
 * 导出仅为单测能直接验证「已是真实 id 就不写」，正常调用只走 `continueTask`。
 */
export async function writeBackWorkerSession(
  deps: Pick<InboundDeps, 'memory' | 'commitOps'>,
  msg: Pick<InboundMessage, 'projectId'>,
  taskId: string,
  snapshot: TaskSnapshot,
  run: { sessionId: string; turnSeq: number; createdAt: string },
): Promise<void> {
  const sessionId = run.sessionId
  // 空串 = 执行层没给会话标识，宁可保留占位值也不要把章程写成空
  if (!sessionId) return
  const latest = (await deps.memory.readCharter(msg.projectId, taskId)) ?? snapshot.charter
  if (latest.worker_session_id === sessionId) return
  const body = await currentTaskBody(deps, msg.projectId, taskId)
  await deps.commitOps(msg.projectId, taskId, [
    {
      op: 'merge',
      bucket: 'active-tasks',
      entry_key: taskId,
      body,
      extra: { ...latest, worker_session_id: sessionId },
      source_ref: sourceRef(msg.projectId, taskId, run.turnSeq, run.createdAt),
    },
  ])
}

/** `continueTask` 的可选项 */
export interface ContinueTaskOptions {
  /**
   * 是否先把这句话落成 `user` 轮次（缺省 true）。
   *
   * 建单时传 false：`createTask` 已经用**原文**落过一条用户轮次，初始化任务还会
   * 用固定输入替代原文投递，重复写会多出一条并不存在的用户发言。
   */
  recordUserTurn?: boolean
  /**
   * 续跑初值：planner 审计重试通过后，从这条被打断的链路上接着往下跑。
   *
   * 只由 `retry.ts` 传；`input` 决定这一棒吃的是工人产出还是打回包。
   */
  resume?: {
    input: 'worker' | 'reject'
    payload: string
    handoffNote?: string
    selfHandoffs?: number
    restateRounds?: number
  }
}

/** 用户回话后驱动若干棒，直到结单/转人工/熔断 */
export async function continueTask(
  deps: InboundDeps,
  msg: InboundMessage,
  taskId: string,
  text: string,
  options: ContinueTaskOptions = {},
): Promise<void> {
  // 用户消息一到就先给个交代：执行层起会话、拉起 MCP 要几十秒，这期间不能一片空白。
  // 建单提示（含 worktree 路径）已由 `createTask` 先发出，占位卡排在它之后。
  await deps.notify.holdThinking?.({ projectId: msg.projectId, taskId })
  try {
    await runTaskRounds(deps, msg, taskId, text, options)
  } finally {
    // 工人接管了这张卡就由它自己收口；没走到工人就结束（秒回 / 抛错）的在这里折叠
    await deps.notify.dropThinkingHold?.({ projectId: msg.projectId, taskId })
  }
}

async function runTaskRounds(
  deps: InboundDeps,
  msg: InboundMessage,
  taskId: string,
  text: string,
  options: ContinueTaskOptions,
): Promise<void> {
  const maxRounds = deps.maxRounds ?? DEFAULT_MAX_ROUNDS
  const charterBefore = await deps.memory
    .readCharter(msg.projectId, taskId)
    .catch(reportFailure(deps, msg, taskId, '读取任务章程'))
  // 用户原话必须落 `raw_turns`：`memory-agent` 归纳 `project-position` / 协作约定时
  // 读的就是 `speaker_role = 'user'` 的轮次。原先只在建单时写过一条，后续回话全丢。
  let userTurn: { turnSeq: number; createdAt: string } | undefined
  if (options.recordUserTurn !== false) {
    const turnAttachments = toRawTurnAttachments(msg.attachments)
    const appended = deps.transcript.appendTurn(msg.projectId, taskId, {
      sessionId: charterBefore?.worker_session_id ?? `pending-${taskId}`,
      speakerRole: 'user',
      content: text,
      ...(turnAttachments.length > 0 ? { attachments: turnAttachments } : {}),
    })
    userTurn = { turnSeq: appended.turnSeq, createdAt: appended.createdAt }
  }

  // 用户回话 = 等待结束：把阶段从 `waiting_user` / `blocked` / `reviewing` 拉回 `active`。
  //
  // 原先只有 `/reset` `/default` `/reinit` 会把 phase 改成 active，普通的用户回复不改 ——
  // 于是 phase 一旦被置成 `waiting_user`（每次 `UNCERTAIN`）就永久停在等待态，
  // `/status` 与面板一直显示「等用户」，而用户其实已经在推进任务了。
  if (charterBefore && charterBefore.phase !== 'active') {
    const resumeTurn = deps.transcript.lastTurn(msg.projectId, taskId)
    if (resumeTurn) {
      const entries = await deps.memory.listActive('L1', msg.projectId, 'active-tasks')
      const entryBody = entries.find((entry) => entry.entryKey === taskId)?.body
      await deps.commitOps(msg.projectId, taskId, [
        {
          op: 'merge',
          bucket: 'active-tasks',
          entry_key: taskId,
          // 条目正文是任务目标，这里只动 phase，正文原样带回（缺省空串，不猜）
          body: entryBody ?? '',
          extra: {
            ...charterBefore,
            phase: guardPhase(deps, {
              projectId: msg.projectId,
              taskId,
              sessionId: charterBefore.worker_session_id,
              from: charterBefore.phase,
              to: 'active',
            }),
          },
          source_ref: sourceRef(msg.projectId, taskId, resumeTurn.turnSeq, resumeTurn.createdAt),
        },
      ])
    }
  }
  // 一次读到位：本棒的播报详细度不随棒变化（/verbose 只在棒与棒之间改）
  const detail = (await deps.detailFor?.(msg.projectId, taskId)) ?? 'full'
  let input: 'user' | 'worker' | 'reject' = options.resume?.input ?? 'user'
  let payload = options.resume?.payload ?? text
  /**
   * planner 对「这一棒为什么继续」的说法，随上一棒产出一起交给下一棒工人。
   *
   * 不传就会出现「planner 说按推荐往下走、工人只收到一句『继续』，只好把方案再问一遍」：
   * `reason` 原本只投给用户，`PASS + 正常流转` 时工人拿不到任何判据。
   */
  let handoffNote = options.resume?.handoffNote ?? ''
  /** 本 inbound 内连续自交接（`to_agent` 指向本棒自己）的次数，见 `MAX_SELF_HANDOFF` */
  let selfHandoffs = options.resume?.selfHandoffs ?? 0
  /** 本 inbound 内已跑过的复述短轮次数（`RESTART` 分支自增，§7.2） */
  let restateRounds = options.resume?.restateRounds ?? 0

  for (let round = 1; round <= maxRounds; round += 1) {
    const snapshot = await loadSnapshotOrExplain(deps, msg, taskId)
    if (!snapshot) return
    if (snapshot.workflowFallback && snapshot.workflowFallback.length > 0) {
      await announceWorkflowFallback(
        deps,
        msg.projectId,
        taskId,
        snapshot.workflowFallback,
        mentionOf(msg),
      )
    }

    /*
     * 章程提炼（`本轮只提炼章程`）：只在本棒输入是用户原话时、且在工人与审计**之前**执行。
     *
     * 必须早于工人和审计：用户在第一轮给出的约束/非目标，必须立即可被工人看到，
     * 也必须立即可被 planner 在 `REJECT` 时作为 `F*`/`NG*` 引用；
     * 否则第一棒审计时 `confirmed_facts` 为空，任何 `REJECT` 都会因引不出条款而报错。
     * 失败只降级：章程保持原样、任务照常推进（R7），不在这里抛。
     */
    if (input === 'user' && deps.extractCharter) {
      const extracted = await deps
        .extractCharter({
          projectId: msg.projectId,
          taskId,
          charterText: renderCharterText(snapshot),
          userMessage: payload,
          ...(userTurn && round === 1 ? { userTurnSeq: userTurn.turnSeq } : {}),
          ...(deps.roleBlockFor('charter') ? { roleBlock: deps.roleBlockFor('charter') } : {}),
          ...(deps.toolsFor(msg.projectId, 'planner') ? { tools: deps.toolsFor(msg.projectId, 'planner') } : {}),
        })
        .catch(() => undefined)
      if (extracted) {
        const mergedExtra = {
          ...snapshot.charter,
          ...mergeCharterPatch(snapshot.charter, extracted.extra),
        }
        const nextBody = extracted.body ?? snapshot.taskBody
        const nextTitle = extracted.title ?? snapshot.taskTitle
        const refTurn = userTurn ?? deps.transcript.lastTurn(msg.projectId, taskId)
        if (refTurn) {
          await deps.commitOps(msg.projectId, taskId, [
            {
              op: 'merge',
              bucket: 'active-tasks',
              entry_key: taskId,
              ...(extracted.title ? { title: extracted.title } : {}),
              body: nextBody,
              extra: mergedExtra,
              source_ref: sourceRef(msg.projectId, taskId, refTurn.turnSeq, refTurn.createdAt),
            },
          ])
        }
        snapshot.charter = mergedExtra
        snapshot.taskBody = nextBody
        snapshot.taskTitle = nextTitle
      }
    }

    const current =
      snapshot.charter.current_agent ||
      snapshot.workflow.find((role) => role.isEntry)?.role ||
      'assistant'
    // 初始化剧本与 workflow 条目解耦：项目已有真实 workflow 时不会再有 `worker` 占位条目，
    // 从 workflow 里查不到剧本，本棒产出要求会退化成一句兜底文案。
    const baseOutput =
      snapshot.charter.bootstrap === true
        ? BOOTSTRAP_SCRIPT
        : (snapshot.workflow.find((role) => role.role === current)?.expectedOutput ?? '完成这一轮')
    // 本地端口已在建单时分配好（避开其他任务与已监听端口），这里注入给工人，
    // 任何需要监听端口的服务（网页、API、游戏服或带端口的测试）都应绑定它。
    const webPort = snapshot.charter.web_port
    const scope = renderRoleScope({
      workflow: snapshot.workflow,
      role: current,
      ...(snapshot.charter.bootstrap === true ? { bootstrap: true } : {}),
    })
    const withScope = scope ? `${baseOutput}\n\n${scope}` : baseOutput
    const expectedOutput =
      webPort !== undefined
        ? `${withScope}\n本任务已分配本地端口 ${webPort}：凡这一轮启动的本地服务（网页、API、游戏服等，含 TCP/UDP）或需要绑定端口的测试，必须监听 127.0.0.1:${webPort}（检查命令也会自动注入 PORT=${webPort} / SUPERAGENT_PORT=${webPort}），并在产出里写出该地址。`
        : withScope

    const turnAttachmentsBlock =
      input === 'user' && round === 1 ? formatTurnAttachmentsForWorker(msg.attachments) : ''
    const workerInputMessage =
      input === 'user'
        ? turnAttachmentsBlock
          ? `${payload}\n\n${turnAttachmentsBlock}`
          : payload
        : input === 'reject'
          ? `判定打回，要求修改：\n${payload}`
          : `上一轮交回来的内容：\n${payload}${handoffNote.trim() ? `\n\n判定的人的交接说明：${handoffNote.trim()}` : ''}`

    // 长轮进度播报（§9.2.1）：一轮动辄一小时，用户在此之前完全看不到过程。
    // 只读执行层快照，不落库；`worker.progressEveryMinutes = 0` 即关闭。
    const progressReport = progressReportFromLimits(deps.limits, deps.notify)

    // 失败先登记「这一次入站调用」再抛：失败卡片上的「重试」靠它重放整条链路
    // （只重发工人那一棒会跳过审计与播报，产出没人审）。
    let run: Awaited<ReturnType<typeof runWorkerRound>>
    try {
      run = await runWorkerRound(
        {
          runtime: deps.runtime,
          transcript: deps.transcript,
          git: deps.git,
          ...(deps.listChangedFiles ? { listChangedFiles: deps.listChangedFiles } : {}),
        },
        {
          projectId: msg.projectId,
          taskId,
          worktreePath: deps.worktreePathFor(msg.projectId, taskId),
          toAgent: current,
          userMessage: workerInputMessage,
          memoryText: snapshot.workerMemoryText ?? snapshot.memoryText,
          // 工人必须看到完整章程（定位 / 工作流 / 协作约定 / 门禁），否则每一棒都在
          // 只拿到标题的情况下自作主张。审计侧与续跑侧一致走同一渲染函数。
          charterText: renderCharterText(snapshot),
          expectedOutput,
          // 工人轮次恒注入 `worker` 角色块：项目自定义工作流里常有叫 `planner` / `router` / `charter`
          // 的逻辑角色，若按 `current` 查 `roleBlocks` 会串台拿到系统审计员提示词、彻底丢失五个控制文件协议。
          ...(deps.roleBlockFor('worker') ? { roleBlock: deps.roleBlockFor('worker') } : {}),
          ...(deps.toolsFor(msg.projectId, 'worker') ? { tools: deps.toolsFor(msg.projectId, 'worker') } : {}),
          ...(deps.limits?.watchdog ? { watchdog: deps.limits.watchdog } : {}),
          ...(deps.limits?.nudgeLimit !== undefined ? { nudgeLimit: deps.limits.nudgeLimit } : {}),
          ...(deps.limits?.turnTimeoutMs !== undefined ? { timeoutMs: deps.limits.turnTimeoutMs } : {}),
          ...(progressReport ? { progressReport } : {}),
        },
      )
    } catch (error) {
      deps.retryRegistry?.remember(msg.projectId, taskId, msg, text)
      throw error
    }

    // ⑩ 首棒之后把真实会话 id 写回章程：后续轮次、`/undo` rewind、审计包都靠它
    await writeBackWorkerSession(deps, msg, taskId, snapshot, run)
    // 回写必须同步内存快照：本棒后面的 `commitOps` 以 `...snapshot.charter` 为底组
    // `extra`，不同步就会把刚写进去的真实 id 覆盖回占位值 `pending-<taskId>`。
    if (run.sessionId) {
      snapshot.charter = { ...snapshot.charter, worker_session_id: run.sessionId }
    }

    // 门禁同步：工人本轮可能刚写了 gates.json，所以本棒审计就能拿到 gate_result
    await syncGatesForRound(deps, msg, taskId, snapshot, {
      turnSeq: run.turnSeq,
      createdAt: run.createdAt,
    })

    // 本棒产物立刻回传：用户要能在过程中看截图确认进度，而不是等合并。
    // 不看审计结论 —— 判 PASS 还是转人工，这一棒的产出都已经存在。
    await deliverRoundArtifacts(
      deps,
      msg.projectId,
      taskId,
      deps.worktreePathFor(msg.projectId, taskId),
      `round:${run.turnSeq}`,
    )

    // §9.2 停滞止损：续跑到上限仍未收敛 → 不再请模型审，直接转人工。
    // 不发失败卡片：这不是 harness 失败，是「模型在这一棒里没走出死循环」。
    if (run.stalled) {
      await deps.commitOps(msg.projectId, taskId, [
        {
          op: 'merge',
          bucket: 'active-tasks',
          entry_key: taskId,
          body: snapshot.taskBody,
          extra: {
            ...snapshot.charter,
            phase: guardPhase(deps, {
              projectId: msg.projectId,
              taskId,
              sessionId: snapshot.charter.worker_session_id,
              from: snapshot.charter.phase,
              to: 'waiting_user',
            }),
            next_step: '等待用户补充指令（长时间未收敛）',
          },
          source_ref: sourceRef(msg.projectId, taskId, run.turnSeq, run.createdAt),
        },
      ])
      await maintainQuietly(deps, msg.projectId, taskId, snapshot.charter.bootstrap)
      await deps.notify.askUser({
        projectId: msg.projectId,
        taskId,
        userId: msg.userId,
        text: [
          `[planner] 工人连续自动续跑了 ${run.nudgeCount} 次还没把这一步收尾，先停下来等你看看（已有进度都在，没丢）。`,
          '👉 建议操作：请你参考前面的思维链，直接告诉我你希望先重点做哪一小块，或者发 `/reset` 重开一次，或者直接发"继续"让他继续干活。',
        ].join('\n'),
      })
      return
    }

    const plannerKey = plannerSessionKey(msg.projectId, taskId)
    let plannerPrevEventId: string | undefined
    try {
      const prevPoints = await deps.runtime.listRewindPoints(msg.projectId, plannerKey)
      plannerPrevEventId = prevPoints.points[prevPoints.points.length - 1]?.eventId
    } catch {
      plannerPrevEventId = undefined
    }

    const auditInput: AuditRoundInput = {
      projectId: msg.projectId,
      taskId,
      worktreePath: deps.worktreePathFor(msg.projectId, taskId),
      action: 'worker',
      fromAgent: current,
      toAgent: current,
      workerOutput:
        run.text.trim() === '' && run.workspaceChanged === true
          ? emptyOutputNote(run.nudgeCount)
          : run.text,
      // 本棒输入来自用户时，把**用户原话**一并交给审计（`<user_message>` 段）。
      // 不带它，用户说「这就算完成了」planner 看不见，只能把工人的复述判成「空转」。
      ...(input === 'user' ? { userMessage: payload } : {}),
      // 播报卡「本轮修改」只列这一棒动过的文件（相对开工快照）；
      // 上下文余量同样来自这一棒的执行层上报。
      ...(run.roundChanges === undefined ? {} : { roundChanges: run.roundChanges }),
      ...(run.contextUsage === undefined ? {} : { contextUsage: run.contextUsage }),
      detail,
      // 转人エ时把 `@` 合并进交接消息（同一条），不再另发重复提示
      askUser: {
        userId: msg.userId,
        ...(msg.senderName ? { userName: msg.senderName } : {}),
      },
      ...(deps.roleBlockFor('planner') ? { roleBlock: deps.roleBlockFor('planner') } : {}),
      ...(deps.toolsFor(msg.projectId, 'planner') ? { tools: deps.toolsFor(msg.projectId, 'planner') } : {}),
      // 解析失败重试前要把出错那轮摘出会话，靠它与「本轮是否落下新回退点」比对
      ...(plannerPrevEventId ? { plannerPrevEventId } : {}),
    }

    let audit: Awaited<ReturnType<typeof auditRound>>
    try {
      audit = await auditRound(
        {
          runtime: deps.runtime,
          transcript: deps.transcript,
          notify: deps.notify,
          loadSnapshot: deps.loadSnapshot,
          circuit: () => ({
            counters: snapshot.charter.counters,
            nudgeCount: 0,
            restateRound: restateRounds,
          }),
          ...(deps.runGate ? { runGate: deps.runGate } : {}),
          ...(deps.progress ? { progress: deps.progress } : {}),
          ...(deps.chatCompletion ? { chatCompletion: deps.chatCompletion } : {}),
        },
        auditInput,
      )
    } catch (error) {
      // planner 修复后仍失败：登记为可重试的 planner 审计失败，由外层发失败卡片；
      // 用户点重试时先 abort + rewind 掉出错的 planner 轮次，再重跑（不再重跑工人），
      // 再次失败则直接跳过 planner 输出工人内容并转人工。
      deps.retryRegistry?.remember(msg.projectId, taskId, msg, text, {
        role: 'planner',
        planner: {
          auditInput,
          ...(plannerPrevEventId ? { plannerPrevEventId } : {}),
          workerTurnSeq: run.turnSeq,
          workerCreatedAt: run.createdAt,
          currentAgent: current,
          selfHandoffs,
          restateRounds,
        },
      })
      throw error
    }

    const nextDeviationPatterns =
      audit.decision.verdict === 'RESTART' && audit.decision.deviation_pattern?.trim()
        ? mergeCharterPatch(snapshot.charter, {
            deviation_patterns: [audit.decision.deviation_pattern.trim()],
          }).deviation_patterns
        : undefined

    await deps.commitOps(msg.projectId, taskId, [
      {
        op: 'merge',
        bucket: 'active-tasks',
        entry_key: taskId,
        body: snapshot.taskBody,
        extra: {
          ...snapshot.charter,
          ...(nextDeviationPatterns ? { deviation_patterns: nextDeviationPatterns } : {}),
          counters: audit.counters,
          current_agent: audit.decision.to_agent ?? current,
          next_step: audit.decision.action,
          ...(audit.decision.verdict === 'UNCERTAIN'
            ? {
                phase: guardPhase(deps, {
                  projectId: msg.projectId,
                  taskId,
                  sessionId: snapshot.charter.worker_session_id,
                  from: snapshot.charter.phase,
                  to: 'waiting_user',
                }),
              }
            : {}),
        },
        source_ref: sourceRef(msg.projectId, taskId, run.turnSeq, run.createdAt),
      },
    ])

    if (
      await haltIfCircuit(deps, msg, taskId, {
        counters: audit.counters,
        // 本棒的续跑次数是真的：达上限的已在上面 return，这里只会是 0 或 1
        nudgeCount: run.nudgeCount,
        // 复述轮上限只在本次还要再进 RESTART 复述时才生效，否则复述通过后的正常 PASS 会被误杀
        restateRound: audit.decision.verdict === 'RESTART' ? restateRounds : 0,
        ...(snapshot.charter.bootstrap === true ? { bootstrap: true } : {}),
      })
    )
      return

    switch (audit.decision.verdict) {
      case 'PASS': {
        /*
         * 连续自交接达上限——输入就只剩工人自己的上一次输出，再转也是自我复述。
         *
         * 不在这里拦，planner 一旦漏判 `PASS` 就会空转：2026-11-30 初始化任务实测，
         * 工人在问「项目定位对不对」，planner 连判两次 `PASS + to_agent=worker`，
         * 第二轮工人明确说「我收到的只有上一棒的回传，没有你的确认」，仍在自转。
         *
         * 「工人正文写了『等待用户确认』就拦回 waiting_user」这条 2026-12-11 已删除：
         * 从自然语言里嗅探语义，而且**推翻 planner 刚做完的判定**。`t-mxisd68e-002` 实测：
         * planner 判 `PASS + 正常流转 + 交给 worker`（判对了，用户上一条已拍板「先做 2」），
         * 工人只是仍按 `worker.md` §三 的写法带了「等待用户确认：按第 1 个来还是 1~4」；
         * 播报卡已按 planner 判定说「交给 worker」，100 毫秒后代码又发一张
         * 「需你确认：工人在等你的回答，本轮没有可继续的产出」，同一轮两条消息自相矛盾。
         * 判断「工人是在等用户还是在干活」是语义判定，归 planner（`AUD-WAIT-01`、
         * `AUD-LIVE-08` 已校准）；代码只留拓扑这条客观判据。
         */
        // 「自交接」= 下一棒还是本角色（与输入来自用户还是工人无关）
        const selfHandoff = audit.decision.to_agent === current
        if (selfHandoff && selfHandoffs + 1 > MAX_SELF_HANDOFF) {
          await stopSelfHandoff(deps, msg, taskId, {
            snapshot,
            current,
            turnSeq: run.turnSeq,
            createdAt: run.createdAt,
          })
          return
        }

        if (!audit.decision.to_agent) {
          await settlePassedTask(deps, msg, taskId, { snapshot, audit, workerText: run.text })
          return
        }
        if (selfHandoff) selfHandoffs += 1
        await deps.maintenance.afterHandoff(
          msg.projectId,
          taskId,
          snapshot.charter.bootstrap ? { triggerSource: 'bootstrap' } : undefined,
        )
        input = 'worker'
        payload = run.text
        handoffNote = audit.decision.reason
        continue
      }
      case 'REJECT': {
        input = 'reject'
        payload = buildRejectPayload(audit.decision, audit.summary)
        continue
      }
      case 'UNCERTAIN': {
        // `@用户` 已随交接消息一起投递（`auditRound` 的 `askUser`），此处不再重复发一条。
        // 记忆维护必须照跑：`UNCERTAIN` 是最常发生的出口，初始化任务每轮都判它，
        // 不跑就永远归纳不出 `project-position`，项目将卡在「未初始化」闸门里。
        await maintainQuietly(deps, msg.projectId, taskId, snapshot.charter.bootstrap)
        // 判定者说「这活重开才解决得了」：重开的执行权在用户，这里只发卡提醒，
        // 省掉「明知方向错了还要再打回两轮」的浪费。卡片不带按钮，重开走 /reset。
        if (audit.decision.needs_restart) {
          await deps.notify
            .sendHaltCard({
              projectId: msg.projectId,
              taskId,
              body: [
                '⚠️ 判定者认为当前方向已经跑偏，接着修大概率还是同一个错理解。',
                `他的话：${audit.decision.reason}`,
                '👉 想接着聊，照常发消息就行；想换一条干净会话从头来，发 /reset。',
              ].join('\n'),
              mention: {
                userId: msg.userId,
                ...(msg.senderName ? { userName: msg.senderName } : {}),
              },
            })
            .catch(reportFailure(deps, msg, taskId, '建议重开的熔断卡片'))
        }
        return
      }
      case 'RESTART': {
        // 模型已不能产出 `RESTART`（见 `PLANNER_VERDICTS`），这条路只留给历史数据与夹具；
        // 用户发 `/reset` 走的是另一条指令路径，不经过这里。
        const recentUserText = latestUserText(deps, msg.projectId, taskId)
        restateRounds += 1
        const restarted = await restartTaskFlow(deps, msg, taskId, {
          snapshot,
          current,
          detail,
          runTurnSeq: run.turnSeq,
          deviationPattern: audit.decision.deviation_pattern ?? '未说明',
          deviationReason: audit.decision.reason,
          ...(recentUserText ? { userMessage: recentUserText } : {}),
          restateRounds,
        })
        if (restarted.kind === 'proceed') {
          input = 'worker'
          payload = restarted.payload
          continue
        }
        return
      }
    }
  }

  throw new HarnessError('runtime', `task ${taskId} exceeded ${maxRounds} rounds in one inbound`)
}

/**
 * 面板上的「重开任务」。
 *
 * 重开不可反悔，所以入口只有用户（见 `PLANNER_VERDICTS`）：模型最多在
 * `needs_restart` 里建议，按不按是用户的事。飞书侧只认手打的 `/reset`，
 * 面板走这里复用 `restartTaskFlow`，复述通过后接着跑执行轮。
 */
export async function restartTask(
  deps: InboundDeps,
  msg: InboundMessage,
  taskId: string,
  options: { deviationPattern?: string; deviationReason?: string } = {},
): Promise<{ kind: 'proceed' | 'stop'; message: string }> {
  const snapshot = await deps.loadSnapshot(msg.projectId, taskId)
  const detail = deps.detailFor ? await deps.detailFor(msg.projectId, taskId) : undefined
  const current = snapshot.charter.current_agent || snapshot.workflow[0]?.role || 'worker'
  const outcome = await restartTaskFlow(deps, msg, taskId, {
    snapshot,
    current,
    ...(detail === undefined ? {} : { detail }),
    deviationPattern: options.deviationPattern ?? '由用户主动重开：上一轮方向已跑偏',
    deviationReason: options.deviationReason ?? '用户主动重开任务（/reset 或面板）',
    ...(latestUserText(deps, msg.projectId, taskId)
      ? { userMessage: latestUserText(deps, msg.projectId, taskId)! }
      : {}),
    restateRounds: 0,
  })
  if (outcome.kind === 'stop') {
    return { kind: 'stop', message: '已重开会话，但复述没过（已把详情发到话题里）。' }
  }
  // 复述原文已在工人会话历史里，不再当用户消息落盘（否则 `memory-agent` 会把
  // 模型的复述误当成用户说过的话）
  await continueTask(deps, msg, taskId, outcome.payload, { recordUserTurn: false })
  return { kind: 'proceed', message: '已重开会话并从入口角色接着干。' }
}

type RestartTaskOutcome = { kind: 'proceed'; payload: string } | { kind: 'stop' }

/**
 * 用户最近一条原话（`speaker_role = 'user'`）。
 *
 * 重开包必须带上它：新会话是白纸，工人手里只有 LLM 提炼过的章程；如果偏离恰恰出在
 * 用户原话里某个没被提炼成 `F*` 的细节，那条信息就永久丢了。
 */
function latestUserText(
  deps: InboundDeps,
  projectId: string,
  taskId: string,
): string | undefined {
  try {
    const last = deps.transcript.lastTurn(projectId, taskId)
    return last !== undefined && last.speakerRole === 'user' ? last.content : undefined
  } catch {
    return undefined
  }
}

/**
 * 重开一条干净会话（销毁工人会话 + 回退工作区 + 只读复述 + 复述审校）。
 *
 * 两个调用方共用：内部流转（历史数据 / 夹具里的 `RESTART`），以及面板上的
 * 「重开任务」。重开不可反悔，所以**只有用户能触发**（见 `PLANNER_VERDICTS`）；
 * 飞书侧没有按钮，只认手打 `/reset`。
 *
 * 复述判 `REJECT` 时在额度内再给一次重说机会：一次没说对不等于这活没救，
 * 白扔掉一次重开太贵。`UNCERTAIN`（判定者自己也拿不准）直接交人。
 */
async function restartTaskFlow(
  deps: InboundDeps,
  msg: InboundMessage,
  taskId: string,
  options: {
    snapshot: TaskSnapshot
    current: string
    detail?: AnnounceDetail
    /** 被判偏离那一轮；按钮触发时没有，就不动工作区 */
    runTurnSeq?: number
    deviationPattern: string
    deviationReason: string
    userMessage?: string
    /** 本次 inbound 内已用掉的复述轮次数 */
    restateRounds: number
  },
): Promise<RestartTaskOutcome> {
  const { snapshot } = options
  await deps.runtime.restart(msg.projectId, `worker:${msg.projectId}/${taskId}`)

  // 文件那一半：fork 出新会话之后，把工作区退回**被判偏离那一棒**开始前的样子。
  // 会话是白纸、文件却留着偏离产物的话，重开的工人会直接在错的结果上继续。
  // 还原失败不拦重开（会话已经换了），但必须让用户知道文件没退。
  let workspaceReset = false
  if (options.runTurnSeq !== undefined && deps.git !== undefined) {
    const roundSnapshot = snapshotForTurn(deps, msg.projectId, taskId, options.runTurnSeq)
    if (roundSnapshot !== undefined) {
      try {
        const restored = await deps.git.restoreSnapshotFrom(msg.projectId, taskId, roundSnapshot)
        workspaceReset = true
        console.log(
          `[deviation] 已还原被判偏离那棒的工作区 task=${taskId} removed=${restored.removedFiles.length}`,
        )
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        console.warn(`[deviation] 工作区还原失败 task=${taskId}: ${reason}`)
        await deps.notify
          .sendText({
            projectId: msg.projectId,
            taskId,
            sourceId: `deviation-restore:${msg.messageId}`,
            text:
              `偏离重开：没能把工作区文件回退到这一轮开始前（${reason}）。\n` +
              '⚠️ 请注意：本次重开会保留已经修改的内容。',
            ...mentionField(msg),
          })
          .catch(reportFailure(deps, msg, taskId, '偏离重开的工作区回退还失败通知'))
      }
    }
  }

  const entry = snapshot.workflow.find((role) => role.isEntry)?.role ?? options.current
  const restartText = buildRestartPrompt({
    deviationPattern: options.deviationPattern,
    deviationReason: options.deviationReason,
    entryAgent: entry,
    ...(workspaceReset ? { workspaceReset: true } : {}),
    ...(options.userMessage ? { userMessage: options.userMessage } : {}),
  })

  // 复述额度：`restateRound` 是「允许几次」，这里额外 +1 给一次重说机会。
  const maxAttempts = Math.max(1, deps.limits?.circuit?.restate_round ?? 1) + 1
  const restateProgressReport = progressReportFromLimits(deps.limits, deps.notify)
  let attempt = 0
  let lastText = ''

  while (attempt < maxAttempts) {
    attempt += 1
    const restateRound = options.restateRounds + (attempt - 1)

    const restateRun = await runWorkerRound(
      {
        runtime: deps.runtime,
        transcript: deps.transcript,
        git: deps.git,
        ...(deps.listChangedFiles ? { listChangedFiles: deps.listChangedFiles } : {}),
      },
      {
        projectId: msg.projectId,
        taskId,
        worktreePath: deps.worktreePathFor(msg.projectId, taskId),
        toAgent: entry,
        // 第二轮复述时把上一轮的偏差也带上，否则它会照着同一个理解再说一遍
        userMessage:
          attempt === 1
            ? restartText
            : `${restartText}\n\n上次复述没通过：${lastText.trim().slice(0, 200)}`,
        memoryText: snapshot.workerMemoryText ?? snapshot.memoryText,
        charterText: renderCharterText(snapshot),
        expectedOutput: '只输出 3–5 行「本轮目标 + 避坑点」即停，不动手修改或执行',
        // 复述短轮同样是工人会话，恒取 `worker` 角色块，避免工作流入口叫 `planner` 时串台
        ...(deps.roleBlockFor('worker') ? { roleBlock: deps.roleBlockFor('worker') } : {}),
        ...(deps.limits?.watchdog ? { watchdog: deps.limits.watchdog } : {}),
        ...(deps.limits?.nudgeLimit !== undefined ? { nudgeLimit: deps.limits.nudgeLimit } : {}),
        ...(deps.limits?.turnTimeoutMs !== undefined ? { timeoutMs: deps.limits.turnTimeoutMs } : {}),
        restate: true,
        ...(restateProgressReport ? { progressReport: restateProgressReport } : {}),
      },
    )
    await writeBackWorkerSession(deps, msg, taskId, snapshot, restateRun)
    lastText = restateRun.text

    if (restateRun.stalled) {
      await maintainQuietly(deps, msg.projectId, taskId, snapshot.charter.bootstrap)
      await deps.notify.askUser({
        projectId: msg.projectId,
        taskId,
        userId: msg.userId,
        text: `复述短轮续跑 ${restateRun.nudgeCount} 次仍未收敛，先停在这里。请给更具体的指令，或点点面板上的重开。`,
      })
      return { kind: 'stop' }
    }

    // 复述轮是只读轮：不跑门禁、不读清单，避免拿「没写 gates.json」误判。
    const restateAudit = await auditRound(
      {
        runtime: deps.runtime,
        transcript: deps.transcript,
        notify: deps.notify,
        loadSnapshot: deps.loadSnapshot,
        circuit: () => ({
          counters: snapshot.charter.counters,
          nudgeCount: 0,
          restateRound,
        }),
      },
      {
        projectId: msg.projectId,
        taskId,
        worktreePath: deps.worktreePathFor(msg.projectId, taskId),
        action: 'worker',
        fromAgent: entry,
        toAgent: entry,
        workerOutput: restateRun.text,
        mode: 'audit_restate',
        restateRound,
        ...(restateRun.roundChanges === undefined
          ? {}
          : { roundChanges: restateRun.roundChanges }),
        ...(restateRun.contextUsage === undefined
          ? {}
          : { contextUsage: restateRun.contextUsage }),
        ...(options.detail === undefined ? {} : { detail: options.detail }),
        ...(deps.roleBlockFor('planner') ? { roleBlock: deps.roleBlockFor('planner') } : {}),
        ...(deps.toolsFor(msg.projectId, 'planner')
          ? { tools: deps.toolsFor(msg.projectId, 'planner') }
          : {}),
      },
    )

    const outcome = resolveRestateVerdict(restateAudit.decision.verdict, {
      allowRetry: attempt < maxAttempts,
    })
    if (outcome.kind === 'proceed') {
      return { kind: 'proceed', payload: restateRun.text }
    }
    if (outcome.kind === 'retry') continue

    await maintainQuietly(deps, msg.projectId, taskId, snapshot.charter.bootstrap)
    await deps.notify.askUser({
      projectId: msg.projectId,
      taskId,
      userId: msg.userId,
      text: `自动化已暂停：${outcome.reason}。回复「继续」或发 /reset。`,
    })
    return { kind: 'stop' }
  }

  return { kind: 'stop' }
}
