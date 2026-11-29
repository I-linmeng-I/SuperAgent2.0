import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MemoryMaintenancePipeline,
  planMemoryBatch,
  renderMemoryForRole,
  SqliteMemoryStore,
  type MemoryAgentPort,
  type MemoryEntry,
} from '../../src/memory/index.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'

describe('memory/adversarial-p0 (P0 阻塞级回归 A1–A5)', () => {
  let tmpDir: string
  let transcript: TaskTranscriptStore
  let store: SqliteMemoryStore

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'superagent-mem-p0-'))
    transcript = new TaskTranscriptStore(tmpDir)
    store = new SqliteMemoryStore({ dataDir: tmpDir, transcriptReader: transcript })
  })

  afterEach(() => {
    store.closeAll()
    transcript.closeAll()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('MEM-P0-01 (A1): 损坏 DB 文件或非法路径下 commitBatch 与 maintenance 不抛未捕获异常', async () => {
    // 构造损坏的 SQLite 文件
    const corruptProjectDir = join(tmpDir, 'projects', 'corrupt-proj')
    mkdirSync(corruptProjectDir, { recursive: true })
    writeFileSync(join(corruptProjectDir, 'memory.db'), 'NOT A VALID SQLITE FILE!!!', 'utf8')

    // commitBatch 必须返回 accepted: false，而不是 throw
    const badCommit = store.commitBatch({
      scope: 'L1',
      project_id: 'corrupt-proj',
      trigger_source: 'manual',
      ops: [],
    })
    expect(badCommit.accepted).toBe(false)

    // 路径穿越同样不逃逸异常
    const badPathCommit = store.commitBatch({
      scope: 'L1',
      project_id: '../evil',
      trigger_source: 'manual',
      ops: [],
    })
    expect(badPathCommit.accepted).toBe(false)

    // maintenance 三个入口面对损坏 DB 均返回 failed 对象，不 reject
    const agent: MemoryAgentPort = {
      consolidate: vi.fn(async () => '{"facts":[]}'),
      adjudicateDedup: vi.fn(async () => '{"action":"keep"}'),
    }
    const pipeline = new MemoryMaintenancePipeline({ store, transcriptReader: transcript, agent })

    const u = await pipeline.updateL1FromTask({
      projectId: 'corrupt-proj',
      taskId: 't_1',
      bucket: 'calibration',
    })
    expect(u.status).toBe('failed')

    const d = await pipeline.dedupBucket({
      scope: 'L1',
      projectId: 'corrupt-proj',
      bucket: 'calibration',
    })
    expect(d.status).toBe('failed')

    const r = await pipeline.rollupL1ToL2({
      projectId: 'corrupt-proj',
      sourceL1Buckets: ['calibration'],
      targetL2Bucket: 'collaboration-habits',
    })
    expect(r.status).toBe('failed')
  })

  it('MEM-P0-02 (A2): 损坏水位游标绝不静默归零重跑，显式失败并保留原游标', async () => {
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '规则 1',
      createdAt: '2026-11-25T01:00:00.000Z',
    })

    // 人工注入损坏的 L1 水位游标
    const db = store.openDb('L1', 'proj-a')
    db.prepare(
      `INSERT INTO memory_watermarks (bucket, source_key, cursor_value, updated_at)
       VALUES ('calibration', 't_1', 'corrupted_NaN', '2026-11-25T01:00:00.000Z')`,
    ).run()

    const consolidate = vi.fn(async () => '{"facts":[]}')
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: { consolidate, adjudicateDedup: vi.fn(async () => '{"action":"keep"}') },
    })

    const res = await pipeline.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'calibration',
    })
    expect(res.status).toBe('failed')
    expect(res.reason).toContain('corrupted')
    expect(consolidate).not.toHaveBeenCalled()
    // 原损坏游标未被改写或归零
    expect(store.getWatermark('L1', 'calibration', 't_1', 'proj-a')?.cursorValue).toBe(
      'corrupted_NaN',
    )
  })

  it('MEM-P0-03 (A3): 伪造未来 source_ref.ts 投毒被拒绝，不锁死槽位', () => {
    const t1 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '真实轮次',
      createdAt: '2026-11-25T01:00:00.000Z',
    })

    const poisoned = store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'poison-slot',
          title: '投毒测试',
          body: '试图用 2099 年未来时间戳锁死槽位',
          extra: { wrong: 'a', right: 'b' },
          source_ref: {
            kind: 'task_turn',
            project_id: 'proj-a',
            task_id: 't_1',
            turn_seq: t1.turnSeq,
            ts: '2099-01-01T00:00:00.000Z',
          },
        },
      ],
    })

    expect(poisoned.accepted).toBe(false)
    if (!poisoned.accepted) {
      expect(poisoned.reason).toContain('timestamp mismatch')
    }
    expect(store.listActiveEntries('L1', 'proj-a', 'calibration')).toHaveLength(0)
  })

  it('MEM-P0-04 (A4): 渲染必须显式输出 6 个非任务桶的 extra 判据字段', () => {
    const refL1 = {
      kind: 'task_turn' as const,
      project_id: 'proj-a',
      task_id: 't_1',
      turn_seq: 1,
      ts: '2026-11-25T01:00:00.000Z',
    }
    const refL2 = {
      kind: 'l1_entry' as const,
      project_id: 'proj-a',
      entry_id: 'mem_1',
    }

    const l1: MemoryEntry[] = [
      {
        id: 'm1',
        bucket: 'calibration',
        entryKey: 'cal-1',
        title: '石头概念',
        body: '指扫地机器人',
        extra: { wrong: '自然界石头', right: '石头扫地机器人' },
        status: 'active',
        supersededByKey: null,
        invalidatedReason: null,
        proofCount: 1,
        sourceRefs: [refL1],
        createdAt: refL1.ts,
        updatedAt: refL1.ts,
      },
      {
        id: 'm2',
        bucket: 'workflow',
        entryKey: 'wf-writer',
        title: '代码工人',
        body: '实现并跑测',
        extra: {
          role: 'writer',
          is_entry: true,
          expected_output: '代码+测试',
          hands_off_to: ['checker'],
          max_reject_rounds: 2,
        },
        status: 'active',
        supersededByKey: null,
        invalidatedReason: null,
        proofCount: 1,
        sourceRefs: [refL1],
        createdAt: refL1.ts,
        updatedAt: refL1.ts,
      },
      {
        id: 'm3',
        bucket: 'collaboration-preferences',
        entryKey: 'pref-1',
        title: '先确认',
        body: '改文件前确认',
        extra: { severity: 'hard', applies_to: ['planner', 'worker'] },
        status: 'active',
        supersededByKey: null,
        invalidatedReason: null,
        proofCount: 1,
        sourceRefs: [refL1],
        createdAt: refL1.ts,
        updatedAt: refL1.ts,
      },
    ]

    const l2: MemoryEntry[] = [
      {
        id: 'm4',
        bucket: 'user-profile',
        entryKey: 'up-git',
        title: 'git 边界',
        body: '用户亲自提交',
        extra: { domain: 'git', intervention: 'must_ask' },
        status: 'active',
        supersededByKey: null,
        invalidatedReason: null,
        proofCount: 1,
        sourceRefs: [refL2],
        createdAt: refL1.ts,
        updatedAt: refL1.ts,
      },
      {
        id: 'm5',
        bucket: 'collaboration-habits',
        entryKey: 'hab-1',
        title: '短句',
        body: '短句回复',
        extra: { severity: 'soft', applies_to: ['planner', 'worker'] },
        status: 'active',
        supersededByKey: null,
        invalidatedReason: null,
        proofCount: 1,
        sourceRefs: [refL2],
        createdAt: refL1.ts,
        updatedAt: refL1.ts,
      },
      {
        id: 'm6',
        bucket: 'auditor-identity',
        entryKey: 'aud-1',
        title: '引条款',
        body: 'REJECT 必须引条款',
        extra: { kind: 'redline' },
        status: 'active',
        supersededByKey: null,
        invalidatedReason: null,
        proofCount: 1,
        sourceRefs: [refL2],
        createdAt: refL1.ts,
        updatedAt: refL1.ts,
      },
    ]

    const rendered = renderMemoryForRole({ role: 'planner', l1Entries: l1, l2Entries: l2 })
    expect(rendered).toContain('自然界石头')
    expect(rendered).toContain('石头扫地机器人')
    expect(rendered).toContain('role=writer')
    expect(rendered).toContain('打回上限=2')
    expect(rendered).toContain('severity=hard')
    expect(rendered).toContain('severity=soft')
    expect(rendered).toContain('intervention=must_ask')
    expect(rendered).toContain('kind=redline')
  })

  it('MEM-P0-05 (A5): merge 与 supersede 同样拦截归一化重复正文', () => {
    const ref1 = {
      kind: 'task_turn' as const,
      project_id: 'proj-a',
      task_id: 't_1',
      turn_seq: 1,
      ts: '2026-11-25T01:00:00.000Z',
    }
    const ref2 = {
      kind: 'task_turn' as const,
      project_id: 'proj-a',
      task_id: 't_1',
      turn_seq: 2,
      ts: '2026-11-25T01:05:00.000Z',
    }

    const active: MemoryEntry[] = [
      {
        id: 'm1',
        bucket: 'calibration',
        entryKey: 'slot-a',
        title: '条目 A',
        body: '正文内容 A',
        extra: { wrong: 'x', right: 'y' },
        status: 'active',
        supersededByKey: null,
        invalidatedReason: null,
        proofCount: 1,
        sourceRefs: [ref1],
        createdAt: ref1.ts,
        updatedAt: ref1.ts,
      },
      {
        id: 'm2',
        bucket: 'calibration',
        entryKey: 'slot-b',
        title: '条目 B',
        body: '正文内容 B',
        extra: { wrong: 'x', right: 'y' },
        status: 'active',
        supersededByKey: null,
        invalidatedReason: null,
        proofCount: 1,
        sourceRefs: [ref1],
        createdAt: ref1.ts,
        updatedAt: ref1.ts,
      },
    ]

    // merge 试图把 slot-b 的 body 改成与 slot-a 相同 → 拒绝
    const badMerge = planMemoryBatch(active, {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'merge',
          bucket: 'calibration',
          entry_key: 'slot-b',
          body: '  正文内容   a ',
          source_ref: ref2,
        },
      ],
    })
    expect(badMerge.accepted).toBe(false)

    // supersede 试图把 slot-b 的 body 改成与 slot-a 相同 → 拒绝
    const badSupersede = planMemoryBatch(active, {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'supersede',
          bucket: 'calibration',
          entry_key: 'slot-b',
          title: '改写 B',
          body: '正文内容 A',
          extra: { wrong: 'x', right: 'y' },
          reason: 'rewrite',
          source_ref: ref2,
        },
      ],
    })
    expect(badSupersede.accepted).toBe(false)
  })
})

