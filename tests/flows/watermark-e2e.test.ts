/**
 * 端到端：合并打水位 → 继续对话产生新记忆 → 删除 → 水位以下记忆必须还在。
 *
 * 用真实 SqliteMemoryStore / TaskTranscriptStore / watermark store，
 * 只桩掉 git / lark 这类外部 IO。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { handleMergeDecision, type MergeDecisionDeps } from '../../src/flows/merge-decision.js'
import { createWatermarkStore } from '../../src/flows/watermark-file.js'
import {
  MemoryMaintenancePipeline,
  SqliteMemoryStore,
  type MemoryAgentPort,
} from '../../src/memory/index.js'
import { FileMemoryPort } from '../../src/flows/memory-port.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'

const PROJECT = 'p-e2e'
const TASK = 't-e2e'

let dataDir: string
let store: SqliteMemoryStore
let transcript: TaskTranscriptStore

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'sa2-e2e-wm-'))
  transcript = new TaskTranscriptStore(dataDir)
  store = new SqliteMemoryStore({ dataDir, transcriptReader: transcript })
})

afterEach(() => {
  store.closeAll()
  transcript.closeAll()
  rmSync(dataDir, { recursive: true, force: true })
})

function stubAgent(): MemoryAgentPort {
  return {
    consolidateL1: vi.fn(async () => '{"facts":[]}'),
    consolidateWorkflow: vi.fn(async () => '{"facts":[]}'),
    rollupL2: vi.fn(async () => '{"facts":[]}'),
    compactBucket: vi.fn(async () => '{"merges":[],"obsolete":[]}'),
  }
}

function makeDeps(): MergeDecisionDeps {
  const port = new FileMemoryPort({
    store,
    transcript,
    pipeline: new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent(),
    }),
  })
  const notify = {
    sendText: vi.fn(async () => 'sent' as const),
    sendFailure: vi.fn(async () => undefined),
    sendBaselineCard: vi.fn(async () => undefined),
  }
  const effects = new Map<string, { kind: string; payload: Record<string, unknown> }>()
  const git = {
    probeMerge: vi.fn(async () => ({ status: 'clean' as const })),
    commitMerge: vi.fn(async () => ({ status: 'merged' as const })),
    abortMerge: vi.fn(async () => undefined),
    removeWorktree: vi.fn(async () => undefined),
    commitBaselineChanges: vi.fn(async () => true),
    discardBaselineChanges: vi.fn(async () => true),
  }
  return {
    git,
    memory: port as unknown as MergeDecisionDeps['memory'],
    transcript: {
      appendTurn: (...args: Parameters<TaskTranscriptStore['appendTurn']>) =>
        transcript.appendTurn(...args),
      appendHandoff: (...args: Parameters<TaskTranscriptStore['appendHandoffLog']>) =>
        transcript.appendHandoffLog(...args),
      mergedTurnSeq: (p: string, t: string) => transcript.mergedTurnSeq(p, t),
      pruneTurnsAfter: (p: string, t: string, wm: number) => transcript.pruneTurnsAfter(p, t, wm),
      hasMergedEffect: (p: string, t: string) => transcript.hasMergedEffect(p, t),
      recordEffect: (p: string, t: string, e: { effectKey: string; kind: string; payload: Record<string, unknown> }) =>
        transcript.recordEffect(p, t, e as never),
      getEffect: (p: string, t: string, key: string) => transcript.getEffect(p, t, key),
    } as unknown as MergeDecisionDeps['transcript'],
    notify: notify as unknown as MergeDecisionDeps['notify'],
    maintenance: {
      onClose: vi.fn(async () => true),
      onReject: vi.fn(async (pid: string, tid: string, wm?: number) => {
        await port.maintainOnReject(pid, tid, wm)
        return true
      }),
    },
    releaseSessions: vi.fn(async () => undefined),
    loadCharter: vi.fn(async () => undefined),
    patchCharter: vi.fn(async () => undefined),
    watermark: createWatermarkStore(dataDir),
    clearTaskChanges: vi.fn(async () => undefined),
    removeTaskDir: vi.fn(async () => undefined),
    removeTaskBinding: vi.fn(async () => undefined),
    progress: {
      read: async () => ({ done: [], todos: [] }),
      write: async () => undefined,
      remove: vi.fn(async () => undefined),
    },
  }
}

function addMemory(input: {
  key: string
  title: string
  body: string
  turnSeq: number
}): void {
  const turn = transcript
    .listTurns(PROJECT, TASK)
    .find((t) => t.turnSeq === input.turnSeq)
  expect(turn).toBeDefined()
  const res = store.commitBatch({
    scope: 'L1',
    project_id: PROJECT,
    trigger_source: 'task_lifecycle',
    ops: [
      {
        op: 'add',
        bucket: 'project-memory',
        entry_key: input.key,
        title: input.title,
        body: input.body,
        extra: { kind: 'habit', severity: 'soft' },
        source_ref: {
          kind: 'task_turn',
          project_id: PROJECT,
          task_id: TASK,
          turn_seq: input.turnSeq,
          ts: turn!.createdAt,
        },
      },
    ],
  })
  expect(res.accepted).toBe(true)
}

describe('E2E 合并 → 追加记忆 → 删除：水位以下记忆保留', () => {
  it('approve 打水位；之后新增的记忆在 delete 时被回退，之前的保留', async () => {
    const deps = makeDeps()

    // 第 1 轮：合并前的记忆
    const t1 = transcript.appendTurn(PROJECT, TASK, {
      sessionId: 's1',
      speakerRole: 'user',
      content: '代码注释一律用英文',
    })
    addMemory({ key: 'comment-lang', title: '注释语言', body: '代码注释一律使用英文。', turnSeq: t1.turnSeq })

    // PASS 交接 → 水位 = 1
    transcript.appendHandoffLog(PROJECT, TASK, {
      sessionId: 's1',
      verdict: 'PASS',
      action: '提交合并',
      reason: '通过',
      sourceTurnSeq: t1.turnSeq,
    })

    const approved = await handleMergeDecision(deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
      sourceId: 'card-1',
    })
    expect(approved.outcome).toBe('merged')
    expect(await deps.watermark!.read(PROJECT, TASK)).toEqual({ mergedTurnSeq: 1 })

    // 合并后继续对话：第 2 轮产生新记忆
    const t2 = transcript.appendTurn(PROJECT, TASK, {
      sessionId: 's1',
      speakerRole: 'user',
      content: '顺便把构建产物都放到 dist 目录',
    })
    addMemory({ key: 'dist-dir', title: '构建产物目录', body: '构建产物统一放到 dist 目录。', turnSeq: t2.turnSeq })

    const before = store.listActiveEntries('L1', PROJECT, 'project-memory')
    expect(before.map((e) => e.entryKey).sort()).toEqual(['comment-lang', 'dist-dir'])

    // 删除任务
    const deleted = await handleMergeDecision(deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'delete',
      sourceId: 'cmd-2',
    })
    expect(deleted.outcome).toBe('deleted')

    // 水位以下保留、水位以上回退
    const after = store.listActiveEntries('L1', PROJECT, 'project-memory')
    expect(after.map((e) => e.entryKey)).toEqual(['comment-lang'])
    // 有水位不删整个任务目录
    expect(deps.removeTaskDir).not.toHaveBeenCalled()
  })

  it('watermark.json 丢了但合并记账还在：同样按「合并过」处理，不清记忆、不删目录', async () => {
    const deps = makeDeps()

    const t1 = transcript.appendTurn(PROJECT, TASK, {
      sessionId: 's1',
      speakerRole: 'user',
      content: '代码注释一律用英文',
    })
    addMemory({ key: 'comment-lang', title: '注释语言', body: '代码注释一律使用英文。', turnSeq: t1.turnSeq })
    transcript.appendHandoffLog(PROJECT, TASK, {
      sessionId: 's1',
      verdict: 'PASS',
      action: '提交合并',
      reason: '通过',
      sourceTurnSeq: t1.turnSeq,
    })

    await handleMergeDecision(deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'approve',
      sourceId: 'card-lost',
    })
    expect(await deps.watermark!.read(PROJECT, TASK)).toEqual({ mergedTurnSeq: 1 })

    // 模拟水位文件丢失（磁盘问题 / 手工删）
    await deps.watermark!.remove(PROJECT, TASK)
    expect(await deps.watermark!.read(PROJECT, TASK)).toBeUndefined()

    await handleMergeDecision(deps, {
      projectId: PROJECT,
      taskId: TASK,
      action: 'delete',
      sourceId: 'cmd-lost',
    })

    // 兜底：记账说合并过 → 记忆不清、目录不删
    expect(store.listActiveEntries('L1', PROJECT, 'project-memory').map((e) => e.entryKey)).toEqual([
      'comment-lang',
    ])
    expect(deps.removeTaskDir).not.toHaveBeenCalled()
  })
})
