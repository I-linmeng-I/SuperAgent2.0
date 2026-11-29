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

import type { AgentRunRequest, AgentRunResult, AgentRuntimePort } from '../../src/agents/runtime.js'
import type { TaskDecision } from '../../src/agents/decision.js'
import type {
  ActiveTaskExtra,
  MemoryEntry,
  MemoryOp,
  SourceRef,
} from '../../src/memory/index.js'
import { UNIVERSAL_DEFAULT_WORKFLOW } from '../../src/flows/workflow-resolve.js'
import type { InboundDeps } from '../../src/flows/inbound.js'
import type { TaskSnapshot } from '../../src/flows/worker-report.js'

export const PROJECT = 'p1'
export const TASK = 't1'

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
    origin: 'user',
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
    gate_types: [],
    checklist_path: 'data/projects/p1/t1/checklist.md',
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
}

export interface InboundHarness {
  deps: InboundDeps
  workerPrompts: string[]
  plannerPrompts: string[]
  routerPrompts: string[]
  notify: {
    sendHandoff: ReturnType<typeof vi.fn>
    sendText: ReturnType<typeof vi.fn>
    askUser: ReturnType<typeof vi.fn>
    sendMergeCard: ReturnType<typeof vi.fn>
  }
  commitOps: ReturnType<typeof vi.fn>
  writeChecklist: ReturnType<typeof vi.fn>
  openedTopics: Array<{ taskId: string; initialText: string; title?: string }>
  relayed: string[]
  git: {
    createWorktree: ReturnType<typeof vi.fn>
    commitWorktree: ReturnType<typeof vi.fn>
    probeMerge: ReturnType<typeof vi.fn>
  }
  runtimeRestart: ReturnType<typeof vi.fn>
  /** 所有提交过的 op（按批次展开） */
  ops: MemoryOp[]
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
  const runtime = {
    run: async (req: AgentRunRequest): Promise<AgentRunResult> => {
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
      return {
        text: `第 ${workerPrompts.length} 棒完成`,
        sessionId: 's-worker',
        toolCalls: 0,
        elapsedMs: 1,
        timedOut: false,
      }
    },
    restart: runtimeRestart,
    rewind: vi.fn(async () => ({ outcome: 'success', restoredFiles: [], skippedFiles: [] })),
    abort: vi.fn(async () => undefined),
  } as unknown as AgentRuntimePort

  const effects = new Map<string, unknown>()
  let turnSeq = 0
  const transcript = {
    appendTurn: (
      _p: string,
      _t: string,
      e: { sessionId: string; speakerRole: string; content: string },
    ) => {
      turnSeq += 1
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
    appendHandoff: (_p: string, _t: string, e: Record<string, unknown>) => ({
      handoffSeq: 1,
      ...e,
    }),
    lastTurn: () => undefined,
    recordEffect: (_p: string, _t: string, e: { effectKey: string }) => {
      if (effects.has(e.effectKey)) return 'duplicate'
      effects.set(e.effectKey, e)
      return 'applied'
    },
    getEffect: () => undefined,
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
    probeMerge: vi.fn(async () => ({ status: 'clean' as const })),
    commitMerge: vi.fn(async () => undefined),
    abortMerge: vi.fn(async () => undefined),
    removeWorktree: vi.fn(async () => undefined),
  }

  const entries = options.entries ?? {}
  const workflow = options.workflow ?? [
    { ...UNIVERSAL_DEFAULT_WORKFLOW, handsOffTo: [...UNIVERSAL_DEFAULT_WORKFLOW.handsOffTo] },
  ]

  const deps = {
    runtime,
    memory: {
      listActive: async (
        _scope: string,
        _projectId: string | undefined,
        bucket?: string,
      ): Promise<MemoryEntry[]> => entries[bucket ?? ''] ?? [],
      readCharter: async (): Promise<ActiveTaskExtra> => charterFixture(),
      renderFor: async () => '',
      commitBatch: commitOps,
    },
    transcript,
    git,
    notify,
    director: { run: async (_id: string, fn: () => Promise<void>) => fn() },
    maintenance: {
      afterHandoff: vi.fn(async () => undefined),
      onClose: vi.fn(async () => undefined),
      onStartup: vi.fn(async () => undefined),
      pruneBucket: vi.fn(async () => undefined),
    },
    loadSnapshot: async (): Promise<TaskSnapshot> => ({
      charter: charterFixture(),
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
        title?: string
      }) => {
        openedTopics.push({
          taskId: input.taskId,
          initialText: input.initialText,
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
    detailFor: async () => 'full',
    newTaskId: () => TASK,
    now: () => '2026-01-01T00:00:00.000Z',
    maxRounds: 4,
  } as unknown as InboundDeps

  return {
    deps,
    workerPrompts,
    plannerPrompts,
    routerPrompts,
    notify,
    commitOps,
    writeChecklist,
    openedTopics,
    relayed,
    git,
    runtimeRestart,
    ops,
  }
}
