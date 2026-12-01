import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryMaintenancePipeline } from '../../src/memory/maintenance.js'
import { CURRENT_MEMORY_SCHEMA_VERSION } from '../../src/memory/schema.js'
import { SqliteMemoryStore } from '../../src/memory/store.js'
import type { MemoryAgentPort, MemoryOp } from '../../src/memory/types.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'

/**
 * v2 硬删策略 + D1/D3/D7 修复的回归用例。
 *
 * - purgeInactive：superseded/invalidated 物理删除，正文可经 op_log.before 还原
 * - reconcileL2Orphans：L1 证据全部失效时，L2 派生条目确定性失效（无 LLM）
 * - commitWithIsolation：坏 op 不再让 (task, bucket) 永久卡在死批
 * - update 预算：超出 maxLlmCalls 时返回 partial 且水位只推进到已消费处
 * - schema v1 → v2 迁移：superseded_by → superseded_by_key，op_log 补 before_json
 */
describe('memory/purge-and-reconcile (v2 硬删与维护缺口)', () => {
  let tmpDir: string
  let transcript: TaskTranscriptStore
  let store: SqliteMemoryStore

  const T1 = '2026-11-25T01:00:00.000Z'

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'superagent-mem-purge-'))
    transcript = new TaskTranscriptStore(tmpDir)
    store = new SqliteMemoryStore({ dataDir: tmpDir, transcriptReader: transcript })
  })

  afterEach(() => {
    store.closeAll()
    transcript.closeAll()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function seedTurn(turnSeq = 1): void {
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '记忆校准：以为 A，实际 B',
      createdAt: T1,
    })
    expect(turnSeq).toBe(1)
  }

  function calibrationAdd(key: string): MemoryOp {
    return {
      op: 'add',
      bucket: 'calibration',
      entry_key: key,
      title: '标题',
      body: `正文-${key}`,
      extra: { wrong: '以为 A', right: '实际 B' },
      source_ref: {
        kind: 'task_turn',
        project_id: 'proj-a',
        task_id: 't_1',
        turn_seq: 1,
        ts: T1,
      },
    }
  }

  function l1EntryIdByKey(key: string): string {
    const found = store
      .listActiveEntries('L1', 'proj-a', 'calibration')
      .find((e) => e.entryKey === key)
    if (!found) throw new Error(`missing L1 entry ${key}`)
    return found.id
  }

  it('MEM-PRG-01: purgeInactive 物理删除非 active 条目，before 快照保留原正文', () => {
    seedTurn()
    const added = store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'manual',
      caller: 'manual',
      ops: [calibrationAdd('stone-robot')],
    })
    expect(added.accepted).toBe(true)

    const invalidated = store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'manual',
      caller: 'manual',
      ops: [
        {
          op: 'invalidate',
          bucket: 'calibration',
          entry_key: 'stone-robot',
          reason: '任务完结',
        },
      ],
    })
    expect(invalidated.accepted).toBe(true)

    const opLogs = store.listOpLogs('L1', { projectId: 'proj-a' })
    const invalidateLog = opLogs.find((l) => l.opType === 'invalidate')
    expect(invalidateLog?.before?.body).toBe('正文-stone-robot')
    expect(invalidateLog?.before?.title).toBe('标题')

    const purged = store.purgeInactive('L1', { projectId: 'proj-a' })
    expect(purged.deleted).toBe(1)
    expect(store.listEntries('L1', { projectId: 'proj-a' })).toHaveLength(0)

    // 第二次 purge 幂等：没有可删的行
    expect(store.purgeInactive('L1', { projectId: 'proj-a' }).deleted).toBe(0)
  })

  it('MEM-PRG-02: purgeInactive 对不存在的项目不创建空库', () => {
    const ghostDir = join(tmpDir, 'projects', 'ghost')
    expect(store.purgeInactive('L1', { projectId: 'ghost' }).deleted).toBe(0)
    expect(existsSync(ghostDir)).toBe(false)
  })

  it('MEM-PRG-03: reconcileL2Orphans 只在全部 L1 证据失效时失效 L2 条目', () => {
    seedTurn()
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'manual',
      caller: 'manual',
      ops: [calibrationAdd('ev-a'), calibrationAdd('ev-b')],
    })
    const aId = l1EntryIdByKey('ev-a')
    const bId = l1EntryIdByKey('ev-b')

    const l2Base = {
      scope: 'L2' as const,
      trigger_source: 'manual' as const,
      caller: 'manual' as const,
    }

    // 只有 A 作证据
    expect(
      store.commitBatch({
        ...l2Base,
        ops: [
          {
            op: 'add',
            bucket: 'collaboration-habits',
            entry_key: 'only-a',
            title: '仅引用 A',
            body: '正文 only-a',
            extra: { severity: 'hard', applies_to: ['planner'] },
            source_ref: { kind: 'l1_entry', project_id: 'proj-a', entry_id: aId },
          },
        ],
      }).accepted,
    ).toBe(true)

    // A + B 双证据
    expect(
      store.commitBatch({
        ...l2Base,
        ops: [
          {
            op: 'add',
            bucket: 'collaboration-habits',
            entry_key: 'a-and-b',
            title: '引用 A 与 B',
            body: '正文 a-and-b',
            extra: { severity: 'soft', applies_to: ['planner'] },
            source_ref: { kind: 'l1_entry', project_id: 'proj-a', entry_id: aId },
            extra_source_refs: [{ kind: 'l1_entry', project_id: 'proj-a', entry_id: bId }],
          },
        ],
      }).accepted,
    ).toBe(true)

    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: {
        consolidate: vi.fn(async () => '{"facts":[]}'),
        adjudicateDedup: vi.fn(async () => '{"action":"keep","reason":"n/a"}'),
      } satisfies MemoryAgentPort,
    })

    // A 失效、B 仍 active → 双证据条目保留
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'manual',
      caller: 'manual',
      ops: [{ op: 'invalidate', bucket: 'calibration', entry_key: 'ev-a', reason: 'A 已废弃' }],
    })

    const first = pipeline.reconcileL2Orphans()
    expect(first.status).toBe('completed')
    expect(first.invalidated).toBe(1)
    const activeKeys = store
      .listActiveEntries('L2', undefined, 'collaboration-habits')
      .map((e) => e.entryKey)
    expect(activeKeys).toEqual(['a-and-b'])

    // B 也失效 → 双证据条目此时全死，被失效
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'manual',
      caller: 'manual',
      ops: [{ op: 'invalidate', bucket: 'calibration', entry_key: 'ev-b', reason: 'B 已废弃' }],
    })
    const second = pipeline.reconcileL2Orphans()
    expect(second.status).toBe('completed')
    expect(second.invalidated).toBe(1)
    expect(store.listActiveEntries('L2', undefined, 'collaboration-habits')).toHaveLength(0)

    // 无孤儿时返回 noop
    expect(pipeline.reconcileL2Orphans().status).toBe('noop')
  })

  it('MEM-PRG-04: 单条坏 op 不再让水位卡死，其余 op 落库并推进水位', async () => {
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '第一轮：合法事实',
      createdAt: T1,
    })
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '第二轮：会被拒的事实',
      createdAt: '2026-11-25T01:05:00.000Z',
    })
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: {
        consolidate: vi.fn(async () =>
          JSON.stringify({
            facts: [
              {
                fact_id: 'F1',
                about: '合法',
                kind: 'lasting',
                existing: [],
                adds: 'yes',
                new: [
                  {
                    entry_key: 'ok-key',
                    title: '合法条目',
                    body: '正文合法',
                    extra: { wrong: 'x', right: 'y' },
                  },
                ],
              },
              {
                fact_id: 'F2',
                about: '非法',
                kind: 'lasting',
                existing: [],
                adds: 'yes',
                new: [
                  {
                    entry_key: 'BAD KEY',
                    title: '非法条目',
                    body: '正文非法',
                    extra: { wrong: 'x', right: 'y' },
                  },
                ],
              },
            ],
          }),
        ),
        adjudicateDedup: vi.fn(async () => '{"action":"keep","reason":"n/a"}'),
      } satisfies MemoryAgentPort,
    })

    const r1 = await pipeline.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'calibration',
    })
    expect(r1.status).toBe('completed')
    expect(r1.appliedCount).toBe(1)
    expect(r1.isolatedFailures).toHaveLength(1)
    expect(r1.isolatedFailures?.[0]?.entryKey).toBe('BAD KEY')
    expect(r1.watermarkSeq).toBe(2)
    expect(store.listActiveEntries('L1', 'proj-a', 'calibration')).toHaveLength(1)

    // 不死锁：同批轮次不会被再次送审
    const r2 = await pipeline.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'calibration',
    })
    expect(r2.status).toBe('noop')
    expect(r2.llmCalls).toBe(0)
  })

  it('MEM-PRG-05: update 超出 maxLlmCalls 时返回 partial 且水位停在已消费批次', async () => {
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '第一轮',
      createdAt: T1,
    })
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '第二轮',
      createdAt: '2026-11-25T01:05:00.000Z',
    })

    const consolidate = vi.fn(async () => '{"facts":[]}')
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: {
        consolidate,
        adjudicateDedup: vi.fn(async () => '{"action":"keep","reason":"n/a"}'),
      } satisfies MemoryAgentPort,
      maxTurnsPerBatch: 1,
    })

    const r1 = await pipeline.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'calibration',
      maxLlmCalls: 1,
    })
    expect(r1.status).toBe('partial')
    expect(r1.llmCalls).toBe(1)
    expect(r1.watermarkSeq).toBe(1)

    const r2 = await pipeline.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'calibration',
      maxLlmCalls: 5,
    })
    expect(r2.status).toBe('completed')
    expect(r2.watermarkSeq).toBe(2)
  })

  it('MEM-PRG-06: v1 库自动迁移到 v2（superseded_by → superseded_by_key + before_json）', () => {
    const legacyDir = join(tmpDir, 'projects', 'legacy')
    mkdirSync(legacyDir, { recursive: true })
    const legacyPath = join(legacyDir, 'memory.db')
    const legacy = new DatabaseSync(legacyPath)
    legacy.exec(`
      CREATE TABLE memory_schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE memory_entries (
        id TEXT PRIMARY KEY,
        bucket TEXT NOT NULL,
        entry_key TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        extra_json TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        superseded_by TEXT REFERENCES memory_entries(id) DEFERRABLE INITIALLY DEFERRED,
        invalidated_reason TEXT,
        proof_count INTEGER NOT NULL DEFAULT 1,
        source_refs_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE memory_op_log (
        op_id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        bucket TEXT NOT NULL,
        op_type TEXT NOT NULL,
        entry_key TEXT NOT NULL,
        affected_entry_id TEXT,
        trigger_source TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE memory_watermarks (
        bucket TEXT NOT NULL,
        source_key TEXT NOT NULL,
        cursor_value TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (bucket, source_key)
      );
      INSERT INTO memory_schema_meta (key, value) VALUES ('schema_version', '1');
      INSERT INTO memory_entries (
        id, bucket, entry_key, title, body, extra_json, status, superseded_by,
        invalidated_reason, proof_count, source_refs_json, created_at, updated_at
      ) VALUES
        ('mem_old', 'calibration', 'legacy-key', '旧标题', '旧正文', '{"wrong":"a","right":"b"}',
         'superseded', NULL, NULL, 1, '[]', '2026-11-20T00:00:00.000Z', '2026-11-20T00:00:00.000Z'),
        ('mem_new', 'calibration', 'legacy-key', '新标题', '新正文', '{"wrong":"a","right":"b"}',
         'active', NULL, NULL, 1, '[]', '2026-11-21T00:00:00.000Z', '2026-11-21T00:00:00.000Z');
    `)
    legacy.exec(`UPDATE memory_entries SET superseded_by = 'mem_new' WHERE id = 'mem_old'`)
    legacy.close()

    // 首次访问触发迁移
    const entries = store.listEntries('L1', { projectId: 'legacy' })
    expect(entries).toHaveLength(2)
    const oldEntry = entries.find((e) => e.id === 'mem_old')
    expect(oldEntry?.supersededByKey).toBe('legacy-key')

    const db = store.openDb('L1', 'legacy')
    const entryCols = (db.prepare('PRAGMA table_info(memory_entries)').all() as unknown as Array<{
      name: string
    }>).map((c) => c.name)
    expect(entryCols).toContain('superseded_by_key')
    expect(entryCols).not.toContain('superseded_by')
    const logCols = (db.prepare('PRAGMA table_info(memory_op_log)').all() as unknown as Array<{
      name: string
    }>).map((c) => c.name)
    expect(logCols).toContain('before_json')
    const ver = db
      .prepare(`SELECT value FROM memory_schema_meta WHERE key = 'schema_version'`)
      .get() as { value: string } | undefined
    expect(ver?.value).toBe(String(CURRENT_MEMORY_SCHEMA_VERSION))
  })

  it('MEM-PRG-07: v3 库的 op 流水迁移到 v4（允许 bootstrap 且旧流水不丢）', () => {
    const legacyDir = join(tmpDir, 'projects', 'legacy4')
    mkdirSync(legacyDir, { recursive: true })
    const legacy = new DatabaseSync(join(legacyDir, 'memory.db'))
    legacy.exec(`
      CREATE TABLE memory_op_log (
        op_id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        bucket TEXT NOT NULL,
        op_type TEXT NOT NULL,
        entry_key TEXT NOT NULL,
        affected_entry_id TEXT,
        trigger_source TEXT NOT NULL CHECK (trigger_source IN (
          'task_lifecycle', 'task_close', 'maintenance', 'l2_rollup', 'manual'
        )),
        payload_json TEXT NOT NULL,
        before_json TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO memory_op_log (
        op_id, batch_id, bucket, op_type, entry_key, affected_entry_id,
        trigger_source, payload_json, before_json, created_at
      ) VALUES (
        'op_old', 'b_1', 'calibration', 'add', 'legacy-key', NULL,
        'manual', '{"op":"add"}', NULL, '2026-11-20T00:00:00.000Z'
      );
    `)
    legacy.close()

    // 首次访问触发迁移
    const db = store.openDb('L1', 'legacy4')
    const rows = db
      .prepare(`SELECT op_id, trigger_source FROM memory_op_log ORDER BY op_id`)
      .all() as unknown as Array<{ op_id: string; trigger_source: string }>
    expect(rows).toHaveLength(1)
    expect(rows[0]).toEqual({ op_id: 'op_old', trigger_source: 'manual' })

    // 新 CHECK 接受 bootstrap
    expect(() =>
      db.exec(`
        INSERT INTO memory_op_log (
          op_id, batch_id, bucket, op_type, entry_key, affected_entry_id,
          trigger_source, payload_json, before_json, created_at
        ) VALUES (
          'op_new', 'b_2', 'calibration', 'add', 'k2', NULL,
          'bootstrap', '{"op":"add"}', NULL, '2026-11-27T00:00:00.000Z'
        );
      `),
    ).not.toThrow()
  })

  it('MEM-PRG-08: hasProjectDb 按项目库文件是否存在返回 true/false', () => {
    seedTurn()
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'manual',
      caller: 'manual',
      ops: [calibrationAdd('db-probe')],
    })

    // 已有 L1 库 → true
    expect(store.hasProjectDb('proj-a')).toBe(true)
    // 从未建库的项目 → false
    expect(store.hasProjectDb('proj-never')).toBe(false)
    // 空目录（无 memory.db）也算不存在
    mkdirSync(join(tmpDir, 'projects', 'proj-emptydir'), { recursive: true })
    expect(store.hasProjectDb('proj-emptydir')).toBe(false)
  })

  it('MEM-PRG-09: 项目库被删除后，reconcileL2Orphans 能失效引用它的 L2 条目', () => {
    seedTurn()
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'manual',
      caller: 'manual',
      ops: [calibrationAdd('gone-soon')],
    })
    const l1Id = l1EntryIdByKey('gone-soon')

    store.commitBatch({
      scope: 'L2',
      trigger_source: 'manual',
      caller: 'manual',
      ops: [
        {
          op: 'add',
          bucket: 'collaboration-habits',
          entry_key: 'refs-deleted-project',
          title: '引用已删项目的 L2 条目',
          body: '正文 refs-deleted-project',
          extra: { severity: 'soft', applies_to: ['planner'] },
          source_ref: { kind: 'l1_entry', project_id: 'proj-a', entry_id: l1Id },
        },
      ],
    })

    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: {
        consolidate: vi.fn(async () => '{"facts":[]}'),
        adjudicateDedup: vi.fn(async () => '{"action":"keep","reason":"n/a"}'),
      } satisfies MemoryAgentPort,
    })

    // 项目还在、L1 条目还 active → 不失效
    expect(pipeline.reconcileL2Orphans().status).toBe('noop')

    // 模拟项目被删除：先释放句柄，再删整个项目目录。
    // 注意 raw_turn.db 也落在 projects/<pid>/<tid>/ 下，transcript 的句柄同样要释放。
    store.closeProjectDb('proj-a')
    transcript.closeAll()
    rmSync(join(tmpDir, 'projects', 'proj-a'), {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    })
    expect(store.hasProjectDb('proj-a')).toBe(false)

    const res = pipeline.reconcileL2Orphans()
    expect(res.status).toBe('completed')
    expect(res.invalidated).toBe(1)
    expect(store.listActiveEntries('L2', undefined, 'collaboration-habits')).toHaveLength(0)
  })

  it('MEM-PRG-10: L1 条目被物理删除后，按 op_log 的失效原因决定是否失效 L2', () => {
    seedTurn()
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'manual',
      caller: 'manual',
      ops: [calibrationAdd('purge-me')],
    })
    const l1Id = l1EntryIdByKey('purge-me')

    store.commitBatch({
      scope: 'L2',
      trigger_source: 'manual',
      caller: 'manual',
      ops: [
        {
          op: 'add',
          bucket: 'collaboration-habits',
          entry_key: 'refs-purged-entry',
          title: '引用被物理删除条目的 L2 条目',
          body: '正文 refs-purged-entry',
          extra: { severity: 'soft', applies_to: ['planner'] },
          source_ref: { kind: 'l1_entry', project_id: 'proj-a', entry_id: l1Id },
        },
      ],
    })

    // 先失效再物理删除该 L1 条目（项目库仍在）
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'manual',
      caller: 'manual',
      ops: [{ op: 'invalidate', bucket: 'calibration', entry_key: 'purge-me', reason: '测试' }],
    })
    expect(store.purgeInactive('L1', { projectId: 'proj-a' }).deleted).toBe(1)
    expect(store.hasProjectDb('proj-a')).toBe(true)

    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: {
        consolidate: vi.fn(async () => '{"facts":[]}'),
        adjudicateDedup: vi.fn(async () => '{"action":"keep","reason":"n/a"}'),
      } satisfies MemoryAgentPort,
    })

    const res = pipeline.reconcileL2Orphans()
    // 库还在 + op_log 记着非提升原因（'测试'）⇒ 真的被废弃，L2 应当失效
    expect(res.status).toBe('completed')
    expect(res.invalidated).toBe(1)
    expect(store.listActiveEntries('L2', undefined, 'collaboration-habits')).toHaveLength(0)
  })

  it('MEM-PRG-10b: 主表与流水都没有记录时仍保守跳过', () => {
    seedTurn()
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'manual',
      caller: 'manual',
      ops: [calibrationAdd('ghost-entry')],
    })
    const l1Id = l1EntryIdByKey('ghost-entry')

    store.commitBatch({
      scope: 'L2',
      trigger_source: 'manual',
      caller: 'manual',
      ops: [
        {
          op: 'add',
          bucket: 'collaboration-habits',
          entry_key: 'refs-ghost-entry',
          title: '引用无痕迹条目的 L2 条目',
          body: '正文 refs-ghost-entry',
          extra: { severity: 'soft', applies_to: ['planner'] },
          source_ref: { kind: 'l1_entry', project_id: 'proj-a', entry_id: l1Id },
        },
      ],
    })

    // 绕过 commitBatch 直接物理删除：主表与 op_log 都查不到，无从判断
    const db = store.openDb('L1', 'proj-a')
    db.prepare('DELETE FROM memory_entries WHERE id = ?').run(l1Id)

    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: {
        consolidate: vi.fn(async () => '{"facts":[]}'),
        adjudicateDedup: vi.fn(async () => '{"action":"keep","reason":"n/a"}'),
      } satisfies MemoryAgentPort,
    })

    const res = pipeline.reconcileL2Orphans()
    expect(res.status).toBe('noop')
    expect(res.invalidated).toBe(0)
    expect(store.listActiveEntries('L2', undefined, 'collaboration-habits')).toHaveLength(1)
  })
})
