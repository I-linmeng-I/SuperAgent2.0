/**
 * 入口消息全链路（docs/orchestration.md §2 架构图）。
 *
 * 顺序：控制面短路 → 归属判定（router）→ 建/并任务 → 逐棒驱动（含门禁同步）。
 * 不判定语义（`planner` 判）、不改写原文（逐字落盘后投递）。
 */

import { HarnessError } from '../domain/errors.js'
import type { InboundMessage } from '../domain/message.js'
import { DEFAULT_ORCHESTRATION_CONFIG } from '../config/defaults.js'
import { decideProject } from '../agents/router.js'
import { callPlanner } from '../agents/planner.js'
import { buildRestartPrompt } from './deviation.js'
import { buildCreateTaskOps } from './lifecycle.js'
import { helpText, parseResetArgs, resolveCommand } from './commands.js'
import { buildHandoffPrompt } from './handoff.js'
import { evaluateCircuit, type CircuitLimits } from './circuit.js'
import { computeEffectKey } from './effect-key.js'
import { checkPhaseTransition, type Phase } from './task-state.js'
import { auditRound, runWorkerRound, type TaskSnapshot } from './worker-report.js'
import {
  buildUniversalDefaultWorkflowOp,
  describeWorkflowFallback,
  isBootstrapPlaceholderWorkflow,
  type WorkflowFallbackReason,
} from './workflow-resolve.js'
import {
  BOOTSTRAP_OPENING,
  BOOTSTRAP_TASK_TITLE,
  isProjectInitialized,
} from './bootstrap.js'
import { removeGatesFile, syncGatesFromWorktree, writeEmptyGatesFile } from './gates-file.js'
import { type GateResultSummary, type GateRunInput } from './gate.js'
import { PROJECT_POSITION_ENTRY_KEY, type MemoryOp, type SourceRef } from '../memory/index.js'
import type { AnnounceDetail } from '../domain/gates.js'
import type { PermissionCheckResult, ProjectChannelStatus } from '../domain/channel-status.js'
import type { TaskDirector } from './director.js'
import type { MaintenanceScheduler } from './maintenance.js'
import type { WorkerWatchdogLimits } from '../agents/worker.js'

export interface InboundDeps {
  runtime: import('../agents/runtime.js').AgentRuntimePort
  memory: import('./ports.js').MemoryPort
  transcript: import('./ports.js').TranscriptPort
  git: import('./ports.js').GitPort
  command: import('./ports.js').CommandPort
  notify: import('./notify.js').Notifier
  director: TaskDirector
  maintenance: MaintenanceScheduler
  loadSnapshot: (projectId: string, taskId: string) => Promise<TaskSnapshot>
  readChecklist: (projectId: string, taskId: string) => Promise<string | undefined>
  writeChecklist: (projectId: string, taskId: string, content: string) => Promise<void>
  /** 门禁被清空时删掉 `checklist.md`（否则会一直跑上一轮的命令） */
  removeChecklist: (projectId: string, taskId: string) => Promise<void>
  checkpointPath: (projectId: string, taskId: string) => string
  worktreePathFor: (projectId: string, taskId: string) => string
  commitOps: (projectId: string, taskId: string, ops: MemoryOp[]) => Promise<void>
  runGate?: (input: GateRunInput) => Promise<{ summary: GateResultSummary; tampered: boolean }>
  /** 任务话题的建/并入（`lark.openTaskTopic` / `relayUserMessageToTask`） */
  taskTopic: {
    open(input: {
      projectId: string
      taskId: string
      chatId: string
      triggerMessageId: string
      initialText: string
      title?: string
    }): Promise<{ topicId: string; rootMessageId: string }>
    relay(input: { projectId: string; taskId: string; text: string }): Promise<void>
  }
  baseBranchFor: (projectId: string) => string
  toolsFor: (role: 'router' | 'planner' | 'worker' | 'memory') => readonly string[] | undefined
  roleBlockFor: (agent: string) => string | undefined
  /**
   * 播报详细度。优先级：任务级 `/verbose` 覆盖 > 项目配置 `orchestration.detail` > `full`。
   */
  detailFor?: (projectId: string, taskId: string) => Promise<AnnounceDetail>
  /** `/verbose on|off` 的写入口；缺省时指令如实回复「未接入」 */
  setTaskVerbose?: (projectId: string, taskId: string, on: boolean) => Promise<void>
  /**
   * 通信层只读能力（`/perms` `/outbox` 用）。
   *
   * 缺省时这两条指令**如实回复「未接入」**，不静默吞掉（原先就是静默无回应的缺陷）。
   */
  channel?: {
    permissions(projectId: string): Promise<PermissionCheckResult>
    status(projectId: string): ProjectChannelStatus | undefined
  }
  newTaskId: () => string
  now: () => string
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
    /** 单轮等待超时（毫秒）；缺省不设时限 */
    turnTimeoutMs?: number
  }
}

export interface InboundOutcome {
  kind: 'command' | 'created' | 'attached' | 'ignored'
  taskId?: string
}

const DEFAULT_MAX_ROUNDS = DEFAULT_ORCHESTRATION_CONFIG.inbound.maxRounds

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
    await deps.memory.listActive('L1', msg.projectId, 'calibration'),
  )
  if (!initialized) {
    if (msg.taskId) {
      const taskId = msg.taskId
      await deps.director.run(taskId, () => continueTask(deps, msg, taskId, msg.text))
      return { kind: 'attached', taskId }
    }
    const taskId = await createTask(deps, msg, BOOTSTRAP_TASK_TITLE, { bootstrap: true })
    return { kind: 'created', taskId }
  }

  if (msg.taskId) {
    const taskId = msg.taskId
    await deps.director.run(taskId, () => continueTask(deps, msg, taskId, msg.text))
    return { kind: 'attached', taskId }
  }

  // 话题外：归属判定
  const snapshotList = await deps.memory.listActive('L1', msg.projectId, 'active-tasks')
  const chooserPrompt = buildHandoffPrompt({
    action: 'user',
    toAgent: 'router',
    charterText: [
      '活跃任务（task_id | 标题 | 阶段）：',
      ...snapshotList.map((entry) => {
        const extra = entry.extra as { phase?: string }
        return `- ${entry.entryKey} | ${entry.title} | ${extra.phase ?? 'active'}`
      }),
    ].join('\n'),
    memoryText: await deps.memory.renderFor('router', { projectId: msg.projectId }),
    expectedOutput: '判断这条消息是并入已有任务还是新建任务',
    userMessage: msg.text,
    instruction: 'mode=attach_or_create',
  })

  const decision = await decideProject(deps.runtime, {
    projectId: msg.projectId,
    prompt: chooserPrompt,
    ...(deps.toolsFor('router') ? { tools: deps.toolsFor('router') } : {}),
  })

  if (decision.decision === 'attach' && decision.task_id) {
    const taskId = decision.task_id
    // 话题外发的消息要在旧任务话题内复述一条，否则用户看不到上下文（逐字投递，零改写）
    await deps.taskTopic.relay({ projectId: msg.projectId, taskId, text: msg.text })
    await deps.director.run(taskId, () => continueTask(deps, msg, taskId, msg.text))
    return { kind: 'attached', taskId }
  }

  const taskId = await createTask(deps, msg, decision.title ?? msg.text)
  return { kind: 'created', taskId }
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
      userId: msg.userId,
      text: `未知指令 /${command.cmd.name}。\n${helpText()}`,
    })
    return
  }
  if (command.kind === 'scope-violation') {
    await deps.notify.askUser({
      projectId: msg.projectId,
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
      userId: msg.userId,
      text,
    })
    return
  }

  if (command.cmd.name === 'outbox') {
    const text = describeOutbox(deps, msg.projectId)
    await deps.notify.askUser({
      projectId: msg.projectId,
      ...(taskId ? { taskId } : {}),
      userId: msg.userId,
      text,
    })
    return
  }

  if (!taskId) return

  if (command.cmd.name === 'status') {
    const charter = await deps.memory.readCharter(msg.projectId, taskId)
    await deps.notify.sendText({
      projectId: msg.projectId,
      taskId,
      sourceId: `status:${msg.messageId}`,
      text: charter
        ? `[planner] 阶段 ${charter.phase} · 当前 ${charter.current_agent || '-'} · 计数器 restart ${charter.counters.auto_restart} / reject ${charter.counters.reject_streak} / gate ${charter.counters.gate_fail_streak}`
        : '[planner] 该任务还没有章程。',
    })
    return
  }

  if (command.cmd.name === 'reinit') {
    // 初始化状态的真源只有 `calibration.project-position`：重置 = 把它置为 invalidated。
    // 下一条普通消息会重新命中初始化闸门，进入固定剧本。
    const entries = await deps.memory.listActive('L1', msg.projectId, 'calibration')
    const target = entries.find(
      (entry) =>
        entry.bucket === 'calibration' &&
        entry.status === 'active' &&
        entry.entryKey === PROJECT_POSITION_ENTRY_KEY,
    )
    if (target) {
      const charter = await deps.memory.readCharter(msg.projectId, taskId)
      const userTurn = deps.transcript.appendTurn(msg.projectId, taskId, {
        sessionId: charter?.worker_session_id ?? `pending-${taskId}`,
        speakerRole: 'user',
        content: '/reinit',
      })
      const ops: MemoryOp[] = [
        {
          op: 'invalidate',
          bucket: 'calibration',
          entry_key: PROJECT_POSITION_ENTRY_KEY,
          reason: '用户 /reinit 主动重置初始化状态',
          source_ref: sourceRef(msg.projectId, taskId, userTurn.turnSeq, userTurn.createdAt),
        },
      ]
      await deps.commitOps(msg.projectId, taskId, ops).catch(() => undefined)
    }
    await deps.notify.sendText({
      projectId: msg.projectId,
      taskId,
      sourceId: `reinit:${msg.messageId}`,
      text: target
        ? '已重置初始化状态。下一条消息会重新进入初始化（项目定位 → 工作流 → 协作约定）。'
        : '当前项目尚未初始化，无需重置。',
    })
    return
  }

  if (command.cmd.name === 'stop') {
    await deps.runtime.abort(`worker:${msg.projectId}/${taskId}`).catch(() => undefined)

    // §4.1 步骤 2：回退到本棒开始前。事件 id 只从 `flow_effects` 取回，不猜。
    const lastTurn = deps.transcript.lastTurn(msg.projectId, taskId)
    const rewind = await rewindWorkerToTurnStart(deps, msg.projectId, taskId, lastTurn?.turnSeq)

    await deps.notify.sendText({
      projectId: msg.projectId,
      taskId,
      sourceId: `stop:${msg.messageId}`,
      text: rewind.note,
    })

    const charter = await deps.memory.readCharter(msg.projectId, taskId)
    if (charter && lastTurn) {
      // §4.1 步骤 4：留一条 REJECT 流水但不动计数器
      deps.transcript.appendHandoff(msg.projectId, taskId, {
        sessionId: charter.worker_session_id,
        fromAgent: null,
        toAgent: null,
        verdict: 'REJECT',
        action: '用户中止',
        reason: rewind.note,
        sourceTurnSeq: lastTurn.turnSeq,
      })
      await deps.commitOps(msg.projectId, taskId, [
        {
          op: 'merge',
          bucket: 'active-tasks',
          entry_key: taskId,
          body: '（用户 /stop 中止）',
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
      ]).catch(() => undefined)
    }
    return
  }

  if (command.cmd.name === 'reset') {
    const request = parseResetArgs(command.cmd.args)
    await deps.runtime.restart(msg.projectId, `review:${msg.projectId}/${taskId}`)
    await deps.runtime.restart(msg.projectId, `worker:${msg.projectId}/${taskId}`)
    const charter = await deps.memory.readCharter(msg.projectId, taskId)
    const lastTurn = deps.transcript.lastTurn(msg.projectId, taskId)
    if (charter && lastTurn) {
      await deps.commitOps(msg.projectId, taskId, [
        {
          op: 'merge',
          bucket: 'active-tasks',
          entry_key: taskId,
          body: '（用户 /reset 重开）',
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
    await deps.notify.sendText({
      projectId: msg.projectId,
      taskId,
      sourceId: `reset:${msg.messageId}`,
      text: `已重开（${request.tier}）。新会话已建立。`,
    })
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
        text: '用法：/verbose on|off（on = 每棒完整播报；off = 每棒只发工人行 + 判定词）',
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
          ? '已切到完整播报（每棒附门禁摘要与章程变更）。'
          : '已切到精简播报（每棒只发工人行 + 判定词；仍每棒都发）。',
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
  try {
    const result = await deps.channel.permissions(projectId)
    const missingRequired = result.missingRequired.map((item) => item.scope)
    const missingOptional = result.missingOptional.map((item) => item.scope)
    const granted = result.grantedScopes.length
    if (result.error !== undefined) return `权限查询失败：${result.error}（已开通 ${granted} 项）`
    if (missingRequired.length === 0) {
      return `权限齐全：已开通 ${granted} 项${
        missingOptional.length > 0 ? `；可选权限缺 ${missingOptional.join(', ')}` : ''
      }`
    }
    return `缺必检权限：${missingRequired.join(', ')}（已开通 ${granted} 项）`
  } catch (error) {
    return `权限查询失败：${error instanceof Error ? error.message : String(error)}`
  }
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

/**
 * `/stop` 的会话回退（§4.1 步骤 2）。
 *
 * 只回退**工人会话**：文件改动都在它身上。任务（`review:`）会话的回退点目前没有落库，
 * 所以这一半**未接线** —— 如实降级提示，绝不静默当作回退成功。
 *
 * 事件 id 只从 `flow_effects`（`recordEffect` 在 `runWorkerRound` 里登记）取回，
 * 用 `turn_seq` 重算同一个 `effectKey`，不猜 id。
 */
export async function rewindWorkerToTurnStart(
  deps: Pick<InboundDeps, 'runtime' | 'transcript'>,
  projectId: string,
  taskId: string,
  turnSeq: number | undefined,
): Promise<{ rewound: boolean; note: string }> {
  if (turnSeq === undefined) {
    return { rewound: false, note: '已中止（该任务还没有可回退的轮次）。请说明下一步。' }
  }
  const key = computeEffectKey({
    projectId,
    taskId,
    step: 'rewind-point',
    sourceId: String(turnSeq),
    ordinal: 0,
  })
  const effect = deps.transcript.getEffect(projectId, taskId, key)
  const eventId =
    typeof effect?.payload['eventId'] === 'string' ? effect.payload['eventId'] : undefined
  if (eventId === undefined) {
    return {
      rewound: false,
      note: '已中止，但本轮起点不可用，未回退文件。请检查后 /reset，或直接说明下一步。',
    }
  }
  try {
    const result = await deps.runtime.rewind(
      projectId,
      `worker:${projectId}/${taskId}`,
      eventId,
      'conversation-and-files',
    )
    if (result.outcome === 'success') {
      return { rewound: true, note: '已中止并回退到本轮开始前。请说明下一步。' }
    }
    return {
      rewound: false,
      note: `回退失败（${result.outcome}），已停在当前状态，请检查后 /reset。`,
    }
  } catch (error) {
    return {
      rewound: false,
      note: `回退失败（${error instanceof Error ? error.message : String(error)}），已停在当前状态。`,
    }
  }
}

/**
 * 工人一轮之后同步门禁（§8.0）。
 *
 * 工人可能在任意一轮写 `gates.json`（也可能永远不写），所以**每棒都读一次**：
 * 有门禁就写 `checklist.md` 并锁哈希，没有就删掉旧清单 —— 本棒的审计立刻能拿到
 * `gate_result`。校验问题只记流水（`action = '门禁条目被忽略'`），不中断任务、
 * 不打回工人、不重开：那只会烧钱，而且真强制不了。
 */
async function syncGatesForRound(
  deps: InboundDeps,
  msg: InboundMessage,
  taskId: string,
  snapshot: TaskSnapshot,
  turn: { turnSeq: number; createdAt: string },
): Promise<{ gateTypes: string[] }> {
  const worktreePath = deps.worktreePathFor(msg.projectId, taskId)
  const result = await syncGatesFromWorktree(
    { writeChecklist: deps.writeChecklist, removeChecklist: deps.removeChecklist },
    { projectId: msg.projectId, taskId, worktreePath },
  )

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

async function createTask(
  deps: InboundDeps,
  msg: InboundMessage,
  title: string,
  options: { bootstrap?: boolean } = {},
): Promise<string> {
  const bootstrap = options.bootstrap === true
  const taskId = deps.newTaskId()
  // 先建话题：后续所有 handoff 都靠 (projectId, taskId) 定位话题（sendToTask）
  const topic = await deps.taskTopic.open({
    projectId: msg.projectId,
    taskId,
    chatId: msg.chatId,
    triggerMessageId: msg.messageId,
    initialText: bootstrap ? BOOTSTRAP_OPENING : '[planner] 收到，开始拆解这条任务。',
    title: title.slice(0, 40),
  })
  await deps.git.createWorktree(msg.projectId, taskId, deps.baseBranchFor(msg.projectId))
  // 空 gates.json 由代码写入（零 LLM）：工人有东西可覆盖，「空」也是显式语义（= 无门禁）
  await writeEmptyGatesFile(deps.worktreePathFor(msg.projectId, taskId))
  await deps.runtime.restart(msg.projectId, `worker:${msg.projectId}/${taskId}`).catch(() => undefined)

  const existingWorkflow = await deps.memory.listActive('L1', msg.projectId, 'workflow')
  const userTurn = deps.transcript.appendTurn(msg.projectId, taskId, {
    sessionId: `pending-${taskId}`,
    speakerRole: 'user',
    content: msg.text,
  })

  const createOps = buildCreateTaskOps({
    projectId: msg.projectId,
    taskId,
    topicId: topic.topicId,
    chatId: msg.chatId,
    rootMessageId: topic.rootMessageId,
    workerSessionId: `pending-${taskId}`,
    title,
    body: msg.text.slice(0, 200),
    checklistPath: deps.checkpointPath(msg.projectId, taskId),
    gateTypes: [],
    sourceRef: sourceRef(msg.projectId, taskId, userTurn.turnSeq, userTurn.createdAt),
    hasWorkflow: existingWorkflow.length > 0,
    ...(bootstrap ? { bootstrap: true } : {}),
  })

  // 初始化占位不能带进普通任务：否则「本棒产出要求」会一直是初始化剧本，
  // 审计也照剧本判。同 key `supersede`，历史留档。
  if (!bootstrap) {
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
  }

  await deps.commitOps(msg.projectId, taskId, createOps)

  // 门禁不在建单时设定：由工人每轮在 `gates.json` 里提出、代码机械校验（`syncGatesForRound`）。
  // 初始化任务天然没有门禁（`gates.json` 是空的），无需特殊分支。
  await continueTask(deps, msg, taskId, msg.text)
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
): Promise<void> {
  try {
    await deps.notify.sendText({
      projectId,
      taskId,
      sourceId: `workflow-fallback:${reasons.join('+')}`,
      text: `[planner] 工作流不可用（${describeWorkflowFallback(
        reasons,
      )}），已改用默认单角色流程（worker；可自交接继续多轮，也可直接结单）。任务照常进行，请修好工作流定义。`,
    })
  } catch {
    // 通知失败不阻断任务：降级本身已生效
  }
}

/** 用户回话后驱动若干棒，直到结单/转人工/熔断 */
export async function continueTask(
  deps: InboundDeps,
  msg: InboundMessage,
  taskId: string,
  text: string,
): Promise<void> {
  const maxRounds = deps.maxRounds ?? DEFAULT_MAX_ROUNDS
  // 一次读到位：本棒的播报详细度不随棒变化（/verbose 只在棒与棒之间改）
  const detail = (await deps.detailFor?.(msg.projectId, taskId)) ?? 'full'
  let input: 'user' | 'worker' = 'user'
  let payload = text

  for (let round = 1; round <= maxRounds; round += 1) {
    const snapshot = await deps.loadSnapshot(msg.projectId, taskId)
    if (snapshot.workflowFallback && snapshot.workflowFallback.length > 0) {
      await announceWorkflowFallback(
        deps,
        msg.projectId,
        taskId,
        snapshot.workflowFallback,
      )
    }
    const current =
      snapshot.charter.current_agent ||
      snapshot.workflow.find((role) => role.isEntry)?.role ||
      'assistant'
    const expectedOutput =
      snapshot.workflow.find((role) => role.role === current)?.expectedOutput ?? '完成本棒'

    const run = await runWorkerRound(
      { runtime: deps.runtime, transcript: deps.transcript },
      {
        projectId: msg.projectId,
        taskId,
        worktreePath: deps.worktreePathFor(msg.projectId, taskId),
        toAgent: current,
        userMessage: input === 'user' ? payload : `上一棒产出：\n${payload}`,
        memoryText: snapshot.memoryText,
        charterText: snapshot.taskTitle,
        expectedOutput,
        ...(deps.roleBlockFor(current) ? { roleBlock: deps.roleBlockFor(current) } : {}),
        ...(deps.toolsFor('worker') ? { tools: deps.toolsFor('worker') } : {}),
        ...(deps.limits?.watchdog ? { watchdog: deps.limits.watchdog } : {}),
        ...(deps.limits?.nudgeLimit !== undefined ? { nudgeLimit: deps.limits.nudgeLimit } : {}),
        ...(deps.limits?.turnTimeoutMs !== undefined ? { timeoutMs: deps.limits.turnTimeoutMs } : {}),
      },
    )

    // 门禁同步：工人本轮可能刚写了 gates.json，所以本棒审计就能拿到 gate_result
    const gateSync = await syncGatesForRound(deps, msg, taskId, snapshot, {
      turnSeq: run.turnSeq,
      createdAt: run.createdAt,
    })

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
      await deps.notify.askUser({
        projectId: msg.projectId,
        taskId,
        userId: msg.userId,
        text: `[planner] 已自动续跑 ${run.nudgeCount} 次仍未收敛，先停在这里。请给更具体的指令，或发 /reset 重开。`,
      })
      return
    }

    const audit = await auditRound(
      {
        runtime: deps.runtime,
        transcript: deps.transcript,
        notify: deps.notify,
        loadSnapshot: deps.loadSnapshot,
        circuit: () => ({
          counters: snapshot.charter.counters,
          nudgeCount: 0,
          restateRound: 0,
        }),
        ...(deps.runGate ? { runGate: deps.runGate } : {}),
        readChecklist: deps.readChecklist,
      },
      {
        projectId: msg.projectId,
        taskId,
        worktreePath: deps.worktreePathFor(msg.projectId, taskId),
        action: 'worker',
        fromAgent: current,
        toAgent: current,
        workerOutput: run.text,
        handoffSeq: round,
        detail,
        ...(deps.roleBlockFor('planner') ? { roleBlock: deps.roleBlockFor('planner') } : {}),
        ...(deps.toolsFor('planner') ? { tools: deps.toolsFor('planner') } : {}),
      },
    )

    await deps.commitOps(msg.projectId, taskId, [
      {
        op: 'merge',
        bucket: 'active-tasks',
        entry_key: taskId,
        body: snapshot.taskBody,
        extra: {
          ...snapshot.charter,
          counters: audit.counters,
          // 门禁类型由**实际解析出的门禁**反推（planner 不产出它也判不了它）
          gate_types: gateSync.gateTypes,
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

    const halted = evaluateCircuit(
      {
        counters: audit.counters,
        // 本棒的续跑次数是真的：达上限的已在上面 return，这里只会是 0 或 1
        nudgeCount: run.nudgeCount,
        restateRound: 0,
      },
      deps.limits?.circuit,
    )
    if (halted.halt) {
      await deps.notify.askUser({
        projectId: msg.projectId,
        taskId,
        userId: msg.userId,
        text: `自动化已暂停：${halted.reason}。回复「继续」或发 /reset。`,
      })
      return
    }

    switch (audit.decision.verdict) {
      case 'PASS': {
        if (!audit.decision.to_agent) {
          // 先把工人改动落到 task/<tid> 分支，否则合并预演看不到任何内容
          // 提议合并前删掉 gates.json（零 LLM）：别让它被 `git add -A` 带进任务分支
          await removeGatesFile(deps.worktreePathFor(msg.projectId, taskId))
          await deps.git.commitWorktree(
            msg.projectId,
            taskId,
            `task(${taskId}): ${audit.decision.action}`,
          )
          const probe = await deps.git.probeMerge(msg.projectId, taskId)
          await deps.notify.sendMergeCard({
            projectId: msg.projectId,
            taskId,
            title: `任务 ${taskId} 待合并`,
            ...(probe.status === 'conflict' ? { conflictFiles: probe.files } : {}),
          })
          return
        }
        await deps.maintenance.afterHandoff(msg.projectId, taskId)
        input = 'worker'
        payload = run.text
        continue
      }
      case 'REJECT': {
        input = 'worker'
        payload = audit.decision.reason
        continue
      }
      case 'UNCERTAIN': {
        await deps.notify.askUser({
          projectId: msg.projectId,
          taskId,
          userId: msg.userId,
          text: `需你确认：${audit.decision.reason}`,
        })
        return
      }
      case 'RESTART': {
        await deps.runtime.restart(msg.projectId, `worker:${msg.projectId}/${taskId}`)
        const entry =
          snapshot.workflow.find((role) => role.isEntry)?.role ?? current
        await deps.notify.sendText({
          projectId: msg.projectId,
          taskId,
          sourceId: `restart:${taskId}:${round}`,
          text: buildRestartPrompt({
            deviationPattern: audit.decision.deviation_pattern ?? '未说明',
            entryAgent: entry,
          }),
        })
        return
      }
    }
  }

  throw new HarnessError('runtime', `task ${taskId} exceeded ${maxRounds} rounds in one inbound`)
}
