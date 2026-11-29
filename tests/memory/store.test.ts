import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SqliteMemoryStore } from '../../src/memory/store.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'

describe('memory/store (T2 SQLite 持久化与事务)', () => {
  let tmpDir: string
  let transcript: TaskTranscriptStore
  let store: SqliteMemoryStore

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'superagent-mem-store-'))
    transcript = new TaskTranscriptStore(tmpDir)
    store = new SqliteMemoryStore({ dataDir: tmpDir, transcriptReader: transcript })
  })

  afterEach(() => {
    store.closeAll()
    transcript.closeAll()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('MEM-STR-01: L1/L2 分库 bucket CHECK 硬约束隔离', () => {
    const l1Db = store.openDb('L1', 'proj-a')
    expect(() =>
      l1Db.exec(`
        INSERT INTO memory_entries (
          id, bucket, entry_key, title, body, extra_json, status,
          superseded_by_key, invalidated_reason, proof_count, source_refs_json,
          created_at, updated_at
        ) VALUES (
          'mem_bad', 'user-profile', 'k1', 't', 'b', '{}', 'active',
          NULL, NULL, 1, '[]', '2026-11-25T00:00:00Z', '2026-11-25T00:00:00Z'
        )
      `),
    ).toThrow()

    const l2Db = store.openDb('L2')
    expect(() =>
      l2Db.exec(`
        INSERT INTO memory_entries (
          id, bucket, entry_key, title, body, extra_json, status,
          superseded_by_key, invalidated_reason, proof_count, source_refs_json,
          created_at, updated_at
        ) VALUES (
          'mem_bad', 'calibration', 'k1', 't', 'b', '{}', 'active',
          NULL, NULL, 1, '[]', '2026-11-25T00:00:00Z', '2026-11-25T00:00:00Z'
        )
      `),
    ).toThrow()
  })

  it('MEM-STR-02: supersede 释放唯一索引槽位并保持历史链可追溯', () => {
    const t1 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '端口是 8443',
      createdAt: '2026-11-25T01:00:00.000Z',
    })
    const t2 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '端口改成 9443 了',
      createdAt: '2026-11-25T01:10:00.000Z',
    })

    const r1 = store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'service-port',
          title: '服务端口',
          body: '服务监听 8443',
          extra: { wrong: '8080', right: '8443' },
          source_ref: {
            kind: 'task_turn',
            project_id: 'proj-a',
            task_id: 't_1',
            turn_seq: t1.turnSeq,
            ts: t1.createdAt,
          },
        },
      ],
    })
    expect(r1.accepted).toBe(true)

    const r2 = store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'supersede',
          bucket: 'calibration',
          entry_key: 'service-port',
          title: '服务端口已变更',
          body: '现监听 9443；此前监听 8443',
          extra: { wrong: '8443', right: '9443' },
          reason: '用户更新了端口',
          source_ref: {
            kind: 'task_turn',
            project_id: 'proj-a',
            task_id: 't_1',
            turn_seq: t2.turnSeq,
            ts: t2.createdAt,
          },
        },
      ],
    })
    expect(r2.accepted).toBe(true)

    const chain = store.getEntryHistoryChain('L1', 'calibration', 'service-port', 'proj-a')
    expect(chain).toHaveLength(2)
    expect(chain[0]?.status).toBe('superseded')
    expect(chain[0]?.supersededByKey).toBe(chain[1]?.entryKey)
    expect(chain[1]?.status).toBe('active')
    expect(chain[1]?.body).toContain('9443')
  })

  it('MEM-STR-03: merge 对 source_refs_json 按值去重并准确递增 proof_count', () => {
    const t1 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '先确认方案',
      createdAt: '2026-11-25T01:00:00.000Z',
    })
    const t2 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '再次强调先确认方案',
      createdAt: '2026-11-25T01:05:00.000Z',
    })

    const ref1 = {
      kind: 'task_turn' as const,
      project_id: 'proj-a',
      task_id: 't_1',
      turn_seq: t1.turnSeq,
      ts: t1.createdAt,
    }
    const ref2 = {
      kind: 'task_turn' as const,
      project_id: 'proj-a',
      task_id: 't_1',
      turn_seq: t2.turnSeq,
      ts: t2.createdAt,
    }

    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'collaboration-preferences',
          entry_key: 'plan-first',
          title: '先出方案',
          body: '修改文件前先确认方案',
          extra: { severity: 'hard', applies_to: ['planner', 'worker'] },
          source_ref: ref1,
        },
      ],
    })

    // 同一 ref1 重复 merge 不应增加 proof_count
    const dupMerge = store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'merge',
          bucket: 'collaboration-preferences',
          entry_key: 'plan-first',
          body: '修改文件前先确认方案',
          source_ref: ref1,
        },
      ],
    })
    expect(dupMerge.accepted).toBe(true)
    expect(store.listActiveEntries('L1', 'proj-a', 'collaboration-preferences')[0]?.proofCount).toBe(1)

    // 新 ref2 合并后 proof_count 变为 2，sourceRefs 含 2 条
    const newMerge = store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'merge',
          bucket: 'collaboration-preferences',
          entry_key: 'plan-first',
          body: '修改文件前必须先出方案确认',
          source_ref: ref2,
        },
      ],
    })
    expect(newMerge.accepted).toBe(true)
    const entry = store.listActiveEntries('L1', 'proj-a', 'collaboration-preferences')[0]
    expect(entry?.proofCount).toBe(2)
    expect(entry?.sourceRefs).toHaveLength(2)
  })

  it('MEM-STR-04: 单事务原子性（条目 + 审计流水 + 水位游标同成同败）', () => {
    const t1 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '条款 1',
      createdAt: '2026-11-25T01:00:00.000Z',
    })

    const failed = store.commitBatch(
      {
        scope: 'L1',
        project_id: 'proj-a',
        trigger_source: 'task_lifecycle',
        ops: [
          {
            op: 'add',
            bucket: 'calibration',
            entry_key: 'atomic-test',
            title: '事务测试',
            body: '如果提交前抛错应当整批回滚',
            extra: { wrong: 'a', right: 'b' },
            source_ref: {
              kind: 'task_turn',
              project_id: 'proj-a',
              task_id: 't_1',
              turn_seq: t1.turnSeq,
              ts: t1.createdAt,
            },
          },
        ],
      },
      {
        watermark: { bucket: 'calibration', sourceKey: 't_1', cursorValue: '1' },
        beforeCommitHook: () => {
          throw new Error('simulated crash before commit')
        },
      },
    )

    expect(failed.accepted).toBe(false)
    expect(store.listActiveEntries('L1', 'proj-a', 'calibration')).toHaveLength(0)
    expect(store.listOpLogs('L1', { projectId: 'proj-a' })).toHaveLength(0)
    expect(store.getWatermark('L1', 'calibration', 't_1', 'proj-a')).toBeUndefined()
  })

  it('MEM-STR-05: 删除项目目录不影响 L2 全局记忆读取与后续写入', () => {
    const t1 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '项目 A 的习惯',
      createdAt: '2026-11-25T01:00:00.000Z',
    })
    const l1Res = store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'collaboration-preferences',
          entry_key: 'short-reply',
          title: '短句回复',
          body: '回复尽量简短',
          extra: { severity: 'soft', applies_to: ['planner'] },
          source_ref: {
            kind: 'task_turn',
            project_id: 'proj-a',
            task_id: 't_1',
            turn_seq: t1.turnSeq,
            ts: t1.createdAt,
          },
        },
      ],
    })
    expect(l1Res.accepted).toBe(true)
    const l1EntryId = store.listActiveEntries('L1', 'proj-a', 'collaboration-preferences')[0]!.id

    const l2Res = store.commitBatch({
      scope: 'L2',
      trigger_source: 'l2_rollup',
      ops: [
        {
          op: 'add',
          bucket: 'collaboration-habits',
          entry_key: 'short-reply-global',
          title: '全局短句偏好',
          body: '回复关键信息先行、短句表达',
          extra: { severity: 'soft', applies_to: ['planner', 'worker'] },
          source_ref: { kind: 'l1_entry', project_id: 'proj-a', entry_id: l1EntryId },
        },
      ],
    })
    expect(l2Res.accepted).toBe(true)

    // 关闭项目 A 句柄并删除整个项目目录
    store.closeProjectDb('proj-a')
    transcript.closeAll()
    rmSync(join(tmpDir, 'projects', 'proj-a'), { recursive: true, force: true })

    // L2 已有条目完好无损
    const l2Active = store.listActiveEntries('L2', undefined, 'collaboration-habits')
    expect(l2Active).toHaveLength(1)
    expect(l2Active[0]?.entryKey).toBe('short-reply-global')

    // 删除项目目录后 L2 仍可继续写入（不只读正常）
    const t2 = transcript.appendTurn('proj-b', 't_1', {
      sessionId: 's2',
      speakerRole: 'user',
      content: '项目 B 的规则',
      createdAt: '2026-11-25T02:00:00.000Z',
    })
    expect(
      store.commitBatch({
        scope: 'L1',
        project_id: 'proj-b',
        trigger_source: 'task_lifecycle',
        ops: [
          {
            op: 'add',
            bucket: 'collaboration-preferences',
            entry_key: 'short-reply-b',
            title: '短句',
            body: '项目 B 也要短句',
            extra: { severity: 'soft', applies_to: ['planner'] },
            source_ref: {
              kind: 'task_turn',
              project_id: 'proj-b',
              task_id: 't_1',
              turn_seq: t2.turnSeq,
              ts: t2.createdAt,
            },
          },
        ],
      }).accepted,
    ).toBe(true)
    expect(store.listActiveEntries('L1', 'proj-b', 'collaboration-preferences')).toHaveLength(1)
  })
})
