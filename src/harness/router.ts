/**
 * 角色 → 运行时实例的路由（docs/framework.md §4.5、docs/orchestration.md §2.3 / §3.4 / §6.2）。
 *
 * 职责只有三件：
 * 1. `sessionKey → sessionId` 查表与建档（先落盘再发 prompt）；
 * 2. 按角色选 client —— 包工头/记忆走 `empty`，工人走 `coding-agent`
 *    （`HarnessClientOptions.mode` 是客户端级，同一 client 内全部会话共用，故必须两组）；
 * 3. 把编译好的 `SessionSpec` 交给 client，并透传 abort / rewind / restart。
 *
 * 不做业务判断：不拼 prompt、不选工具面、不判断该不该回退。
 *
 * 分层：本文件只依赖 `harness/types.ts`，不 import `flows/` 与 `session/`
 * （端口用结构化最小接口声明，`ProjectSessionRegistry` 与之结构兼容）。
 */

import { randomUUID } from 'node:crypto'

import { HarnessError } from '../domain/errors.js'
import { isReasoningContentError, isTransientRetryableError } from './copilot/errors.js'
import {
  readRawStructuredText,
  recoverStructuredWithApi,
  type StructuredCompletion,
} from './json-repair.js'
import type {
  ActivityEvent,
  ContextUsage,
  HarnessClient,
  HarnessKind,
  InferenceSpec,
  RewindMode,
  RewindPoints,
  RewindResult,
  SessionHandle,
  SessionSpec,
  StructuredOutputSchema,
  TurnWatchdog,
  WatchdogReason,
} from './types.js'

/** 四个角色（与 `flows/ports.ts` 的 `Role` 结构一致；此处不 import flows） */
export type RuntimeRole = 'router' | 'planner' | 'worker' | 'memory'

/** 会话 id 登记的**最小**接口；`ProjectSessionRegistry` 结构兼容 */
export interface SessionIdRegistry {
  find(projectId: string, sessionKey: string): string | undefined
  save(projectId: string, sessionKey: string, sessionId: string): unknown
}

export interface RuntimeRunRequest {
  role: RuntimeRole
  projectId: string
  /** 逻辑键：`project:<pid>` / `review:<pid>/<tid>` / `worker:<pid>/<tid>` / `memory:<pid>` */
  sessionKey: string
  prompt: string
  /** `project.json models.<role>.tools` 原样 */
  tools?: readonly string[]
  /** 复述短轮：由规格编译器把工具面收窄为只读 */
  restate?: boolean
  /**
   * 一次性会话：每轮新建、不缓存、不写注册表，轮次结束即断开。
   *
   * 供无状态判决（`memory`）使用。否则同名 `sessionKey` 会不停累积历史，
   * 而 Copilot 每轮全量重发历史，成本随调用次数二次方增长。
   */
  ephemeral?: boolean
  /** 结构化输出 schema（planner / memory / router 必带） */
  responseSchema?: StructuredOutputSchema
  timeoutMs?: number
  /** 慢轮看门狗（§9.2）；不传则不中止 */
  watchdog?: TurnWatchdog
  /**
   * 运行中实时活动回调（思考块 / 工具调用 / 终端输出）；旁路能力。
   *
   * 工具事件额外带上 `toolName` 与行范围，终端结果带上输出与退出码，
   * 供思考卡按 `- **工具名** \`目标\`[, lines A to B]` 与终端块排版。
   */
  onActivity?: (event: ActivityEvent) => void
}

export interface RuntimeRunResult {
  text: string
  sessionId: string
  toolCalls: number
  elapsedMs: number
  timedOut: boolean
  /** 本轮被看门狗中止（不是失败，可续跑） */
  nudged?: true
  /** 看门狗触发维度（`nudged = true` 时出现） */
  nudgeReason?: WatchdogReason
  entryEventId?: string
  /** 本轮结束时的上下文占用；上游没上报时缺失（不估算） */
  contextUsage?: ContextUsage
}

export interface RuntimeRouterOptions {
  /** `empty` client：承载 router / planner / memory（单 harness 缺省入口） */
  managers: HarnessClient
  /** `coding-agent` client：承载 worker（单 harness 缺省入口） */
  workers: HarnessClient
  /** 按角色解析当前生效的 harness；缺省一律 `'copilot'` */
  harnessFor?: (role: RuntimeRole) => HarnessKind
  /** 按 `(role, harness)` 选取对应 client；缺省退回 `workers` / `managers` */
  clientFor?: (role: RuntimeRole, harness: HarnessKind) => HarnessClient
  registry: SessionIdRegistry
  inferenceFor: (role: RuntimeRole) => InferenceSpec
  /** 由编排层提供的规格编译器（cwd / 工具面见 §6.2） */
  compileSpec: (req: RuntimeRunRequest, sessionId: string | undefined) => SessionSpec
  /** 会话磁盘数据已不存在、被迫重建时的回调（编排层据此写 `handoff_logs`） */
  onSessionLost?: (req: RuntimeRunRequest, previousSessionId: string) => void
  /**
   * 结构化恢复口（方案 3）：**按角色**取，`undefined` 表示该角色没有可用端点
   * （不降级，直接抛原始解析错误）。
   *
   * 按角色而不是全局：约束应当跑在**这个角色自己的模型**上 —— planner 的审计判定不该
   * 改用 router 的模型重做一遍。实现方可对没有自有端点的角色（如纯软件订阅）回退到 router。
   */
  structuredRecovery?: (role: RuntimeRole) => StructuredCompletion | undefined
  /** 瞬态错误（reasoning_content 400 / 网络抖动 / 5xx）自动重试上限；缺省 2 */
  transientRetryLimit?: number
  /** 瞬态重试基础退避毫秒；缺省 1000（测试可传 0） */
  transientRetryDelayMs?: number
  createSessionId?: (sessionKey: string) => string
  now?: () => number
}

interface SessionSlot {
  sessionId: string
  handle: SessionHandle
  /**
   * 该句柄是否按「复述短轮」的只读工具面建的。
   *
   * 工具面是**会话级**的（`SessionSpec.availableTools`），同一句柄无法中途重新开放。
   * 复述短轮（`restate: true`，只读）与正式执行轮（全开）必须用不同句柄，否则
   * `RESTART` 之后的工人会永久停在只读工具面 —— 看得见文件，改不了也跑不了命令。
   */
  restate: boolean
  /** 该句柄所属的 harness；切换 harness 后必须断开并重建 */
  harness: HarnessKind
}

interface ProgressTracker {
  startedAt: number
  toolCalls: number
  /** 该轮所属项目（面板据此判断「这个项目此刻有没有轮次在跑」） */
  projectId: string
  /** 最近一次工具调用的人读摘要 */
  lastTool?: string
  /** 最近一个推理块末尾 */
  reasoningTail?: string
  /** 最近一条助手消息末尾 */
  textTail?: string
}

/**
 * 运行中尾巴保留长度。
 *
 * 播报只取末尾几百字，这里留 2000 字是给截断/压平留余量；再多只是白占内存。
 */
const PROGRESS_TAIL_MAX = 2_000

function tail(text: string, max: number): string {
  return text.length <= max ? text : text.slice(text.length - max)
}

export class RuntimeRouter {
  private readonly slots = new Map<string, SessionSlot>()
  private readonly routerTails = new Map<string, Promise<void>>()
  private readonly running = new Map<string, ProgressTracker>()
  /** 被主动中止、且尚未开始新一轮的会话（`/stop` 后发消息的检测依据） */
  private readonly stoppedSessions = new Set<string>()
  /** `restart()` 刚写入、但尚无磁盘会话的 id：下次 run 直接建，不走 resume */
  private readonly pendingNewSessions = new Set<string>()
  private readonly now: () => number

  constructor(private readonly options: RuntimeRouterOptions) {
    this.now = options.now ?? Date.now
  }

  /**
   * 跑一轮。
   *
   * 会话档顺序：缓存 → 注册表 `resumeSession` → 新建。
   * `resumeSession` 失败视为「磁盘会话已删」，回调 `onSessionLost` 后重建，不重试原 id。
   */
  async run(req: RuntimeRunRequest): Promise<RuntimeRunResult> {
    if (req.role !== 'router' || req.ephemeral) return this.runRound(req)
    const previous = this.routerTails.get(req.sessionKey)
    let release!: () => void
    const tail = new Promise<void>(resolve => { release = resolve })
    this.routerTails.set(req.sessionKey, tail)
    try {
      if (previous) await previous
      return await this.runRound(req)
    } finally {
      release()
      if (this.routerTails.get(req.sessionKey) === tail) this.routerTails.delete(req.sessionKey)
    }
  }

  private async runRound(req: RuntimeRunRequest): Promise<RuntimeRunResult> {
    const { handle, sessionId } = await this.acquire(req)
    const tracker: ProgressTracker = {
      startedAt: this.now(),
      toolCalls: 0,
      projectId: req.projectId,
    }
    // 一次性会话不参与 `progress()`：同名 key 并发时会把彼此的进度串起来
    if (!req.ephemeral) {
      this.running.set(req.sessionKey, tracker)
      // 新的一轮开始 = 该会话重新进入「思考中」，上一次 stop 的标记到此为止
      this.stoppedSessions.delete(req.sessionKey)
    }
    const off = handle.on((event) => {
      if (event.type === 'tool-call') {
        tracker.toolCalls += 1
        tracker.lastTool = event.detail ?? event.name
        try {
          req.onActivity?.({
            kind: 'tool',
            text: event.detail ?? event.name,
            toolName: event.name,
            ...(event.lineFrom === undefined ? {} : { lineFrom: event.lineFrom }),
            ...(event.lineTo === undefined ? {} : { lineTo: event.lineTo }),
            ...(event.shell === undefined ? {} : { shell: event.shell }),
          })
        } catch {
          // 旁路回调绝不能影响主流程
        }
      } else if (event.type === 'tool-result') {
        try {
          req.onActivity?.({
            kind: 'tool-result',
            text: event.command ?? event.name,
            toolName: event.name,
            ok: event.ok,
            ...(event.command === undefined ? {} : { command: event.command }),
            ...(event.output === undefined ? {} : { output: event.output }),
          })
        } catch {
          // 旁路回调绝不能影响主流程
        }
      } else if (event.type === 'reasoning') {
        tracker.reasoningTail = tail(event.text, PROGRESS_TAIL_MAX)
        try {
          req.onActivity?.({ kind: 'reasoning', text: event.text })
        } catch {
          // 旁路回调绝不能影响主流程
        }
      } else if (event.type === 'message') {
        tracker.textTail = tail(event.text, PROGRESS_TAIL_MAX)
      }
    })

    const sendOptions =
      req.timeoutMs === undefined &&
      req.responseSchema === undefined &&
      req.watchdog === undefined
        ? undefined
        : {
            ...(req.timeoutMs === undefined ? {} : { timeoutMs: req.timeoutMs }),
            ...(req.responseSchema === undefined
              ? {}
              : { responseSchema: req.responseSchema }),
            ...(req.watchdog === undefined ? {} : { watchdog: req.watchdog }),
          }
    const maxRetries = Math.max(0, this.options.transientRetryLimit ?? 2)
    const baseDelayMs = Math.max(0, this.options.transientRetryDelayMs ?? 1_000)

    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const result = await handle.send(req.prompt, sendOptions)
          return {
            text: result.text ?? '',
            sessionId,
            toolCalls: result.toolCallCount,
            elapsedMs: result.elapsedMs,
            timedOut: result.timedOut,
            ...(result.nudged === true ? { nudged: true as const } : {}),
            ...(result.nudgeReason === undefined ? {} : { nudgeReason: result.nudgeReason }),
            ...(result.contextUsage === undefined ? {} : { contextUsage: result.contextUsage }),
            entryEventId: await this.captureEntryEventId(handle),
          }
        } catch (error) {
          // 1. 结构化输出格式异常：确定性剥离已失败 → 有端点就做一次强制工具调用的结构化重跑
          const rawStructured = readRawStructuredText(error)
          if (req.responseSchema !== undefined && rawStructured !== undefined) {
            const completion = this.options.structuredRecovery?.(req.role)
            if (completion === undefined) {
              // 没有可降级的供应商端点：不尝试恢复，直接抛原始错误（保留真实成因）
              console.warn(
                `[router] 结构化输出格式异常，但没有可用的恢复端点，按原始错误上抛 role=${req.role} key=${req.sessionKey}`,
              )
            } else {
              const errorReason = error instanceof Error ? error.message : String(error)
              console.warn(
                `[router] 结构化输出格式异常，触发强制工具调用的结构化恢复 role=${req.role} key=${req.sessionKey}: ${errorReason}`,
              )
              try {
                const recovered = await recoverStructuredWithApi({
                  projectId: req.projectId,
                  prompt: req.prompt,
                  rawText: rawStructured,
                  errorReason,
                  schema: req.responseSchema,
                  completion,
                })
                return {
                  text: recovered,
                  sessionId,
                  toolCalls: tracker.toolCalls,
                  elapsedMs: this.now() - tracker.startedAt,
                  timedOut: false,
                  entryEventId: await this.captureEntryEventId(handle),
                }
              } catch (recoveryError) {
                const reason =
                  recoveryError instanceof Error ? recoveryError.message : String(recoveryError)
                throw new HarnessError('invalid-options', reason, recoveryError)
              }
            }
          }

          // 2. 瞬态波动 / reasoning_content 400：自动重试最多 2 次，仍失败再抛给上层发卡片
          if (attempt < maxRetries && isTransientRetryableError(error)) {
            const reason = error instanceof Error ? error.message : String(error)
            console.warn(
              `[router] 捕获瞬态报错，自动第 ${attempt + 1}/${maxRetries} 次重试 role=${req.role} key=${req.sessionKey}: ${reason}`,
            )
            if (isReasoningContentError(error)) {
              await handle.abort().catch(() => undefined)
            }
            const delay = baseDelayMs * (attempt + 1)
            if (delay > 0) {
              await new Promise((resolve) => setTimeout(resolve, delay))
            }
            continue
          }

          throw error
        }
      }
    } finally {
      off()
      if (!req.ephemeral) this.running.delete(req.sessionKey)
      if (req.ephemeral) await handle.disconnect().catch(() => undefined)
    }
  }

  /**
   * 本轮起点事件 id。
   *
   * 轮次结束后 `listRewindPoints()` 的**最后一个**点就是本轮的根 user turn。
   * 拿不到（会话忙 / 远端不支持）时返回 `undefined` —— 绝不伪造，`/stop` 会据此降级提示。
   */
  private async captureEntryEventId(handle: SessionHandle): Promise<string | undefined> {
    try {
      const points = await handle.listRewindPoints()
      if (points.unavailableReason) return undefined
      return points.points.at(-1)?.eventId
    } catch {
      return undefined
    }
  }

  private async acquire(req: RuntimeRunRequest): Promise<SessionSlot> {
    const wantRestate = req.restate === true
    const harness: HarnessKind = this.options.harnessFor ? this.options.harnessFor(req.role) : 'copilot'
    const client = this.options.clientFor
      ? this.options.clientFor(req.role, harness)
      : req.role === 'worker'
        ? this.options.workers
        : this.options.managers
    const inference = this.options.inferenceFor(req.role)

    // 一次性会话：不查缓存、不写注册表，每轮一条全新会话（无历史）
    if (req.ephemeral) {
      const createId = this.options.createSessionId ?? (() => `sess_${randomUUID()}`)
      const sessionId = createId(req.sessionKey)
      const handle = await client.createSession(
        this.options.compileSpec(req, sessionId),
        inference,
      )
      return { sessionId: handle.sessionId || sessionId, handle, restate: wantRestate, harness }
    }

    const cached = this.slots.get(req.sessionKey)
    if (cached && cached.restate === wantRestate && cached.harness === harness) return cached
    if (cached) {
      // 工具面或 harness 不匹配：丢掉旧句柄，下一段按新规格 resume 或重建。
      this.slots.delete(req.sessionKey)
      await cached.handle.disconnect().catch(() => undefined)
    }

    const known = this.options.registry.find(req.projectId, req.sessionKey)
    // `restart()` 写入的新 id 还没有磁盘会话：直接建，不拿它去 resume
    const fresh = this.pendingNewSessions.delete(`${req.projectId}::${req.sessionKey}`)

    if (known && !fresh) {
      try {
        const handle = await client.resumeSession(
          known,
          this.options.compileSpec(req, undefined),
          inference,
        )
        const resolvedId = handle.sessionId || known
        const slot: SessionSlot = { sessionId: resolvedId, handle, restate: wantRestate, harness }
        this.slots.set(req.sessionKey, slot)
        return slot
      } catch {
        // 磁盘会话已删 / 无法恢复：重建并记账，不重试同一 id（§3.4 规则 2）
        this.options.onSessionLost?.(req, known)
      }
    }

    const createId = this.options.createSessionId ?? (() => `sess_${randomUUID()}`)
    // `fresh` 时沿用 restart 已写入的新 id，避免又换一个 id、也不再记一条「会话丢失」
    const sessionId = known && fresh ? known : createId(req.sessionKey)
    const handle = await client.createSession(
      this.options.compileSpec(req, sessionId),
      inference,
    )
    const actualSessionId = handle.sessionId || sessionId
    // 先落盘再发 prompt：崩溃后还能找回这条会话
    this.options.registry.save(req.projectId, req.sessionKey, actualSessionId)
    const slot: SessionSlot = { sessionId: actualSessionId, handle, restate: wantRestate, harness }
    this.slots.set(req.sessionKey, slot)
    return slot
  }

  /** 换新 sessionId（`/reset`、情况 2/3 的 RESTART）；旧 id 保留在注册表历史里 */
  async restart(projectId: string, sessionKey: string): Promise<{ sessionId: string }> {
    const createId = this.options.createSessionId ?? (() => `sess_${randomUUID()}`)
    const sessionId = createId(sessionKey)
    this.options.registry.save(projectId, sessionKey, sessionId)
    this.stoppedSessions.delete(sessionKey)
    this.pendingNewSessions.add(`${projectId}::${sessionKey}`)
    const slot = this.slots.get(sessionKey)
    if (slot) {
      this.slots.delete(sessionKey)
      await slot.handle.disconnect()
    }
    return { sessionId }
  }

  /**
   * 只释放句柄：不换 sessionId、不写注册表，下次 `acquire` 会 resume 同一个会话。
   *
   * 结单前腾目录用：工人会话的 MCP 子进程 cwd 就是 worktree，Windows 上不先断开
   * 就删不掉（`disconnect` 会连带终止子进程，见 `tests/live/mcp-release-probe.ts`）。
   */
  async release(sessionKey: string): Promise<void> {
    const slot = this.slots.get(sessionKey)
    if (!slot) return
    this.slots.delete(sessionKey)
    this.stoppedSessions.delete(sessionKey)
    await slot.handle.disconnect().catch(() => undefined)
  }

  async abort(sessionKey: string): Promise<void> {
    const slot = this.slots.get(sessionKey)
    if (!slot) return
    // 只对正在跑的轮次打标记；先标记再发中止请求，abort 往返期间到达的新消息也能看到「已 stop」
    if (this.running.has(sessionKey)) this.stoppedSessions.add(sessionKey)
    await slot.handle.abort()
  }

  /** 该会话是否已被主动中止、且还没开始新一轮（`/stop` 后发消息的状态检测） */
  wasStopped(sessionKey: string): boolean {
    return this.stoppedSessions.has(sessionKey)
  }

  async listRewindPoints(projectId: string, sessionKey: string): Promise<RewindPoints> {
    const slot = this.requireSlot(sessionKey)
    return slot.handle.listRewindPoints()
  }

  async rewind(
    projectId: string,
    sessionKey: string,
    eventId: string,
    mode: RewindMode,
  ): Promise<RewindResult> {
    const slot = this.requireSlot(sessionKey)
    const result = await slot.handle.rewind(eventId, mode)
    if (result.outcome === 'success' && result.newSessionId && result.newSessionId !== slot.sessionId) {
      slot.sessionId = result.newSessionId
      this.options.registry.save(projectId, sessionKey, result.newSessionId)
    }
    return result
  }

  progress(sessionKey: string):
    | { elapsedMs: number; toolCalls: number; lastTool?: string; reasoningTail?: string; textTail?: string }
    | undefined {
    const tracker = this.running.get(sessionKey)
    if (!tracker) return undefined
    return {
      elapsedMs: this.now() - tracker.startedAt,
      toolCalls: tracker.toolCalls,
      ...(tracker.lastTool === undefined ? {} : { lastTool: tracker.lastTool }),
      ...(tracker.reasoningTail === undefined ? {} : { reasoningTail: tracker.reasoningTail }),
      ...(tracker.textTail === undefined ? {} : { textTail: tracker.textTail }),
    }
  }

  /**
   * 该项目此刻有没有轮次在跑（只认 `run()` 期间的登记，`ephemeral` 短轮不计）。
   *
   * 面板用它决定「能不能换供应商/模型」：等用户回话的空闲任务不该拦人；真有轮次
   * 在跑时换配置会释放运行时、把正在跑的那一棒打断，必须拦住。
   */
  hasRunning(projectId: string): boolean {
    for (const tracker of this.running.values()) {
      if (tracker.projectId === projectId) return true
    }
    return false
  }

  /** 当前生效的 sessionId（未建过返回 undefined）；不需要建会话的能力面查询用 */
  currentSessionId(projectId: string, sessionKey: string): string | undefined {
    return this.slots.get(sessionKey)?.sessionId ?? this.options.registry.find(projectId, sessionKey)
  }

  /** 释放全部会话句柄（磁盘状态保留，可 resume） */
  async dispose(): Promise<void> {
    for (const slot of this.slots.values()) {
      await slot.handle.disconnect()
    }
    this.slots.clear()
    this.running.clear()
    this.stoppedSessions.clear()
  }

  private requireSlot(sessionKey: string): SessionSlot {
    const slot = this.slots.get(sessionKey)
    if (!slot) {
      throw new HarnessError('invalid-options', `no active session for "${sessionKey}"`)
    }
    return slot
  }
}
