/**
 * 工人的一轮，以及「产出 → 门禁 → 审计 → 派发/打回/重开/找人」回路
 * （docs/orchestration.md §6 的 12 步）。
 *
 * 边界：不决定「该不该开任务」（inbound）、不改记忆 aside from `active-tasks` 的 flow 字段。
 */

import { HarnessError } from '../domain/errors.js'
import { callPlanner, plannerSessionKey } from '../agents/planner.js'
import {
  runWorker,
  workerSessionKey,
  WORKER_NUDGE_LIMIT,
  WORKER_WATCHDOG_MAX_ELAPSED_MS,
  WORKER_WATCHDOG_MAX_IDENTICAL_TOOL_CALLS,
  WORKER_WATCHDOG_MAX_TOOL_CALLS,
  type WorkerNudgeEvent,
  type WorkerWatchdogLimits,
} from '../agents/worker.js'
import type { WatchdogReason } from '../harness/types.js'
import { formatElapsed, renderProgressNote } from '../domain/progress-note.js'
import { emptyProgress, renderTaskChecklist } from '../domain/progress.js'
import {
  validateTaskDecision,
  type TaskDecision,
} from '../agents/decision.js'
import type { ActiveTaskExtra } from '../memory/index.js'
import type { AnnounceDetail } from '../domain/gates.js'
import { buildHandoffPrompt, localTimeText } from './handoff.js'
import { nextCounters, evaluateCircuit, type CircuitState } from './circuit.js'
import {
  clip,
  formatHandoffMessage,
  formatWorkerBlock,
  formatWorkerLine,
  WORKER_SUMMARY_MAX,
  type Notifier,
} from './notify.js'
import type { GateResultSummary, GateRunInput } from './gate.js'
import { readGatesFile } from './gates-file.js'
import { readChangesFile } from './changes-file.js'
import { readStatusFile } from './status-file.js'
import { readServiceFile, writeEmptyServiceFile } from './service-file.js'
import {
  accumulateProgress,
  recordProgress,
  type ChatCompletion,
  type ProgressStore,
} from './progress-file.js'
import { createThinkingStreamController } from './thinking-stream.js'
import { entryAgentOf, handoffTargets, type WorkflowRole } from './lifecycle.js'
import type { ContextUsage } from '../agents/runtime.js'
import { isOrchestrationFile } from '../domain/orchestration-files.js'
import type { FileChangeStat } from '../git/index.js'
import type { AgentRuntimePort, GitPort, TranscriptPort } from './ports.js'
import type { WorktreeSnapshot } from '../git/snapshot.js'
import type { WorkflowFallbackReason } from './workflow-resolve.js'
import { computeEffectKey } from './effect-key.js'

export interface TaskSnapshot {
  charter: ActiveTaskExtra
  taskTitle: string
  taskBody: string
  workflow: WorkflowRole[]
  /**
   * `workflow` 已被 `resolveWorkflow` 降级替换时的原因。
   *
   * 缺省 = 原样可用。审计 / 门禁 / 结单链路不因它改变，只是把定义换成通用默认。
   */
  workflowFallback?: readonly WorkflowFallbackReason[]
  /** planner 视角渲染好的注入文本 */
  memoryText: string
  /** worker 视角渲染好的注入文本（严格隔离 auditor-identity / trait / workflow） */
  workerMemoryText?: string
}

export interface WorkerRoundInput {
  projectId: string
  taskId: string
  worktreePath: string
  toAgent: string
  userMessage: string
  memoryText: string
  charterText: string
  expectedOutput: string
  roleBlock?: string
  tools?: readonly string[]
  timeoutMs?: number
  /** 看门狗阈值覆盖（缺省取 `orchestration.json`） */
  watchdog?: WorkerWatchdogLimits
  /** 棒内自动续跑上限覆盖（缺省取 `orchestration.json`） */
  nudgeLimit?: number
  /** 复述短轮：工具面收窄为只读（`spec.ts` 的 `RESTATE_READONLY_TOOLS`） */
  restate?: boolean
  /** 长轮进度播报（§9.2）；缺省不发 */
  progressReport?: ProgressReportOptions
}

/** 长轮进度播报的参数 */
export interface ProgressReportOptions {
  notify: Notifier
  /** 间隔（毫秒）；`<= 0` = 关闭 */
  everyMs: number
  /** 思考链末尾字数覆盖（缺省 `orchestration.json`） */
  reasoningChars?: number
}

/**
 * 由运行参数组装播报选项；`progressEveryMs <= 0` 返回 `undefined`（关闭）。
 *
 * 三个工人入口（主工人轮 / 复述短轮 / 冲突修复轮）共用，避免各写一遍。
 */
export function progressReportFromLimits(
  limits: { progressEveryMs?: number; progressReasoningChars?: number } | undefined,
  notify: Notifier,
): ProgressReportOptions | undefined {
  const everyMs = limits?.progressEveryMs ?? 0
  if (everyMs <= 0) return undefined
  return {
    notify,
    everyMs,
    ...(limits?.progressReasoningChars === undefined
      ? {}
      : { reasoningChars: limits.progressReasoningChars }),
  }
}

/** 被掐轮零文本、但工作区确实改了：给审计一句机器事实，别让它只看到空串。 */
export function emptyOutputNote(nudgeCount: number): string {
  return (
    `（本轮被看门狗中止并自动续跑 ${nudgeCount} 次，工人未输出总结；` +
    '工作区已有改动，结合检查项结果与「本轮修改」就能判，不必当成什么都没做）'
  )
}

export interface WorkerRoundResult {
  text: string
  sessionId: string
  entryEventId?: string
  turnSeq: number
  /** 该轮的 `raw_turns.created_at`（L1 `sourceRef.ts` 必须与它逐字相等） */
  createdAt: string
  /** 本棒内自动续跑次数（§9.2） */
  nudgeCount: number
  /** 续跑用尽且零文本、零工作区变化，上层应转 `UNCERTAIN` 并 `@用户` */
  stalled: boolean
  /** 本棒结束时工作区相对开始时是否有变化（未接入 git 端口时为 undefined） */
  workspaceChanged?: boolean
  /**
   * 本棒增量改动（相对开工快照的树）。
   *
   * 播报卡「本轮修改」用它，只列这一棒动过的文件；拿不到时上游退回任务累计口径。
   */
  roundChanges?: FileChangeStat[]
  /** 本棒结束时的上下文占用（执行层上报；没上报则不显示） */
  contextUsage?: ContextUsage
}

/** 看门狗触发维度 → 人读原因（写进 `handoff_logs.reason`） */
function describeWatchdog(
  reason: WatchdogReason | undefined,
  limits: { maxElapsedMs: number; maxToolCalls: number; maxIdenticalToolCalls: number },
): string {
  switch (reason) {
    case 'elapsed':
      return `单轮超过 ${Math.round(limits.maxElapsedMs / 60_000)} 分钟`
    case 'tool-calls':
      return `单轮工具调用超过 ${limits.maxToolCalls} 次`
    case 'identical-tool-calls':
      return `同一工具同参数连续 ${limits.maxIdenticalToolCalls} 次原地重试`
    default:
      return '单轮超过看门狗阈值'
  }
}

/**
 * 长轮进度播报（§9.2「过程可见性」）。
 *
 * 起一个独立定时器读执行层的**运行中快照**；返回清理函数由调用方在 `finally` 里执行，
 * 本棒结束后绝不残留。定时器 `.unref()`：播报不该替进程续命。
 *
 * 只读，不落库、不进任何会话历史：工人下一棒 `resume` 时不能看到自己的播报。
 */
function startProgressReport(
  deps: { runtime: AgentRuntimePort },
  input: WorkerRoundInput,
): (() => void) | undefined {
  const report = input.progressReport
  if (report === undefined || report.everyMs <= 0) return undefined
  const sessionKey = workerSessionKey(input.projectId, input.taskId)
  const timer = setInterval(() => {
    const snapshot = deps.runtime.progress(sessionKey)
    if (snapshot === undefined) return
    // 播报是旁路：任何失败（含 fake 实现直接抛）都不能冒成 unhandledRejection
    void report.notify
      .sendProgress({
        projectId: input.projectId,
        taskId: input.taskId,
        text: renderProgressNote({
          ...snapshot,
          ...(report.reasoningChars === undefined
            ? {}
            : { reasoningChars: report.reasoningChars }),
        }),
      })
      .catch(() => undefined)
  }, report.everyMs)
  timer.unref?.()
  return () => clearInterval(timer)
}

/**
 * 拍本棒工作区快照。
 *
 * 缺 `git`（离线单测 / 精简入口）或快照失败都返回 `undefined`，**绝不阻断开工**：
 * 快照只是中止时的回退保障，拿不到就退化成「本轮没有文件回退能力」。
 */
async function captureRoundSnapshot(
  deps: { git?: GitPort },
  input: WorkerRoundInput,
): Promise<WorktreeSnapshot | undefined> {
  if (deps.git === undefined || !input.worktreePath) return undefined
  try {
    return await deps.git.snapshotWorktree(input.projectId, input.taskId)
  } catch (error) {
    console.warn(
      `[snapshot] 本棒快照失败 task=${input.taskId}: ${error instanceof Error ? error.message : String(error)}`,
    )
    return undefined
  }
}

/**
 * 本棒增量改动：当前工作区相对**开工快照树**的 diff。
 *
 * 播报卡「本轮修改」只显示这一棒动过的文件；编排中间文件
 * （`gates.json` / `status.json` 等）每棒都被改写，不算改动，先滤掉。
 * 拿不到就返回 `undefined`，由渲染层退回任务累计口径。
 */
async function captureRoundChanges(
  deps: { git?: GitPort },
  input: WorkerRoundInput,
  snapshot: WorktreeSnapshot | undefined,
): Promise<FileChangeStat[] | undefined> {
  if (deps.git === undefined || snapshot === undefined) return undefined
  try {
    const stats = await deps.git.diffSinceSnapshot(
      input.projectId,
      input.taskId,
      snapshot.treeOid,
    )
    return stats.filter((file) => !isOrchestrationFile(file.path))
  } catch (error) {
    console.warn(
      `[snapshot] 本棒改动统计失败 task=${input.taskId}: ${error instanceof Error ? error.message : String(error)}`,
    )
    return undefined
  }
}

/** 工人的一棒：拼包 → 拍工作区快照 → 跑 → 落 `raw_turns` */
export async function runWorkerRound(
  deps: {
    runtime: AgentRuntimePort
    transcript: TranscriptPort
    /** 本棒工作区快照（`/stop` / `/force-settle` 的文件回退）；未接入时降级为不回退文件 */
    git?: GitPort
    /** 工作区指纹来源（判断「工作区有没有推进」）；未接入时退回文本判据 */
    listChangedFiles?: (worktreePath: string) => Promise<string[]>
  },
  input: WorkerRoundInput,
): Promise<WorkerRoundResult> {
  // 本棒开始前的文件快照：`/stop`、`/force-settle` 靠它确定地回退文件，
  // 不再依赖 harness 自己的文件还原（Copilot 的 trackFileChanges、ZCode 的 checkpoint）。
  // 快照失败不拦开工：退化成「本轮没有文件回退能力」，由回退方如实提示。
  const snapshot = await captureRoundSnapshot(deps, input)
  const prompt = buildHandoffPrompt({
    action: 'user',
    toAgent: input.toAgent,
    charterText: input.charterText,
    memoryText: input.memoryText,
    expectedOutput: input.expectedOutput,
    userMessage: input.userMessage,
    ...(input.roleBlock ? { roleBlock: input.roleBlock } : {}),
  })

  // 续跑事件先收集，等 `runWorker` 返回拿到 sessionId 后再落流水（顺序不变）
  const nudgeEvents: WorkerNudgeEvent[] = []

  const watchdog = {
    maxElapsedMs: input.watchdog?.maxElapsedMs ?? WORKER_WATCHDOG_MAX_ELAPSED_MS,
    maxToolCalls: input.watchdog?.maxToolCalls ?? WORKER_WATCHDOG_MAX_TOOL_CALLS,
    maxIdenticalToolCalls:
      input.watchdog?.maxIdenticalToolCalls ?? WORKER_WATCHDOG_MAX_IDENTICAL_TOOL_CALLS,
  }
  const nudgeLimit = Math.max(0, input.nudgeLimit ?? WORKER_NUDGE_LIMIT)

  const notify = input.progressReport?.notify
  const useThinkingStream = Boolean(notify?.supportsThinkingStream?.())
  // 编排层先开的「已收到」占位卡：本棒接管它，计时接着走，秒数不倒退
  const heldElapsedMs = useThinkingStream
    ? notify?.thinkingHoldElapsedMs?.(input.projectId, input.taskId)
    : undefined
  const thinkingStream = useThinkingStream
    ? createThinkingStreamController({
        agent: input.toAgent,
        ...(heldElapsedMs === undefined ? {} : { elapsedMs: heldElapsedMs }),
        open: () =>
          notify!.openThinkingStream({
            projectId: input.projectId,
            taskId: input.taskId,
            agent: input.toAgent,
          }),
      })
    : undefined

  // 通信层支持流式卡片时直接走流式思考卡；不支持时回退旧的定时进度文本播报
  const stopProgressReport = thinkingStream ? undefined : startProgressReport(deps, input)
  const listChangedFiles = deps.listChangedFiles
  let workerFailed = false
  let result: Awaited<ReturnType<typeof runWorker>>
  try {
    result = await runWorker(deps.runtime, {
      projectId: input.projectId,
      taskId: input.taskId,
      prompt,
      ...(input.tools ? { tools: input.tools } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.restate ? { restate: true } : {}),
      ...(thinkingStream ? { onActivity: (event) => thinkingStream.onActivity(event) } : {}),
      watchdog,
      nudgeLimit,
      ...(listChangedFiles
        ? {
            probeWorkspace: async () =>
              (await listChangedFiles(input.worktreePath)).slice().sort().join('\n'),
          }
        : {}),
      onNudge: (event) => {
        nudgeEvents.push(event)
        // 续跑必须让用户看见「是接着干，不是从零重来」——否则只能看到耗时反复归零，
        // 误以为系统在无限重试。与进度播报同一条旁路（失败吞掉、不 @、不落库）。
        if (notify === undefined) return
        void notify
          .sendProgress({
            projectId: input.projectId,
            taskId: input.taskId,
            text: [
              `⏱ 第 ${event.attempt}/${nudgeLimit} 次自动续跑：${describeWatchdog(event.reason, watchdog)}` +
                `（已跑 ${formatElapsed(event.elapsedMs)}，工具 ${event.toolCalls} 次）`,
              '已中止这一轮并向**同一会话**发「继续」：已完成的改动全部保留，不是从零重试。',
            ].join('\n'),
          })
          .catch(() => undefined)
      },
    })
  } catch (error) {
    workerFailed = true
    throw error
  } finally {
    stopProgressReport?.()
    if (thinkingStream) {
      await thinkingStream.finish({ failed: workerFailed })
    }
  }

  // §9.2：自动续跑不发卡片，但必须在流水里留痕（`action = '自动续跑'`）。
  // 用 `PASS` 作为 verdict —— 续跑不是判决，只是「本轮没有结论」，靠 `action` 区分。
  for (const event of nudgeEvents) {
    deps.transcript.appendHandoff(input.projectId, input.taskId, {
      sessionId: result.sessionId,
      fromAgent: input.toAgent,
      toAgent: input.toAgent,
      verdict: 'PASS',
      action: '自动续跑',
      reason: `第 ${event.attempt}/${nudgeLimit} 次：${describeWatchdog(
        event.reason,
        watchdog,
      )}，已中止并向同一会话发「继续」`,
      sourceTurnSeq: null,
    })
  }

  const record = deps.transcript.appendTurn(input.projectId, input.taskId, {
    sessionId: result.sessionId,
    speakerRole: 'worker',
    workerName: input.toAgent,
    content: result.text,
  })

  // 本棒起点落库：`/stop` 用 `turn_seq` 重算同一个键取回事件 id 做 rewind。
  // engine 不伪造 id —— 拿不到 `entryEventId` 就不登记（§4.1 允许降级提示）。
  if (result.entryEventId !== undefined) {
    deps.transcript.recordEffect(input.projectId, input.taskId, {
      effectKey: computeEffectKey({
        projectId: input.projectId,
        taskId: input.taskId,
        step: 'rewind-point',
        sourceId: String(record.turnSeq),
        ordinal: 0,
      }),
      kind: 'rewind-point',
      payload: {
        eventId: result.entryEventId,
        sessionId: result.sessionId,
        sessionKey: `worker:${input.projectId}/${input.taskId}`,
        turnSeq: record.turnSeq,
      },
    })
  }

  // 快照 ID 同样按 `turn_seq` 记账（审计可查）；真正的回退读取走 git 侧落盘记录，
  // 因为在飞轮次没有 `turn_seq`，那时只能按「最近一次快照」取。
  if (snapshot !== undefined) {
    deps.transcript.recordEffect(input.projectId, input.taskId, {
      effectKey: computeEffectKey({
        projectId: input.projectId,
        taskId: input.taskId,
        step: 'snapshot',
        sourceId: String(record.turnSeq),
        ordinal: 0,
      }),
      kind: 'snapshot',
      payload: {
        commitOid: snapshot.commitOid,
        treeOid: snapshot.treeOid,
        baseOid: snapshot.baseOid,
        untracked: [...snapshot.untracked],
        takenAt: snapshot.takenAt,
        turnSeq: record.turnSeq,
      },
    })
  }

  // 本棒增量改动：播报卡「本轮修改」的数据源。放在轮次结束后算，
  // 因为要等工人真正改完文件；基准是**开工前**拍的那份快照。
  const roundChanges = await captureRoundChanges(deps, input, snapshot)

  return {
    text: result.text,
    sessionId: result.sessionId,
    ...(result.entryEventId ? { entryEventId: result.entryEventId } : {}),
    turnSeq: record.turnSeq,
    createdAt: record.createdAt,
    nudgeCount: result.nudgeCount,
    stalled: result.stalled,
    ...(result.workspaceChanged === undefined
      ? {}
      : { workspaceChanged: result.workspaceChanged }),
    ...(roundChanges === undefined ? {} : { roundChanges }),
    ...(result.contextUsage === undefined ? {} : { contextUsage: result.contextUsage }),
  }
}

export interface AuditRoundInput {
  projectId: string
  taskId: string
  /** 门禁命令的 cwd（工人 worktree） */
  worktreePath: string
  /** 本棒输入类型：工人产出 / 用户回话 */
  action: 'worker' | 'user' | 'reject'
  /**
   * planner 审计模式：常规审工人产出 / 审复述短轮。
   *
   * 缺省 `audit_worker`；复述轮传 `audit_restate`，`instruction` 与 `callPlanner` 同步。
   */
  mode?: 'audit_worker' | 'audit_restate'
  /** 本任务已用掉的复述轮次数（熔断判定用） */
  restateRound?: number
  fromAgent?: string
  /** 被审的角色（`fromAgent` 没有时为当前角色） */
  toAgent: string
  workerOutput?: string
  userMessage?: string
  /**
   * 兼容字段（仅测试/旧调用方用）。
   *
   * **不再用于播报去重**：去重键必须来自 `handoff_logs` 自增主键，
   * 否则同一 inbound 内的第 N 棒与下一条消息的第 N 棒会算成同一个键、
   * 第二条播报被静默吞掉（2026-11-30 实测）。
   */
  handoffSeq?: number
  roleBlock?: string
  tools?: readonly string[]
  timeoutMs?: number
  /** 播报详细度：`compact` 只发工人行 + 判定词（仍每棒都发） */
  detail?: AnnounceDetail
  /**
   * 转人工（`UNCERTAIN`）时要 `@` 的用户。
   *
   * 提供时把 `@` 合并进交接消息本身，**不再**另发一条「需你确认：…」——
   * 两条内容重复，且用户会被连续 @ 两次。
   */
  askUser?: { userId: string; userName?: string }
  /**
   * 跳过 `planner` 模型的通用降级决策（用于重试仍失败后直接输出工人内容并转人工）。
   */
  fallbackDecision?: TaskDecision
  /**
   * 本次审计开始前 `planner` 会话的最后一个回退点。
   *
   * 解析失败后要把出错那轮从会话里摘掉再重试，靠它与「本轮是否落下新回退点」比对 ——
   * 相同说明本轮没落点，此时一步都不退（否则会退掉本轮的输入）。
   */
  plannerPrevEventId?: string
  /**
   * 本棒增量改动（`runWorkerRound` 的返回值）。
   *
   * 播报卡「本轮修改」用它；缺省（重审旧轮次等场景）退回门禁统计的任务累计口径。
   */
  roundChanges?: readonly FileChangeStat[]
  /** 本棒结束时的上下文占用（执行端上报；缺省不显示） */
  contextUsage?: ContextUsage
}

/** `planner` 经剥离、单次 API 修复与重试后仍失败时的通用降级决策（人工介入）。 */
export function fallbackUncertainDecision(reason?: string): TaskDecision {
  const detail = reason?.trim()
  const summary = detail
    ? `审计输出格式反复异常，已跳过审计直接展示工人产出并转人工确认（${detail.slice(0, 32)}）`
    : '审计输出格式反复异常，已跳过审计直接展示工人产出并转人工确认'
  return {
    verdict: 'UNCERTAIN',
    action: '人工介入',
    to_agent: null,
    cited_fact_ids: [],
    reason: [...summary].slice(0, 80).join(''),
  }
}

/**
 * 解析失败重跑时追加的纠正指令：把「只出 JSON、别出任何工具调用标记」再说死一次。
 *
 * 不带它，重跑只是把同样的 prompt 再念一遍，模型很可能再犯同样的错。
 */
const FORMAT_RETRY_NOTE = [
  '【格式纠正】我上一条回复没有被代码接受（可能是 JSON 不合法、混入了工具调用标记，也可能是某个字段不合规）。',
  '我没有任何工具可用，不要尝试调用工具，也不要输出任何工具调用标记、代码围栏或解释文字。',
  '请只输出一个合法的 JSON 对象。',
].join('\n')

/**
 * 把 `planner` 会话里出错的那一轮摘出去（不换会话 id）。
 *
 * 为什么必须：解析失败后如果在同一会话里原样重发，上一轮泄漏的标记（如 DSML 工具调用）
 * 仍留在上下文里，模型会对着自己的错误继续说，判出来的东西更脏。`abort` 只停本轮、
 * 不清历史，所以要配合 `rewind`；`keepEventId` 是本轮开始前记录的最后一个回退点，
 * 与它相同说明本轮没落下新回退点，此时**一步都不退**（否则会退掉本轮的输入）。
 *
 * 返回是否真的回退了 —— 调用方据此决定重试该补整包还是只补一句纠正。
 */
export async function discardPlannerRound(
  runtime: AgentRuntimePort,
  projectId: string,
  taskId: string,
  keepEventId?: string,
): Promise<boolean> {
  const sessionKey = plannerSessionKey(projectId, taskId)
  try {
    await runtime.abort(sessionKey)
  } catch {
    // abort 失败不阻塞回退
  }
  try {
    const points = await runtime.listRewindPoints(projectId, sessionKey)
    const last = points.points.at(-1)
    if (!last || last.eventId === keepEventId) return false
    await runtime.rewind(projectId, sessionKey, last.eventId, 'conversation')
    return true
  } catch {
    // 拿不到回退点也照常重试，只是没把历史摘干净
    return false
  }
}

export interface AuditRoundDeps {
  runtime: AgentRuntimePort
  transcript: TranscriptPort
  notify: Notifier
  loadSnapshot: (projectId: string, taskId: string) => Promise<TaskSnapshot>
  /** 提供则跑门禁；否则按「无门禁」处理 */
  runGate?: (input: GateRunInput) => Promise<GateResultSummary>
  /** 任务级进度存取（`progress.json`）；不提供则不累积，卡片只显本轮待办 */
  progress?: ProgressStore
  /** 裸 HTTP 补全（合并已完成条目用）；不提供则超限时直接截断 */
  chatCompletion?: ChatCompletion
  circuit: (projectId: string, taskId: string) => CircuitState
}

export interface AuditRoundResult {
  decision: TaskDecision
  summary: GateResultSummary
  halted: boolean
  /** 落库用的流水条目 */
  handoffSeq: number
  counters: CircuitState['counters']
}

/** 章程 → 注入文本（`planner` / `worker` 共用同一渲染，避免两套口径） */
export function renderCharterText(snapshot: TaskSnapshot): string {
  const c = snapshot.charter
  const facts = c.confirmed_facts
    .filter((fact) => fact.status === 'active')
    .map((fact) => `${fact.id}: ${fact.text}（来源 #t${fact.source_turn}）`)
  const lines = [
    `任务：${snapshot.taskTitle}`,
    `目标：${snapshot.taskBody}`,
    `阶段：${c.phase} · 当前角色：${c.current_agent || '(未定)'}`,
    `已确认事实：${facts.length > 0 ? facts.join('；') : '(无)'}`,
    `非目标：${c.non_goals.length > 0 ? c.non_goals.join('；') : '(无)'}`,
    `下一轮：${c.next_step || '(未定)'}`,
    `偏离模式：${c.deviation_patterns.length > 0 ? c.deviation_patterns.join('；') : '(无)'}`,
  ]
  return lines.join('\n')
}

/** 从渲染给 planner 的记忆文本中提取硬约束/红线的 entryKey（允许 REJECT 在 cited_fact_ids 中引用） */
function extractHardMemoryIds(memoryText: string): string[] {
  const ids: string[] = []
  const re = /^- \[(?:hard|redline)\]\s*\(([^)\s]+)\)/gm
  let match: RegExpExecArray | null
  while ((match = re.exec(memoryText)) !== null) {
    if (match[1]) ids.push(match[1])
  }
  return ids
}

/** 按当前角色、审计模式与 verdict 计算合法的下一棒角色集合 */
function allowedAgentsForVerdict(
  workflow: readonly WorkflowRole[],
  currentRole: string,
  verdict: TaskDecision['verdict'],
  mode: AuditRoundInput['mode'] = 'audit_worker',
): string[] {
  if (verdict === 'RESTART' || mode === 'audit_restate') {
    const entry = entryAgentOf(workflow)
    return entry ? [entry] : handoffTargets(workflow)
  }
  const role = workflow.find((item) => item.role === currentRole)
  if (!role) return handoffTargets(workflow)
  if (verdict === 'REJECT') {
    // 打回修改：允许退回当前角色重做，或退回已定义的上游/交接目标
    return [...new Set([role.role, ...role.handsOffTo, ...workflow.filter((r) => r.handsOffTo.includes(role.role)).map((r) => r.role)])]
  }
  // PASS：只允许按当前角色的 hands_off_to 流转（null 表示结单，由 validateTaskDecision 单独放行）
  return [...role.handsOffTo]
}

/**
 * 附加指令里描述「这是第几种审校」的那句话。
 *
 * 以前这里直接拼 `本轮是每一棒交回来的常规审计`。裸标识符里带着 `worker`，在 planner 眼里
 * 长得就像一个角色名，而它手上的 `to_agent` 正是要填角色名的地方 —— `t-mxhnfnhg-001`
 * 连续 4 棒判 `UNCERTAIN`，`reason` 全在复述「audit_worker 需核对仓库事实」，
 * 把代码的内部标记当成了核实任务。说人话就不再有这个词可抓。
 */
function modeNote(mode: AuditRoundInput['mode']): string {
  return mode === 'audit_restate'
    ? '这一轮是偏离重开后的前置复述审校'
    : '这一轮是工人干完交回来的常规判定'
}

/** 每个 verdict 只对应一个 action；两侧都是模型自己写的，对不上就是它自相矛盾 */
const ALLOWED_ACTIONS: Record<TaskDecision['verdict'], readonly TaskDecision['action'][]> = {
  PASS: ['正常流转', '提议合并', '结单', '复述通过'],
  REJECT: ['打回修改'],
  UNCERTAIN: ['人工介入'],
  RESTART: ['偏离重开'],
}

/** 审计一轮：拼包 → planner → 校验 → 门禁 → 熔断 → 落流水 → 播报 */
export async function auditRound(
  deps: AuditRoundDeps,
  input: AuditRoundInput,
): Promise<AuditRoundResult> {
  const snapshot = await deps.loadSnapshot(input.projectId, input.taskId)
  const charterText = renderCharterText(snapshot)

  // 结构化自述只读不写：提前读到内存，既进审计包，也供后面的播报复用，
  // 避免同一棒读两遍磁盘。
  //
  // `progress.json` 也要读：`status.json` 只是**这一棒的快照**，工人每轮整体重写，
  // 上一轮做完的事下一轮就没了。只拿它拼审计包，planner 看到的永远是「本棒推进了
  // 什么」，看不到「整个任务还剩什么、已经做完多少」，也就没有判据去认「这活到终点
  // 了」—— 它只能凭本棒交待猜，猜不出就倾向再等等，于是明明全做完了也不结单。
  // 这里与后面 `recordProgress` 用同一个 `accumulateProgress` 口径，保证注入的清单
  // 与播报卡、落盘快照一致。
  const changes = await readChangesFile(input.worktreePath)
  const status = await readStatusFile(input.worktreePath)
  // `service.json`：本棒声明的可运行端口服务。只在非复述轮读 / 消费 ——
  // 复述短轮是只读轮，worktree 里的是上一棒残留。
  const modeForService = input.mode ?? 'audit_worker'
  const service =
    modeForService === 'audit_restate'
      ? { present: false, problems: [] as string[] }
      : await readServiceFile(input.worktreePath)

  let gate: GateResultSummary = { status: 'none', passedKinds: [] }
  // 门禁直接读 worktree 的 `gates.json`（代码已机械校验），不再有 checklist.md
  // 与哈希锁定：工人改 gates.json 本来就是设计内的合法行为，每棒都会重新读取执行。
  const gates = deps.runGate ? (await readGatesFile(input.worktreePath)).gates : []
  if (deps.runGate && gates.length > 0) {
    gate = await deps.runGate({
      gates,
      worktreePath: input.worktreePath,
      ...(snapshot.charter.web_port !== undefined ? { port: snapshot.charter.web_port } : {}),
    })
  }

  const mode = input.mode ?? 'audit_worker'

  // 复述短轮是只读轮：工人不写文件，worktree 里的 changes/status 是上一棒残留，
  // 注进去只会误导。常规审计才把结构化自述当参考。
  const workerClaims =
    mode === 'audit_restate'
      ? undefined
      : {
          changes: [...changes.summaries].map(([path, summary]) => ({ path, summary })),
          done: status.done,
          risks: status.risks,
        }

  // 与 `recordProgress` 同口径：把本棒的 `status.json` 叠到任务级累积上，
  // 于是注入给 planner 的是**这个任务的完整清单**，不是本棒的局部快照。
  // 读盘 / 累积都可能失败（文件被手改坏），失败时按「没有清单」处理，不阻塞审计。
  let checklistText: string | undefined
  if (deps.progress) {
    const base = await deps.progress
      .read(input.projectId, input.taskId)
      .catch(() => emptyProgress())
    checklistText = renderTaskChecklist(accumulateProgress(base, status.done, status.todos))
  }

  const prompt = buildHandoffPrompt({
    action: input.action === 'worker' ? 'normal' : 'user',
    audience: 'audit',
    fromAgent: input.fromAgent ?? null,
    toAgent: input.toAgent,
    charterText,
    memoryText: snapshot.memoryText,
    expectedOutput: snapshot.workflow.find((role) => role.role === input.toAgent)?.expectedOutput ?? '',
    // 两段**都**传（可并存）：审计必须同时看到用户原话与工人产出。
    // 只传工人产出时，用户说「这就算完成了」planner 看不见，只能判「空转 → UNCERTAIN」。
    ...(input.userMessage !== undefined ? { userMessage: input.userMessage } : {}),
    ...(input.workerOutput !== undefined ? { workerOutput: input.workerOutput } : {}),
    ...(workerClaims ? { workerClaims } : {}),
    ...(checklistText ? { progressText: checklistText } : {}),
    instruction: `${modeNote(mode)}${gate.status === 'none' ? '' : `；gate_result=${gate.status}`}`,
    // 模型没有时钟：不给它真实时刻，它会把材料里近期的日期判成「尚未发生的虚构内容」。
    currentTime: localTimeText(),
    ...(input.roleBlock ? { roleBlock: input.roleBlock } : {}),
  })

  let decision: TaskDecision
  if (input.fallbackDecision) {
    decision = input.fallbackDecision
  } else {
    const call = async (text: string): Promise<TaskDecision> => {
      const result = await callPlanner(deps.runtime, {
        mode,
        prompt: text,
        projectId: input.projectId,
        taskId: input.taskId,
        ...(input.tools ? { tools: input.tools } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      })
      return result.decision
    }

    const currentRole = input.fromAgent ?? input.toAgent
    const allowedFactIds = [
      ...snapshot.charter.confirmed_facts
        .filter((fact) => fact.status === 'active')
        .map((fact) => fact.id),
      ...snapshot.charter.non_goals.map((_, index) => `NG${index + 1}`),
      // 门禁失败时没有 C* 清单条目可引；给一个代码内置的伪条款，
      // 否则「REJECT 必须至少引一条真实条款」会让门禁失败无法打回。
      ...(gate.status === 'fail' ? ['GATE'] : []),
      ...extractHardMemoryIds(snapshot.memoryText),
    ]

    /**
     * 一次尝试 = 调 planner + 校验。
     *
     * 解析失败与校验拒收都是**模型这一轮的输出问题**，都该重试；直接上抛的话，
     * 用户看到的是一张「系统故障」卡片，而模型只是把 `to_agent` 写成了 `user` 这种
     * 不在 `hands_off_to` 里的名字（`t-xxx` 实战：判断全对，白丢一轮）。
     */
    const attempt = async (text: string): Promise<TaskDecision> => {
      const candidate = await call(text)
      const validated = validateTaskDecision({
        decision: candidate,
        allowedAgents: allowedAgentsForVerdict(snapshot.workflow, currentRole, candidate.verdict, mode),
        allowedFactIds,
      })
      if (!validated.ok) {
        throw new HarnessError('invalid-options', `decision rejected: ${validated.reason}`)
      }
      return validated.decision
    }

    try {
      decision = await attempt(prompt)
    } catch (error) {
      if (!(error instanceof HarnessError)) throw error
      // `/stop` / `/undo` 主动中止不是格式问题：直接上抛交给编排层收尾，
      // 绝不能重试（重试会让用户以为 `/stop` 没生效，还会多跑一轮审计）。
      if (error.code === 'aborted') throw error
      // 先把出错那轮从 planner 会话里摘干净（不然泄漏的标记会污染重试），
      // 再带被拒原因重试 1 次；仍失败由调用方转 R2。摘干净了就只补一句纠正，否则补整包。
      const cleaned = await discardPlannerRound(
        deps.runtime,
        input.projectId,
        input.taskId,
        input.plannerPrevEventId,
      )
      const note = `${FORMAT_RETRY_NOTE}\n【上一次被拒原因】${error.message}`
      decision = await attempt(cleaned ? note : `${prompt}\n\n${note}`)
    }
  }

  /*
   * `verdict` 是「该不该往下走」，`action` 是「怎么走」，两侧都由模型自己写。
   * 选路只认 `verdict`（见 inbound 的 switch），所以对不上的组合以前被**静默**按
   * verdict 执行：`t-mxhnfnhg-001` 连判 4 棒 `UNCERTAIN` + `正常流转`，任务停死、
   * 日志里却看不出任何异常，用户只感到「发了指令毫无反应」。
   * 这里不改判定（对错该由 planner 自己负），只让它出丑时留下痕迹。
   */
  const legalActions = ALLOWED_ACTIONS[decision.verdict]
  if (!legalActions.includes(decision.action)) {
    console.warn(
      `[decision-mismatch] verdict=${decision.verdict} 却写了 action=${decision.action}（该去向只认 ${legalActions.join('/')}）` +
        ` task=${input.taskId} to_agent=${decision.to_agent ?? 'null'} —— 本次按 verdict 执行`,
    )
  }

  // 熔断：先推进计数器，再判定是否触顶
  const event =
    decision.verdict === 'RESTART'
      ? 'restart'
      : decision.verdict === 'REJECT'
        ? 'reject'
        : gate.status === 'fail'
          ? 'gate-fail'
          : 'pass'
  const counters = nextCounters(snapshot.charter.counters, event)
  const circuit = evaluateCircuit({
    counters,
    nudgeCount: 0,
    restateRound: input.restateRound ?? 0,
  })

  // 播报去重键**必须**用落库返回的自增序号：用 inbound 内的循环计数会让
  // 「上一条消息的第 1 棒」与「这一条消息的第 1 棒」算成同一个 key，第二条被吞。
  const handoff = await deps.transcript.appendHandoff(input.projectId, input.taskId, {
    sessionId: snapshot.charter.worker_session_id,
    fromAgent: input.fromAgent ?? null,
    toAgent: decision.to_agent,
    verdict: decision.verdict,
    action: decision.action,
    reason: decision.reason,
    deviationPattern: decision.deviation_pattern ?? null,
    gateResult: gate as unknown as Record<string, unknown>,
    sourceTurnSeq: null,
  })

  const workerLine = formatWorkerLine({
    agent: input.fromAgent ?? input.toAgent,
    nextAgent: decision.to_agent ?? '用户',
    summary: input.workerOutput ? clipSummary(input.workerOutput) : '已处理你的回复',
  })

  // `full` 档必须发工人原文：用户要靠它判断审计判得对不对，一句 60 字摘要做不到；
  // `compact` 档才退回一行摘要。转人工（`UNCERTAIN`）时 `@` 也合进这一条，不另发。
  const workerBlock =
    input.workerOutput
      ? formatWorkerBlock({
          agent: input.fromAgent ?? input.toAgent,
          text: input.workerOutput,
          ...(input.detail === 'compact' ? { max: WORKER_SUMMARY_MAX } : {}),
        })
      : undefined

  // `changes.json` / `status.json` 已在函数开头读过（供审计包），这里直接复用：
  // 同一份数据进「审计包」与「播报卡」，不会出现两边口径不一致。
  // 文件不存在或格式坏掉时读取函数不抛，最差是卡片退回裸文件名 / 空清单。

  // 已完成的条目由代码跨轮累积到任务级 `progress.json`（worktree 外）：
  // 工人每轮只报「这一棒做完了什么」，累积起来用户才看得到任务的全貌。
  // 累积失败/超限合并失败都不阻塞播报 —— 最差是历史少几条。
  let done: readonly string[] = []
  if (deps.progress) {
    const recorded = await recordProgress({
      store: deps.progress,
      projectId: input.projectId,
      taskId: input.taskId,
      roundDone: status.done,
      roundTodos: status.todos,
      ...(deps.chatCompletion === undefined ? {} : { chat: deps.chatCompletion }),
    })
    done = recorded.snapshot.done
  }

  /*
   * 「启动服务」区：直接合并进播报卡末尾（不再另发第二张卡）。只有本棒真的声明了
   * 可运行的端口服务（且任务有分配端口）才附带；发完立刻清空 `service.json`。
   */
  let embeddedService:
    | {
        label: string
        command: string
        args: readonly string[]
        port: number
        url?: string
      }
    | undefined
  if (modeForService !== 'audit_restate' && service.present) {
    const spec = service.service
    const port = snapshot.charter.web_port
    if (service.problems.length > 0) {
      console.warn(
        `[service] service.json 声明无效，跳过启动按钮 task=${input.taskId}: ${service.problems.join('；')}`,
      )
    }
    if (spec && port !== undefined) {
      embeddedService = {
        label: spec.label,
        command: spec.command,
        args: spec.args,
        port,
        ...(spec.url === undefined ? {} : { url: spec.url }),
      }
    } else if (spec) {
      console.warn(`[service] 工人声明了服务但没有分配端口，跳过启动按钮 task=${input.taskId}`)
    }
  }

  const speaker = input.fromAgent ?? input.toAgent
  await deps.notify.sendHandoff({
    projectId: input.projectId,
    taskId: input.taskId,
    handoffSeq: handoff.handoffSeq,
    title: `[${speaker}]`,
    text: formatHandoffMessage({
      workerLine,
      decision,
      entryAgent: entryAgentOf(snapshot.workflow),
      gate,
      ...(input.detail === undefined ? {} : { detail: input.detail }),
      ...(workerBlock === undefined ? {} : { workerBlock }),
      ...(changes.summaries.size > 0 ? { fileSummaries: changes.summaries } : {}),
      ...(done.length > 0 ? { done } : {}),
      ...(input.roundChanges === undefined ? {} : { roundChanges: input.roundChanges }),
      ...(input.contextUsage === undefined ? {} : { contextUsage: input.contextUsage }),
      todos: status.todos,
      risks: status.risks,
    }),
    ...(decision.verdict === 'UNCERTAIN' && input.askUser ? { mention: input.askUser } : {}),
    ...(embeddedService ? { service: embeddedService } : {}),
  })

  if (modeForService !== 'audit_restate' && service.present) {
    await writeEmptyServiceFile(input.worktreePath).catch(() => undefined)
  }

  return { decision, summary: gate, halted: circuit.halt, handoffSeq: handoff.handoffSeq, counters }
}

function clipSummary(text: string): string {
  const firstLine = text.split('\n').find((line) => line.trim()) ?? text
  return firstLine.trim()
}
