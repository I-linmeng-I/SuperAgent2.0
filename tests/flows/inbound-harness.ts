/**
 * `handleInbound` / `continueTask` 的离线测试脚手架。
 *
 * 只做 fake：runtime（按角色返回预设）、memory（按桶返回预设条目）、transcript、
 * git、notify。不联网、不落盘。
 */

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { vi } from 'vitest'

import type {
  AgentProgress,
  AgentRunRequest,
  AgentRunResult,
  AgentRuntimePort,
  ContextUsage,
} from '../../src/agents/runtime.js'
import type { FileChangeStat } from '../../src/git/index.js'
import type { TaskDecision } from '../../src/agents/decision.js'
import type {
  ActiveTaskExtra,
  MemoryEntry,
  MemoryOp,
  SourceRef,
} from '../../src/memory/index.js'
import { UNIVERSAL_DEFAULT_WORKFLOW } from '../../src/flows/workflow-resolve.js'
import type { InboundDeps } from '../../src/flows/inbound.js'
import type { MergeCardInput } from '../../src/domain/ports.js'
import type { TaskSnapshot } from '../../src/flows/worker-report.js'

export const PROJECT = 'p1'
export const TASK = 't1'

/** 快照 fake：形状与 `git/snapshot.ts` 的 `WorktreeSnapshot` 一致 */
export function fakeSnapshot() {
  return {
    commitOid: 'snap-commit',
    treeOid: 'snap-tree',
    baseOid: 'snap-base',
    untracked: [] as string[],
    takenAt: '2026-01-01T00:00:00.000Z',
  }
}

const REF: SourceRef = {
  kind: 'task_turn',
  project_id: PROJECT,
  task_id: TASK,
  turn_seq: 1,
  ts: '2026-01-01T00:00:00.000Z',
}

/** 最小可用 `MemoryEntry`：只填测试真正读到的字段 */
export function memEntry(
  bucket: MemoryEntry['bucket'],
  entryKey: string,
  extra: Record<string, unknown> = {},
  status: MemoryEntry['status'] = 'active',
): MemoryEntry {
  return {
    id: `mem_${bucket}_${entryKey}`,
    bucket,
    entryKey,
    title: `${bucket}:${entryKey}`,
    body: `${bucket}:${entryKey}`,
    extra,
    status,
    supersededByKey: null,
    invalidatedReason: null,
    proofCount: 1,
    sourceRefs: [REF],
    createdAt: REF.ts,
    updatedAt: REF.ts,
  }
}

export function charterFixture(over: Partial<ActiveTaskExtra> = {}): ActiveTaskExtra {
  return {
    task_id: TASK,
    topic_id: 'omt_1',
    chat_id: 'oc_1',
    root_message_id: 'om_1',
    worker_session_id: 's-worker',
    phase: 'active',
    current_agent: 'worker',
    next_step: '等待审计',
    confirmed_facts: [],
    non_goals: [],
    counters: { auto_restart: 0, reject_streak: 0, gate_fail_streak: 0 },
    deviation_patterns: [],
    ...over,
  }
}

export function decisionFixture(over: Partial<TaskDecision> = {}): TaskDecision {
  return {
    verdict: 'PASS',
    action: '正常流转',
    to_agent: null,
    cited_fact_ids: [],
    reason: '满足要求',
    ...over,
  }
}

export interface HarnessOptions {
  /** planner 依次返回的判决（用完取最后一条） */
  decisions: TaskDecision[]
  /** router 的归属判定（只在该消息走到 router 时使用） */
  routerDecision?: { decision: 'attach' | 'create'; task_id?: string; title?: string }
  /** 快照是否带 workflow 降级原因 */
  fallback?: boolean
  /** 各桶的 active 条目（gate 判初始化读 `calibration`） */
  entries?: Partial<Record<string, MemoryEntry[]>>
  /** 快照里的 workflow（默认通用默认单角色） */
  workflow?: TaskSnapshot['workflow']
  /** 工人依次返回的文本（用完取最后一条）；缺省为「第 N 棒完成」 */
  workerReplies?: string[]
  /**
   * 工人执行结果里的 `sessionId`（缺省 `s-worker`）。
   *
   * ⑩ 回写用例需要它与章程里的 `worker_session_id` 不同。
   */
  workerSessionId?: string
  /** 章程字段覆盖（`readCharter` 与快照同时生效） */
  charter?: Partial<ActiveTaskExtra>
  /** 提供时 `transcript.lastTurn` 返回这条（阶段恢复等用例需要） */
  lastTurn?: {
    turnSeq: number
    createdAt: string
    /** 正文（断言用），缺省空串 */
    content?: string
    /** 角色，缺省 `user` */
    speakerRole?: 'user' | 'worker'
  }
  /** 运行时进度（`runtime.progress`）；缺省一律「空闲」 */
  runtimeProgress?: (sessionKey: string) => AgentProgress | undefined
  /**
   * 工人会话侧的回退点（`runtime.listRewindPoints` 返回它们的新→旧列表）。
   *
   * `/undo` 等回退用例用；缺省 = 没有可回退的轮次。
   */
  rewindPoints?: string[]
  /**
   * 提供时 `transcript.lastWorkerTurn` 返回这条。
   *
   * `/undo` 用**工人**轮次定位回退点，缺省返回
   * `undefined` 时 `handleCommand` 在写回阶段前就 `return` 了，看不到任何 `commitOps`。
   */
  lastWorkerTurn?: { turnSeq: number; createdAt: string }
  /** 章程提炼入口（`本轮只提炼章程`）；缺省不提炼 */
  extractCharter?: InboundDeps['extractCharter']
  allocatePort?: (taken: readonly number[]) => Promise<number | undefined>
  /** 产物回传入口；缺省不回传 */
  deliverArtifacts?: InboundDeps['deliverArtifacts']
  /** router 判定的角色块（`router.md` 产物）；缺省不注入，用来验证「注入 vs 不注入」 */
  routerRoleBlock?: InboundDeps['routerRoleBlock']
  /** 任务进度存储；缺省 = 未接入，router 判定里不出现进度段 */
  progress?: InboundDeps['progress']
  /** 通信层只读端口（`/perms` 与建单前的权限闸门）；缺省 = 未接入，闸门直接放行 */
  channel?: InboundDeps['channel']
  /** `/undo` 撤回服务卡时停进程的注入点；缺省 = 停止服务未接入 */
  killServicePort?: InboundDeps['killServicePort']
  /** 结算 / `/reject` 的注入点；缺省 = 未接入 */
  settleTask?: InboundDeps['settleTask']
  /** 被权限闸门挡下的建单意图（权限卡「重试」）；缺省 = 只回文字 */
  pendingCreate?: InboundDeps['pendingCreate']
  /**
   * 每棒工人「干完」时回调（第 1 棒为 1），用来模拟工人在这一棒里写 `artifacts.json`。
   * 缺省什么都不写 —— 与「工人没产出可回传的文件」等价。
   */
  onWorkerRound?: (round: number, worktree: string) => void
  /** 本棒增量改动（`git.diffSinceSnapshot` 的返回值）；缺省空数组 = 本棒没改文件 */
  roundChanges?: FileChangeStat[]
  /** 工人轮返回的上下文占用；缺省不上报（卡片不出现「上下文余量」） */
  workerContextUsage?: ContextUsage
}

export interface InboundHarness {
  deps: InboundDeps
  /** 真实临时 worktree 目录（`createTask` 往里写空 gates.json / artifacts.json） */
  worktree: string
  workerPrompts: string[]
  plannerPrompts: string[]
  routerPrompts: string[]
  notify: {
    sendHandoff: ReturnType<typeof vi.fn>
    sendText: ReturnType<typeof vi.fn>
    askUser: ReturnType<typeof vi.fn>
    sendMergeCard: ReturnType<typeof vi.fn>
    /** 熔断卡：只说明去向，不带重开 / 驳回按钮 */
    sendHaltCard: ReturnType<typeof vi.fn>
    sendWorktreeCard: ReturnType<typeof vi.fn>
    sendBaselineCard: ReturnType<typeof vi.fn>
    sendPermissionCard: ReturnType<typeof vi.fn>
    sendFailureCard: ReturnType<typeof vi.fn>
    sendServiceCard: ReturnType<typeof vi.fn>
    /** 门禁 `git_diff` 越界的自助卡（补 allow / 已手工处理重跑） */
    /** 「已收到」占位卡（`continueTask` 开头开、工人接管或本轮结束折叠） */
    holdThinking: ReturnType<typeof vi.fn>
    dropThinkingHold: ReturnType<typeof vi.fn>
  }
  commitOps: ReturnType<typeof vi.fn>
  writeChecklist: ReturnType<typeof vi.fn>
  /** 结单（初始化任务直接关任务时用） */
  closeTask: ReturnType<typeof vi.fn>
  /** 记忆维护调度（非 PASS 出口也要调它） */
  maintenance: {
    afterHandoff: ReturnType<typeof vi.fn>
    onClose: ReturnType<typeof vi.fn>
    onStartup: ReturnType<typeof vi.fn>
    pruneBucket: ReturnType<typeof vi.fn>
  }
  openedTopics: Array<{
    taskId: string
    initialText: string
    initialCard?: MergeCardInput
    title?: string
  }>
  relayed: string[]
  git: {
    createWorktree: ReturnType<typeof vi.fn>
    commitWorktree: ReturnType<typeof vi.fn>
    mergeBaseIntoWorktree: ReturnType<typeof vi.fn>
    remoteUnpulledCount: ReturnType<typeof vi.fn>
    probeMerge: ReturnType<typeof vi.fn>
    commitMerge: ReturnType<typeof vi.fn>
    abortMerge: ReturnType<typeof vi.fn>
    removeWorktree: ReturnType<typeof vi.fn>
    snapshotWorktree: ReturnType<typeof vi.fn>
    diffSinceSnapshot: ReturnType<typeof vi.fn>
    restoreRoundSnapshot: ReturnType<typeof vi.fn>
    restoreSnapshotFrom: ReturnType<typeof vi.fn>
    clearRoundSnapshot: ReturnType<typeof vi.fn>
  }
  runtimeRestart: ReturnType<typeof vi.fn>
  /** 所有提交过的 op（按批次展开） */
  ops: MemoryOp[]
  /** 已落盘的轮次（`appendTurn` 调用记录） */
  turns: Array<{ speakerRole: string; content: string }>
}

export function makeInboundHarness(options: HarnessOptions): InboundHarness {
  const workerPrompts: string[] = []
  const plannerPrompts: string[] = []
  const routerPrompts: string[] = []
  const openedTopics: InboundHarness['openedTopics'] = []
  const relayed: string[] = []
  const ops: MemoryOp[] = []
  let planned = 0

  const runtimeRestart = vi.fn(async () => undefined)
  /** 被 `abort()` 主动中止、且尚未开始新一轮的会话（与真实 RuntimeRouter 同语义） */
  const stoppedSessions = new Set<string>()
  const runtime = {
    run: async (req: AgentRunRequest): Promise<AgentRunResult> => {
      stoppedSessions.delete(req.sessionKey)
      if (req.role === 'router') {
        routerPrompts.push(req.prompt)
        return {
          text: JSON.stringify(options.routerDecision ?? { decision: 'create', title: '新任务' }),
          sessionId: 's-router',
          toolCalls: 0,
          elapsedMs: 1,
          timedOut: false,
        }
      }
      if (req.role === 'planner') {
        plannerPrompts.push(req.prompt)
        const next = options.decisions[Math.min(planned, options.decisions.length - 1)]!
        planned += 1
        return {
          text: JSON.stringify(next),
          sessionId: 's-planner',
          toolCalls: 0,
          elapsedMs: 1,
          timedOut: false,
        }
      }
      workerPrompts.push(req.prompt)
      const round = workerPrompts.length
      // 先让这一棒把产物写进 worktree，再返回 —— 编排层随后才读 `artifacts.json`
      options.onWorkerRound?.(round, worktree)
      const reply = options.workerReplies
        ? options.workerReplies[Math.min(workerPrompts.length - 1, options.workerReplies.length - 1)]!
        : `第 ${workerPrompts.length} 棒完成`
      return {
        text: reply,
        sessionId: options.workerSessionId ?? 's-worker',
        toolCalls: 0,
        elapsedMs: 1,
        timedOut: false,
        ...(options.workerContextUsage === undefined
          ? {}
          : { contextUsage: options.workerContextUsage }),
      }
    },
    restart: runtimeRestart,
    rewind: vi.fn(async () => ({ outcome: 'success', restoredFiles: [], skippedFiles: [] })),
    // `/force-settle` 靠它找被中止那一轮的起点；缺省「没有可回退的轮次」
    listRewindPoints: vi.fn(async () => ({
      fileChangeTrackingEnabled: true,
      points: (options.rewindPoints ?? []).map((eventId, index) => ({
        eventId,
        userMessage: `第 ${index + 1} 轮`,
        timestamp: `2026-01-01T00:00:0${index}.000Z`,
        canRestoreFiles: false,
        fileCount: 0,
        turnChangedFiles: false,
        linesAdded: 0,
        linesRemoved: 0,
        isAutopilotContinuation: false,
      })),
    })),
    abort: vi.fn(async (sessionKey: string) => {
      stoppedSessions.add(sessionKey)
    }),
    wasStopped: (sessionKey: string) => stoppedSessions.has(sessionKey),
    // `/status` 读运行时进度；缺省「空闲」
    progress: (sessionKey: string) => options.runtimeProgress?.(sessionKey),
  } as unknown as AgentRuntimePort

  const effects = new Map<string, unknown>()
  let turnSeq = 0
  let handoffSeq = 0
  const turns: InboundHarness['turns'] = []
  /** 与 `turns` 平行：每条的 `turn_seq`（不放进 `turns` 对象，避免 `toEqual` 断言被多出的字段打断） */
  const turnSeqs: number[] = []
  const handoffs: Array<Record<string, unknown>> = []
  const lastTurn = options.lastTurn
    ? {
        turnSeq: options.lastTurn.turnSeq,
        sessionId: 's-worker',
        speakerRole: options.lastTurn.speakerRole ?? 'user',
        workerName: null,
        content: options.lastTurn.content ?? '',
        attachments: [] as unknown[],
        createdAt: options.lastTurn.createdAt,
      }
    : undefined
  const transcript = {
    appendTurn: (
      _p: string,
      _t: string,
      e: { sessionId: string; speakerRole: string; content: string },
    ) => {
      turnSeq += 1
      turns.push({ speakerRole: e.speakerRole, content: e.content })
      turnSeqs.push(turnSeq)
      return {
        turnSeq,
        sessionId: e.sessionId,
        speakerRole: e.speakerRole,
        workerName: null,
        content: e.content,
        attachments: [],
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, turnSeq)).toISOString(),
      }
    },
    appendHandoff: (_p: string, _t: string, e: Record<string, unknown>) => {
      handoffSeq += 1
      handoffs.push({ handoffSeq, ...e })
      return {
        handoffSeq,
        ...e,
      }
    },
    lastHandoff: () => undefined,
    // `/undo` 的分界靠 `action = '用户撤回'` 的流水（`sourceTurnSeq` = 被撤回那轮）
    listHandoffLogs: () => handoffs,
    // 尾部连续的用户轮次（最后一条 worker 轮次之后、且不早于 `/undo` 分界）
    listPendingUserTurns: () => {
      const lastWorkerIdx = [...turns].reverse().findIndex((t) => t.speakerRole === 'worker')
      const lastWorkerSeq =
        lastWorkerIdx < 0 ? 0 : turnSeqs[turns.length - 1 - lastWorkerIdx] ?? 0
      const undoLog = [...handoffs].reverse().find((h) => h['action'] === '用户撤回')
      const floor = Math.max(
        lastWorkerSeq,
        typeof undoLog?.['sourceTurnSeq'] === 'number' ? (undoLog['sourceTurnSeq'] as number) : 0,
      )
      const pending: Array<{
        turnSeq: number
        sessionId: string
        speakerRole: 'user'
        workerName: null
        content: string
        attachments: unknown[]
        createdAt: string
      }> = []
      turns.forEach((t, idx) => {
        if (t.speakerRole !== 'user') return
        if (t.content.trimStart().startsWith('/')) return
        if ((turnSeqs[idx] ?? 0) <= floor) return
        pending.push({
          turnSeq: turnSeqs[idx] ?? idx + 1,
          sessionId: 's-worker',
          speakerRole: 'user',
          workerName: null,
          content: t.content,
          attachments: [],
          createdAt: '2026-01-01T00:00:00.000Z',
        })
      })
      return pending
    },
    lastTurn: () => lastTurn,
    lastWorkerTurn: () =>
      options.lastWorkerTurn
        ? {
            turnSeq: options.lastWorkerTurn.turnSeq,
            sessionId: 's-worker',
            speakerRole: 'worker',
            workerName: null,
            content: '',
            attachments: [],
            createdAt: options.lastWorkerTurn.createdAt,
          }
        : undefined,
    recordEffect: (_p: string, _t: string, e: { effectKey: string }) => {
      if (effects.has(e.effectKey)) return 'duplicate'
      effects.set(e.effectKey, e)
      return 'applied'
    },
    // ③ 之后 `Notifier` 是「先查账 → 发送 → 记账」，所以查账必须能真的查回来
    getEffect: (_p: string, _t: string, key: string) => {
      const entry = effects.get(key) as
        | { kind?: string; payload?: Record<string, unknown> }
        | undefined
      if (!entry) return undefined
      return { kind: entry.kind ?? 'send', payload: entry.payload ?? {}, createdAt: '' }
    },
    listUnfinishedTasks: () => [],
  }

  // 与真实 `Notifier.sendText` 一致：同一 `sourceId` 第二次返回 duplicate
  const sentTextIds = new Set<string>()
  const notify = {
    sendHandoff: vi.fn(async () => 'sent'),
    sendText: vi.fn(async (input: { sourceId: string }) => {
      if (sentTextIds.has(input.sourceId)) return 'duplicate'
      sentTextIds.add(input.sourceId)
      return 'sent'
    }),
    askUser: vi.fn(async () => undefined),
    sendMergeCard: vi.fn(async () => undefined),
    sendHaltCard: vi.fn(async () => undefined),
    sendWorktreeCard: vi.fn(async () => undefined),
    sendStatusCard: vi.fn(async () => 'sent'),
    /** 基线脏的自助卡：提交 / 丢弃基线改动后合并 */
    sendBaselineCard: vi.fn(async () => undefined),
    sendPermissionCard: vi.fn(async () => undefined),
    sendFailureCard: vi.fn(async () => undefined),
    sendServiceCard: vi.fn(async () => undefined),
    // ⑨ 失败可见性：吞掉的失败改为通知用户（`src/flows/inbound.ts` reportFailure）
    sendFailure: vi.fn(async () => undefined),
    sendNotice: vi.fn(async () => undefined),
    holdThinking: vi.fn(async () => undefined),
    dropThinkingHold: vi.fn(async () => undefined),
  }

  const commitOps = vi.fn(async (_p: string, _t: string, batch: MemoryOp[]) => {
    ops.push(...batch)
  })

  // 真实临时目录：`createTask` 会往里写空 `gates.json`
  const worktree = mkdtempSync(join(tmpdir(), 'sa-harness-'))
  const writeChecklist = vi.fn(async () => undefined)

  const git = {
    createWorktree: vi.fn(async () => worktree),
    commitWorktree: vi.fn(async () => true),
    mergeBaseIntoWorktree: vi.fn(async () => ({ status: 'clean' as const })),
    remoteUnpulledCount: vi.fn(async () => 0),
    probeMerge: vi.fn(async () => ({ status: 'clean' as const })),
    commitMerge: vi.fn(async () => ({ status: 'merged' as const })),
    abortMerge: vi.fn(async () => undefined),
    removeWorktree: vi.fn(async () => undefined),
    snapshotWorktree: vi.fn(async () => fakeSnapshot()),
    diffSinceSnapshot: vi.fn(async () => options.roundChanges ?? []),
    restoreRoundSnapshot: vi.fn(async () => ({
      status: 'restored' as const,
      snapshot: fakeSnapshot(),
      removedFiles: [] as string[],
    })),
    restoreSnapshotFrom: vi.fn(async () => ({ removedFiles: [] as string[] })),
    clearRoundSnapshot: vi.fn(async () => undefined),
  }

  const entries = options.entries ?? {}
  const workflow = options.workflow ?? [
    { ...UNIVERSAL_DEFAULT_WORKFLOW, handsOffTo: [...UNIVERSAL_DEFAULT_WORKFLOW.handsOffTo] },
  ]
  const charterValue = charterFixture(options.charter)
  const closeTask = vi.fn(async () => undefined)
  const maintenance = {
    afterHandoff: vi.fn(async () => true),
    onClose: vi.fn(async () => true),
    onStartup: vi.fn(async () => true),
    pruneBucket: vi.fn(async () => undefined),
  }

  const deps = {
    runtime,
    memory: {
      listActive: async (
        _scope: string,
        _projectId: string | undefined,
        bucket?: string,
      ): Promise<MemoryEntry[]> => entries[bucket ?? ''] ?? [],
      readCharter: async (): Promise<ActiveTaskExtra> => charterValue,
      renderFor: async () => '',
      commitBatch: commitOps,
      closeTask,
    },
    transcript,
    git,
    notify,
    director: { run: async (_id: string, fn: () => Promise<void>) => fn() },
    maintenance,
    ...(options.extractCharter ? { extractCharter: options.extractCharter } : {}),
    taskPorts: {
      assign: async (commit: (port: number | undefined) => Promise<void>) =>
        commit(await options.allocatePort?.([])),
    },
    ...(options.deliverArtifacts ? { deliverArtifacts: options.deliverArtifacts } : {}),
    ...(options.channel ? { channel: options.channel } : {}),
    ...(options.killServicePort ? { killServicePort: options.killServicePort } : {}),
    ...(options.settleTask ? { settleTask: options.settleTask } : {}),
    ...(options.pendingCreate ? { pendingCreate: options.pendingCreate } : {}),
    loadSnapshot: async (): Promise<TaskSnapshot> => ({
      charter: charterValue,
      taskTitle: '任务',
      taskBody: '任务',
      workflow,
      ...(options.fallback ? { workflowFallback: ['empty'] as const } : {}),
      memoryText: '',
    }),
    readChecklist: async () => undefined,
    writeChecklist,
    removeChecklist: async () => undefined,
    checkpointPath: () => join(worktree, 'checklist.md'),
    worktreePathFor: () => worktree,
    commitOps,
    taskTopic: {
      open: async (input: {
        taskId: string
        initialText: string
        initialCard?: MergeCardInput
        title?: string
      }) => {
        openedTopics.push({
          taskId: input.taskId,
          initialText: input.initialText,
          ...(input.initialCard ? { initialCard: input.initialCard } : {}),
          ...(input.title ? { title: input.title } : {}),
        })
        return { topicId: `omt_${input.taskId}`, rootMessageId: `om_${input.taskId}` }
      },
      relay: async (input: { text: string }) => {
        relayed.push(input.text)
      },
    },
    baseBranchFor: () => 'main',
    toolsFor: () => undefined,
    roleBlockFor: () => undefined,
    ...(options.routerRoleBlock ? { routerRoleBlock: options.routerRoleBlock } : {}),
    ...(options.progress ? { progress: options.progress } : {}),
    detailFor: async () => 'full',
    newTaskId: () => TASK,
    now: () => '2026-01-01T00:00:00.000Z',
    maxRounds: 4,
  } as unknown as InboundDeps

  return {
    deps,
    worktree,
    workerPrompts,
    plannerPrompts,
    routerPrompts,
    notify,
    commitOps,
    writeChecklist,
    closeTask,
    maintenance,
    openedTopics,
    relayed,
    git,
    runtimeRestart,
    ops,
    turns,
  }
}
