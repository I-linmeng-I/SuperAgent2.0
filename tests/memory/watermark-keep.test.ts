/**
 * 有水位删除：水位以下的记忆必须保留。
 *
 * 场景（用户 2026-12-24 定）：任务合并过 → `/delete` 只回退水位之后的证据，
 * 水位以下的记忆原样保留；从没合并过的任务才全量回退。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MemoryMaintenancePipeline,
  SqliteMemoryStore,
  type MemoryAgentPort,
} from '../../src/memory/index.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'
import { FileMemoryPort } from '../../src/flows/memory-port.js'

let dataDir: string
let store: SqliteMemoryStore
let transcript: TaskTranscriptStore

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'sa2-wm-keep-'))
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

/** 一轮在水位之前、一轮在之后的记忆；断言两轮 turnSeq 为 1 / 2 */
function seedWmTask(): void {
  const t1 = transcript.appendTurn('p1', 't1', {
    sessionId: 's1',
    speakerRole: 'user',
    content: '注释用英文',
  })
  const t2 = transcript.appendTurn('p1', 't1', {
    sessionId: 's1',
    speakerRole: 'user',
    content: '再加一条临时规则',
  })
  expect([t1.turnSeq, t2.turnSeq]).toEqual([1, 2])

  const cb = store.commitBatch({
    scope: 'L1',
    project_id: 'p1',
    trigger_source: 'task_lifecycle',
    ops: [
      {
        op: 'add',
        bucket: 'project-memory',
        entry_key: 'below-watermark',
        title: '注释语言',
        body: '代码注释一律使用英文，不要写中文注释。',
        extra: { kind: 'habit', severity: 'soft' },
        source_ref: {
          kind: 'task_turn',
          project_id: 'p1',
          task_id: 't1',
          turn_seq: 1,
          ts: t1.createdAt,
        },
      },
      {
        op: 'add',
        bucket: 'project-memory',
        entry_key: 'above-watermark',
        title: '临时导出目录',
        body: '构建产物统一放到 dist 目录，不要提交进仓库。',
        extra: { kind: 'habit', severity: 'soft' },
        source_ref: {
          kind: 'task_turn',
          project_id: 'p1',
          task_id: 't1',
          turn_seq: 2,
          ts: t2.createdAt,
        },
      },
    ],
  })
  expect(cb.accepted).toBe(true)
}

describe('WM-KEEP rollbackTaskMemories 按水位回退', () => {
  it('传水位 1：只回退 turn_seq > 1 的证据，水位以下的条目保留', () => {
    seedWmTask()
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent(),
    })

    pipeline.rollbackTaskMemories('p1', 't1', 1)

    const after = store.listActiveEntries('L1', 'p1', 'project-memory')
    expect(after.map((e) => e.entryKey)).toEqual(['below-watermark'])
  })

  it('不传水位（从没合并过）：维持旧行为，全量回退', () => {
    seedWmTask()
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent(),
    })

    pipeline.rollbackTaskMemories('p1', 't1')

    const after = store.listActiveEntries('L1', 'p1', 'project-memory')
    expect(after.map((e) => e.entryKey)).toEqual([])
  })
})

describe('WM-KEEP maintainOnReject 走完整结单清理后仍保留水位以下记忆', () => {
  it('compact / prune / purge 之后，水位以下的 L1 条目还在', async () => {
    seedWmTask()
    const port = new FileMemoryPort({
      store,
      transcript,
      pipeline: new MemoryMaintenancePipeline({
        store,
        transcriptReader: transcript,
        agent: stubAgent(),
      }),
    })

    await port.maintainOnReject('p1', 't1', 1)

    const after = store.listActiveEntries('L1', 'p1', 'project-memory')
    expect(after.map((e) => e.entryKey)).toEqual(['below-watermark'])
  })
})
