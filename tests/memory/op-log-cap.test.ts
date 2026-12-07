/**
 * `memory_op_log` 上限：每个库只保留最新 `MAX_OP_LOG_ROWS`（150）条流水。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MAX_OP_LOG_ROWS, SqliteMemoryStore } from '../../src/memory/index.js'

let dataDir: string
let store: SqliteMemoryStore

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'sa2-oplog-cap-'))
  store = new SqliteMemoryStore({ dataDir })
})

afterEach(() => {
  store.closeAll()
  rmSync(dataDir, { recursive: true, force: true })
})

const TITLES = [
  'alphabet soup',
  'bumblebee dance',
  'crocodile tears',
  'dinosaur bones',
  'elephant parade',
  'flamingo wings',
]

function makeAdd(n: number) {
  return {
    op: 'add' as const,
    bucket: 'project-memory' as const,
    entry_key: `k-${String(n).padStart(3, '0')}`,
    title: TITLES[n] ?? `topic ${n}`,
    body: `第 ${n} 条记忆的正文内容，与其他条目无关。`,
    extra: { kind: 'habit' as const, severity: 'soft' as const },
    source_ref: {
      kind: 'task_turn' as const,
      project_id: 'p1',
      task_id: 't1',
      turn_seq: 1,
      ts: '2026-12-07T00:00:00.000Z',
    },
  }
}

function seedLegacyOps(dbPath: string, count: number): void {
  const raw = new DatabaseSync(dbPath)
  const insert = raw.prepare(
    `INSERT INTO memory_op_log (
       op_id, batch_id, bucket, op_type, entry_key, affected_entry_id,
       trigger_source, payload_json, before_json, created_at
     ) VALUES (?, 'legacy-batch', 'project-memory', 'add', ?, NULL, 'manual', ?, NULL, ?)`,
  )
  for (let i = 0; i < count; i++) {
    insert.run(
      `legacy-${i}`,
      `legacy-${i}`,
      JSON.stringify({ op: 'add' }),
      '2026-12-01T00:00:00.000Z',
    )
  }
  raw.close()
}

describe('memory_op_log 上限', () => {
  it('每次写入后把流水收口到最新 150 条', () => {
    const dbPath = store.resolveDbPath('L1', 'p1')
    expect(
      store.commitBatch({
        scope: 'L1',
        project_id: 'p1',
        trigger_source: 'manual',
        ops: [makeAdd(0)],
      }).accepted,
    ).toBe(true)
    store.closeAll()

    // 模拟历史遗留：库里已有 150 条（1 条真实写入 + 149 条旧流水）
    seedLegacyOps(dbPath, 149)

    const reopened = new SqliteMemoryStore({ dataDir })
    try {
      expect(reopened.listOpLogs('L1', { projectId: 'p1' })).toHaveLength(MAX_OP_LOG_ROWS)

      for (let n = 1; n <= 5; n++) {
        const result = reopened.commitBatch({
          scope: 'L1',
          project_id: 'p1',
          trigger_source: 'task_lifecycle',
          ops: [makeAdd(n)],
        })
        expect(result.accepted, result.accepted ? undefined : result.reason).toBe(true)
        expect(reopened.listOpLogs('L1', { projectId: 'p1' })).toHaveLength(MAX_OP_LOG_ROWS)
      }

      const logs = reopened.listOpLogs('L1', { projectId: 'p1' })
      expect(logs[0].opId).toBe('legacy-4')
      expect(logs[logs.length - 1].entryKey).toBe('k-005')
    } finally {
      reopened.closeAll()
    }
  })

  it('打开历史遗留的超限库时立即收口到 150 条', () => {
    const dbPath = store.resolveDbPath('L1', 'p1')
    expect(
      store.commitBatch({
        scope: 'L1',
        project_id: 'p1',
        trigger_source: 'manual',
        ops: [makeAdd(0)],
      }).accepted,
    ).toBe(true)
    store.closeAll()

    seedLegacyOps(dbPath, 200)

    const reopened = new SqliteMemoryStore({ dataDir })
    try {
      const logs = reopened.listOpLogs('L1', { projectId: 'p1' })
      expect(logs).toHaveLength(MAX_OP_LOG_ROWS)
      expect(logs[logs.length - 1].opId).toBe('legacy-199')
    } finally {
      reopened.closeAll()
    }
  })
})
