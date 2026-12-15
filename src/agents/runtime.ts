/**
 * 智能体对执行层的最小依赖（agents 层的输入端口）。
 *
 * 为什么不在 `flows/ports.ts`：依赖方向是 `flows → agents → harness`，
 * agents 不能 import flows。编排端口在 `flows/ports.ts` 里 re-export 本文件。
 *
 * 边界：只写契约，不写实现；`harness/router.ts` 结构上即满足本接口。
 */

import type {
  ActivityEvent,
  ContextUsage,
  HarnessKind,
  RewindMode,
  RewindPoints,
  RewindResult,
  StructuredOutputSchema,
  TurnWatchdog,
  WatchdogReason,
} from '../harness/types.js'

/** 四个角色 */
export type Role = 'router' | 'planner' | 'worker' | 'memory'

/** 角色选型：harness + provider + model（`project.json models.<role>`） */
export interface AgentModelRef {
  harness: HarnessKind
  provider: string
  model: string
  contextLength?: number
  /** 思考强度；`none` = 不思考。见 `config/project.ts` 的 `RoleConfig.reasoning` */
  reasoning?: 'none' | 'minimal' | 'low' | 'medium' | 'high'
}

/** 工人运行中的轻量活动事件（供流式思考过程卡实时消费）；形状与执行层上抛的 `ActivityEvent` 一致 */
export type AgentActivityEvent = ActivityEvent

export interface AgentRunRequest {
  role: Role
  /** 项目级会话也需要它：会话 id 按项目分库存放 */
  projectId: string
  /** 逻辑键：`project:<pid>` / `review:<pid>/<tid>` / `worker:<pid>/<tid>` / `memory:<pid>` */
  sessionKey: string
  /** `project.json models.<role>.tools` 原样；语义见 orchestration.md §2.3 */
  tools?: readonly string[]
  /** 交接包全文，角色块已拼在末尾 */
  prompt: string
  /** 结构化输出 schema（planner / memory / router 必带，§6.1） */
  responseSchema?: StructuredOutputSchema
  timeoutMs?: number
  /** 慢轮看门狗（§9.2）；不传则不中止 */
  watchdog?: TurnWatchdog
  /** 复述短轮：工人工具面收窄为只读 */
  restate?: boolean
  /**
   * 一次性会话：每轮新建、不缓存、不写会话注册表，轮次结束即断开。
   *
   * 用于无状态判决（记忆归纳）：它需要的是「每次调用都只看当次输入」的独立上下文，
   * 累积历史既会把 token 撑成二次方，也会让不同桶的判决互相污染。
   */
  ephemeral?: boolean
  /** 运行中实时活动回调（思考块 / 工具调用）；旁路能力，异常会被忽略 */
  onActivity?: (event: AgentActivityEvent) => void
}

export interface AgentRunResult {
  text: string
  sessionId: string
  toolCalls: number
  elapsedMs: number
  timedOut: boolean
  /** 本轮被看门狗中止（不是失败，可续跑） */
  nudged?: true
  /** 看门狗触发维度（`nudged = true` 时出现） */
  nudgeReason?: WatchdogReason
  /** 本轮起点事件 id；拿不到时 undefined，调用方不得伪造 */
  entryEventId?: string
  /** 本轮结束时的上下文占用；上游没上报时缺失（不估算） */
  contextUsage?: ContextUsage
}

export type { ContextUsage }

/**
 * 运行中快照（`/status` 与长轮进度播报共用）。
 *
 * 三个 `*Tail` 都是可选的：上游不输出推理 / 还没产出消息时就缺失，
 * 渲染方必须能只靠 `elapsedMs + toolCalls` 出一行，不得把它当错误。
 */
export interface AgentProgress {
  elapsedMs: number
  toolCalls: number
  /** 最近一次工具调用的人读摘要（路径 / 命令），可能带入工具名 */
  lastTool?: string
  /** 最近一个推理块末尾（执行层已截到 2000 字内） */
  reasoningTail?: string
  /** 最近一条助手消息末尾（执行层已截到 2000 字内） */
  textTail?: string
}

export interface AgentRuntimePort {
  run(req: AgentRunRequest): Promise<AgentRunResult>
  abort(sessionKey: string): Promise<void>
  /**
   * 释放会话句柄但不换 id（磁盘会话可原样 resume）。结单腾目录用。
   *
   * **不实现不行**：以前它是可选的，编排层 `release?.()` 于是一路静默跳过 ——
   * 工人会话不释放，SDK 拉起的 MCP 子进程继续以 worktree 为 cwd，Windows 上
   * `git worktree remove --force` 必然 Permission denied。
   */
  release(sessionKey: string): Promise<void>
  listRewindPoints(projectId: string, sessionKey: string): Promise<RewindPoints>
  rewind(
    projectId: string,
    sessionKey: string,
    eventId: string,
    mode: RewindMode,
  ): Promise<RewindResult>
  restart(projectId: string, sessionKey: string): Promise<{ sessionId: string }>
  /**
   * 运行中快照（`/status` 与进度播报同源）。未在跑时 `undefined`。
   */
  progress(sessionKey: string): AgentProgress | undefined
  /**
   * 该会话当前这一轮是否已被主动中止（`/stop` / `/undo` / 发送前停止），直到下一轮开始才清除。
   *
   * 给「停止后发消息」做状态检测：已 stop 的会话直接正常发送新消息，不再重复 stop；
   * 只有仍在思考（未 stop）的同一会话才先 stop 再直接发送。缺省视为未停止。
   */
  wasStopped?(sessionKey: string): boolean
}
