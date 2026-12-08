/**
 * 工人在 worktree 里跑一轮（docs/framework.md §4.4）。
 *
 * 边界：只发 prompt 收文本；不落 `raw_turns`（编排层做）、不合并、不改记忆。
 */

import { HarnessError } from '../domain/errors.js'
import { DEFAULT_ORCHESTRATION_CONFIG } from '../config/defaults.js'
import type { WatchdogReason } from '../harness/types.js'
import type { AgentActivityEvent, AgentRunResult, AgentRuntimePort } from './runtime.js'

/**
 * 慢轮看门狗阈值（docs/orchestration.md §9.2）。
 *
 * 触发任一：单轮 `elapsedMs > 60 min`、`toolCalls > 200`，
 * 或**同一工具 + 同一参数连续 ≥ 5 次**（原地打转）。
 * 触发后**中止本轮**并向同一会话发「继续」，不弹卡片（用户看不到思考链，
 * 唯一能给的答案就是「继续」，直接代发等价且能重置模型对齐）。
 */
export const WORKER_WATCHDOG_MAX_ELAPSED_MS =
  DEFAULT_ORCHESTRATION_CONFIG.worker.watchdog.maxElapsedMs
export const WORKER_WATCHDOG_MAX_TOOL_CALLS =
  DEFAULT_ORCHESTRATION_CONFIG.worker.watchdog.maxToolCalls
/** 同工具同参数连续上限：连读/连改不同文件不受影响 */
export const WORKER_WATCHDOG_MAX_IDENTICAL_TOOL_CALLS =
  DEFAULT_ORCHESTRATION_CONFIG.worker.watchdog.maxIdenticalToolCalls

/** 同一棒内自动续跑上限；达上限仍不收敛 → 停止续跑，交上层转 `UNCERTAIN` */
export const WORKER_NUDGE_LIMIT = DEFAULT_ORCHESTRATION_CONFIG.worker.nudgeLimit

/** 看门狗阈值的可注入覆盖（缺省取 `orchestration.json`） */
export interface WorkerWatchdogLimits {
  maxElapsedMs?: number
  maxToolCalls?: number
  maxIdenticalToolCalls?: number
}

/**
 * 续跑用的 user 消息。
 *
 * **不能只写「继续」**：模型在工具调用阶段不发 `assistant.message`，一旦在最后一次
 * 工具调用结束前被掐，整轮产出就是空字符串（`raw_turns.content` 落成 `len=0`），
 * 上游只能判 `stalled` 并把用户叫回来 —— 工作区明明在推进（实测见
 * `docs/orchestration.md` §9.2）。要求「先汇报」能让被掐后的新一轮**开头**就产出一段
 * 文本，`textSegments` 不再为空，审计也有东西可看。
 */
const NUDGE_PROMPT =
  '继续。先用一两句话说明到目前为止已经完成/改动了什么，然后接着做剩下的部分（不要重复已完成的工作）。'

export interface WorkerNudgeEvent {
  /** 第几次续跑（1 起） */
  attempt: number
  /** 被中止那一轮的耗时 */
  elapsedMs: number
  /** 被中止那一轮的工具调用数 */
  toolCalls: number
  /** 看门狗触发维度 */
  reason?: WatchdogReason
  /** 中止前已产出的文本（可能为空） */
  partialText: string
}

export interface WorkerRunInput {
  projectId: string
  taskId: string
  /** 交接包全文（角色块在末尾） */
  prompt: string
  /** `project.json models.worker.tools` 原样 */
  tools?: readonly string[]
  timeoutMs?: number
  /** 复述短轮：工具面收窄为只读 */
  restate?: boolean
  /** 看门狗阈值覆盖（缺省取 `orchestration.json`） */
  watchdog?: WorkerWatchdogLimits
  /** 棒内自动续跑次数上限覆盖（缺省取 `orchestration.json`） */
  nudgeLimit?: number
  /** 每次自动续跑时回调（编排层据此落 `handoff_logs`） */
  onNudge?: (event: WorkerNudgeEvent) => void | Promise<void>
  /** 运行中实时活动回调（思考块 / 工具调用），透传给执行层 */
  onActivity?: (event: AgentActivityEvent) => void
  /**
   * 工作区指纹（本棒开始 / 结束各取一次）。返回串不同 = 这一棒确实推进了。
   *
   * 实测：被掐轮常常**零文本**（模型在工具调用阶段不发 `assistant.message`），
   * 但文件一直在长。只按文本判停滞会把「做完了但没汇报」当成「没进展」，
   * 把用户叫回来重开一棒、nudge 额度白白重置。
   */
  probeWorkspace?: () => Promise<string>
}

export interface WorkerRunResult {
  text: string
  sessionId: string
  toolCalls: number
  /** 最后一轮耗时；发生过续跑时**不含**被中止轮次的耗时，累计值见 `elapsedMsTotal` */
  elapsedMs: number
  /** 本棒内全部轮次耗时之和 */
  elapsedMsTotal: number
  timedOut: boolean
  /** 本棒内已自动续跑次数 */
  nudgeCount: number
  /**
   * 续跑到上限仍未收敛，上层应转 `UNCERTAIN` 并 `@用户`。
   *
   * 判据是「续跑用尽 **且** 整棒零文本 **且** 工作区没有推进」：只要模型汇报过、
   * 或者文件确实变了，就不该把用户叫回来（那会让 nudge 额度白白重置）。
   */
  stalled: boolean
  /** 本棒结束时工作区相对开始时是否变化（未提供 `probeWorkspace` 时为 undefined） */
  workspaceChanged?: boolean
  /** 本棒各轮产出拼接（空文本轮被跳过） */
  textSegments: string[]
  /** 本棒起点事件 id（`/stop` 的 rewind 目标），拿不到时 undefined */
  entryEventId?: string
  /** 本棒最后一轮的上下文占用（执行层上报；没上报时缺失，不估算） */
  contextUsage?: AgentRunResult['contextUsage']
}

/** 探测工作区指纹；失败一律返回 `undefined`（探测不该把这一棒判成失败）。 */
async function probeWorkspaceQuietly(
  probe: (() => Promise<string>) | undefined,
): Promise<string | undefined> {
  if (probe === undefined) return undefined
  try {
    return await probe()
  } catch {
    return undefined
  }
}

export function workerSessionKey(projectId: string, taskId: string): string {
  return `worker:${projectId}/${taskId}`
}

/**
 * 工人的一棒 = 若干轮。
 *
 * 正常情况就是 1 轮。被看门狗中止时向**同一会话**发「继续」再跑，
 * 最多 `WORKER_NUDGE_LIMIT` 次；工作区**不回退**（避免丢已完成的工作），
 * 改错了由后续审计判 `REJECT`。
 */
export async function runWorker(
  runtime: AgentRuntimePort,
  input: WorkerRunInput,
): Promise<WorkerRunResult> {
  const watchdog = {
    maxElapsedMs: input.watchdog?.maxElapsedMs ?? WORKER_WATCHDOG_MAX_ELAPSED_MS,
    maxToolCalls: input.watchdog?.maxToolCalls ?? WORKER_WATCHDOG_MAX_TOOL_CALLS,
    maxIdenticalToolCalls:
      input.watchdog?.maxIdenticalToolCalls ?? WORKER_WATCHDOG_MAX_IDENTICAL_TOOL_CALLS,
  }
  const nudgeLimit = Math.max(0, input.nudgeLimit ?? WORKER_NUDGE_LIMIT)

  const runOnce = (prompt: string) =>
    runtime.run({
      role: 'worker',
      projectId: input.projectId,
      sessionKey: workerSessionKey(input.projectId, input.taskId),
      prompt,
      ...(input.tools ? { tools: input.tools } : {}),
      // 不传 = 不设时限（docs/framework.md §4.4）。真实一轮 68–97s 起步，
      // 任何固定上限都会把正常轮次误判成超时并落一条空产出。
      ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
      ...(input.restate ? { restate: true } : {}),
      ...(input.onActivity ? { onActivity: input.onActivity } : {}),
      watchdog,
    })

  const textSegments: string[] = []
  const beforeWorkspace = await probeWorkspaceQuietly(input.probeWorkspace)
  let result = await runOnce(input.prompt)
  let elapsedMsTotal = result.elapsedMs
  let nudgeCount = 0
  if (result.text.trim() !== '') textSegments.push(result.text)

  while (result.nudged === true && nudgeCount < nudgeLimit) {
    nudgeCount += 1
    await input.onNudge?.({
      attempt: nudgeCount,
      elapsedMs: result.elapsedMs,
      toolCalls: result.toolCalls,
      ...(result.nudgeReason === undefined ? {} : { reason: result.nudgeReason }),
      partialText: result.text,
    })
    result = await runOnce(NUDGE_PROMPT)
    elapsedMsTotal += result.elapsedMs
    if (result.text.trim() !== '') textSegments.push(result.text)
  }

  // 超时且没有任何文本：交给上层判 R1（超时类），不要当成「工人交付了空内容」
  if (result.timedOut && textSegments.length === 0) {
    throw new HarnessError(
      'timeout',
      `worker turn timed out after ${elapsedMsTotal}ms with no output`,
    )
  }

  const afterWorkspace = await probeWorkspaceQuietly(input.probeWorkspace)
  const workspaceChanged =
    beforeWorkspace !== undefined && afterWorkspace !== undefined && beforeWorkspace !== afterWorkspace

  return {
    ...result,
    text: textSegments.join('\n\n'),
    elapsedMsTotal,
    nudgeCount,
    // 有文本 = 模型汇报过；工作区变了 = 确实做了事。两者只要占一条就不算停滞。
    stalled: result.nudged === true && textSegments.length === 0 && !workspaceChanged,
    ...(beforeWorkspace === undefined || afterWorkspace === undefined ? {} : { workspaceChanged }),
    textSegments,
  }
}
