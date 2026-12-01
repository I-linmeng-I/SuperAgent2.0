import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  formatCapacityHint,
  MemoryMaintenancePipeline,
  MemoryReadChannel,
  planMemoryBatch,
  SqliteMemoryStore,
  type MemoryEntry,
} from '../../src/memory/index.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'

/** 前几轮审计中列出「无任何测试覆盖」的接口条目，逐条补齐。 */
describe('memory/coverage-gaps (补齐未覆盖接口条目)', () => {
  let tmpDir: string
  let transcript: TaskTranscriptStore
  let store: SqliteMemoryStore
  let reader: MemoryReadChannel

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'superagent-mem-gap-'))
    transcript = new TaskTranscriptStore(tmpDir)
    store = new SqliteMemoryStore({ dataDir: tmpDir, transcriptReader: transcript })
    reader = new MemoryReadChannel(transcript, store)
  })

  afterEach(() => {
    store.closeAll()
    transcript.closeAll()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  const addTurn = (content: string, minute: number) =>
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content,
      createdAt: `2026-11-25T01:${String(minute).padStart(2, '0')}:00.000Z`,
    })

  const turnRef = (turnSeq: number, createdAt: string) => ({
    kind: 'task_turn' as const,
    project_id: 'proj-a',
    task_id: 't_1',
    turn_seq: turnSeq,
    ts: createdAt,
  })

  it('MEM-GAP-01: searchRawTurns 支持无 query 全量与纯子串过滤', () => {
    addTurn('石头指的是石头扫地机器人', 1)
    addTurn('今天天气不错', 2)
    addTurn('再说一次石头', 3)

    expect(reader.searchRawTurns('proj-a', 't_1')).toHaveLength(3)
    expect(reader.searchRawTurns('proj-a', 't_1', '  ')).toHaveLength(3)
    const hits = reader.searchRawTurns('proj-a', 't_1', '石头')
    expect(hits.map((t) => t.turnSeq)).toEqual([1, 3])
    expect(reader.searchRawTurns('proj-a', 't_1', '不存在')).toHaveLength(0)
  })

  it('MEM-GAP-02: drillDown(l1_entry) 命中路径返回完整条目', () => {
    const t1 = addTurn('规则', 1)
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'cal-1',
          title: '校准',
          body: '正文',
          extra: { wrong: 'a', right: 'b' },
          source_ref: turnRef(t1.turnSeq, t1.createdAt),
        },
      ],
    })
    const entry = store.listActiveEntries('L1', 'proj-a', 'calibration')[0]!

    const res = reader.drillDown({ kind: 'l1_entry', project_id: 'proj-a', entry_id: entry.id })
    expect(res.kind).toBe('l1_entry')
    if (res.kind === 'l1_entry') {
      expect(res.projectId).toBe('proj-a')
      expect(res.entry.id).toBe(entry.id)
      expect(res.entry.entryKey).toBe('cal-1')
    }
  })

  it('MEM-GAP-03 (D3): updateL1FromTask 对 active-tasks 入口显式失败，不调 LLM 也不动水位', async () => {
    addTurn('任务进展', 1)
    const consolidate = vi.fn(async () => '{"facts":[]}')
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: { consolidate, adjudicateDedup: vi.fn(async () => '{"action":"keep"}') },
    })

    const res = await pipeline.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'active-tasks',
    })
    expect(res.status).toBe('failed')
    expect(res.llmCalls).toBe(0)
    expect(res.reason).toContain('active-tasks')
    expect(consolidate).not.toHaveBeenCalled()
    expect(store.getWatermark('L1', 'active-tasks', 't_1', 'proj-a')).toBeUndefined()
  })

  const seedL2Pair = (): void => {
    const t1 = addTurn('规则一', 1)
    const t2 = addTurn('规则二', 2)
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'collaboration-preferences',
          entry_key: 'p1',
          title: '规则一',
          body: '输出要简短',
          extra: { severity: 'soft', applies_to: ['planner'] },
          source_ref: turnRef(t1.turnSeq, t1.createdAt),
        },
        {
          op: 'add',
          bucket: 'collaboration-preferences',
          entry_key: 'p2',
          title: '规则二',
          body: '禁止冗长',
          extra: { severity: 'soft', applies_to: ['planner'] },
          source_ref: turnRef(t2.turnSeq, t2.createdAt),
        },
      ],
    })
    const l1 = store.listActiveEntries('L1', 'proj-a', 'collaboration-preferences')
    for (const [idx, entry] of l1.entries()) {
      store.commitBatch({
        scope: 'L2',
        trigger_source: 'manual',
        caller: 'manual',
        ops: [
          {
            op: 'add',
            bucket: 'collaboration-habits',
            entry_key: `h${idx + 1}`,
            title: entry.title,
            body: entry.body,
            extra: { severity: 'soft', applies_to: ['planner'] },
            source_ref: { kind: 'l1_entry', project_id: 'proj-a', entry_id: entry.id },
          },
        ],
      })
    }
  }

  it('MEM-GAP-04 (D1): dedupBucket 在 L2 上真正生效（携带 projectId 也不再被整批拒绝）', async () => {
    seedL2Pair()
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: {
        consolidate: vi.fn(async () => '{"facts":[]}'),
        adjudicateDedup: vi.fn(async () =>
          JSON.stringify({
            action: 'merge',
            merged_title: '简短精炼',
            merged_body: '输出保持简短精炼',
            reason: '同义',
          }),
        ),
      },
    })

    const res = await pipeline.dedupBucket({
      scope: 'L2',
      projectId: 'proj-a',
      bucket: 'collaboration-habits',
    })
    expect(res.status).toBe('completed')
    expect(res.mergesApplied).toBe(1)
    expect(store.listActiveEntries('L2', undefined, 'collaboration-habits')).toHaveLength(1)
  })

  it('MEM-GAP-05 (D1): dedup 整批被拒时报 failed + reason，绝不伪装 noop', async () => {
    const t1 = addTurn('规则一', 1)
    const t2 = addTurn('规则二', 2)
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'k1',
          title: '一',
          body: '正文一',
          extra: { wrong: 'a', right: 'b' },
          source_ref: turnRef(t1.turnSeq, t1.createdAt),
        },
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'k2',
          title: '二',
          body: '正文二',
          extra: { wrong: 'a', right: 'b' },
          source_ref: turnRef(t2.turnSeq, t2.createdAt),
        },
      ],
    })

    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: {
        consolidate: vi.fn(async () => '{"facts":[]}'),
        adjudicateDedup: vi.fn(async () =>
          JSON.stringify({ action: 'merge', merged_title: '二', merged_body: '合并正文', reason: 'r' }),
        ),
      },
    })

    // 1) 缺 projectId：更早的一步就会失败，但仍是 failed 而不是 noop
    const missingProject = await pipeline.dedupBucket({ scope: 'L1', bucket: 'calibration' })
    expect(missingProject.status).toBe('failed')
    expect(missingProject.reason).toContain('projectId')

    // 2) 提交被拒（如策略变更、DB 错误）：必须报 failed + 原始 reason，绝不伪装 noop
    const rejectSpy = vi
      .spyOn(store, 'commitBatch')
      .mockReturnValue({ accepted: false, reason: 'simulated reject' })
    try {
      const rejected = await pipeline.dedupBucket({
        scope: 'L1',
        projectId: 'proj-a',
        bucket: 'calibration',
      })
      expect(rejected.status).toBe('failed')
      expect(rejected.mergesApplied).toBe(0)
      expect(rejected.reason).toContain('simulated reject')
    } finally {
      rejectSpy.mockRestore()
    }

    expect(store.listActiveEntries('L1', 'proj-a', 'calibration')).toHaveLength(2)
  })

  it('MEM-GAP-06 (D2): dedup 的 merged_body 与右侧当前正文相同时仍能合并', async () => {
    const t1 = addTurn('规则一', 1)
    const t2 = addTurn('规则二', 2)
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'k1',
          title: '一',
          body: '正文一',
          extra: { wrong: 'a', right: 'b' },
          source_ref: turnRef(t1.turnSeq, t1.createdAt),
        },
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'k2',
          title: '二',
          body: '正文二',
          extra: { wrong: 'a', right: 'b' },
          source_ref: turnRef(t2.turnSeq, t2.createdAt),
        },
      ],
    })

    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: {
        consolidate: vi.fn(async () => '{"facts":[]}'),
        // 左侧是右侧的子集，模型直接把右侧正文当合并结果返回
        adjudicateDedup: vi.fn(async () =>
          JSON.stringify({ action: 'merge', merged_title: '二', merged_body: '正文二', reason: '子集' }),
        ),
      },
    })

    const res = await pipeline.dedupBucket({
      scope: 'L1',
      projectId: 'proj-a',
      bucket: 'calibration',
    })
    expect(res.status).toBe('completed')
    expect(res.mergesApplied).toBe(1)
    const remaining = store.listActiveEntries('L1', 'proj-a', 'calibration')
    expect(remaining).toHaveLength(1)
    expect(remaining[0]?.entryKey).toBe('k1')
    expect(remaining[0]?.proofCount).toBe(2)
  })

  it('MEM-GAP-07: merge/supersede 同批对被 invalidate 的槽位不做正文去重误判', () => {
    const ref1 = turnRef(1, '2026-11-25T01:01:00.000Z')
    const ref2 = turnRef(2, '2026-11-25T01:02:00.000Z')
    const active: MemoryEntry[] = [
      {
        id: 'm1',
        bucket: 'calibration',
        entryKey: 'left',
        title: '左',
        body: '正文左',
        extra: { wrong: 'a', right: 'b' },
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
        entryKey: 'right',
        title: '右',
        body: '正文右',
        extra: { wrong: 'a', right: 'b' },
        status: 'active',
        supersededByKey: null,
        invalidatedReason: null,
        proofCount: 1,
        sourceRefs: [ref1],
        createdAt: ref1.ts,
        updatedAt: ref1.ts,
      },
    ]

    const res = planMemoryBatch(active, {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'maintenance',
      ops: [
        { op: 'merge', bucket: 'calibration', entry_key: 'left', body: '正文右', source_ref: ref2 },
        { op: 'invalidate', bucket: 'calibration', entry_key: 'right', reason: '并入 left' },
      ],
    })
    expect(res.accepted).toBe(true)
  })

  it('MEM-GAP-08 (D4): rollup 用桶子集调用不把其它桶的 id 记成已消化', async () => {
    const t1 = addTurn('校准', 1)
    const t2 = addTurn('习惯', 2)
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'c1',
          title: '校准一',
          body: '校准正文',
          extra: { wrong: 'a', right: 'b' },
          source_ref: turnRef(t1.turnSeq, t1.createdAt),
        },
        {
          op: 'add',
          bucket: 'collaboration-preferences',
          entry_key: 'p1',
          title: '习惯一',
          body: '习惯正文',
          extra: { severity: 'soft', applies_to: ['planner'] },
          source_ref: turnRef(t2.turnSeq, t2.createdAt),
        },
      ],
    })

    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: {
        consolidate: vi.fn(async () => '{"facts":[]}'),
        adjudicateDedup: vi.fn(async () => '{"action":"keep"}'),
      },
    })

    const prefs = store.listActiveEntries('L1', 'proj-a', 'collaboration-preferences')
    const calib = store.listActiveEntries('L1', 'proj-a', 'calibration')
    expect(prefs).toHaveLength(1)
    expect(calib).toHaveLength(1)

    const r1 = await pipeline.rollupL1ToL2({
      projectId: 'proj-a',
      sourceL1Buckets: ['collaboration-preferences'],
      targetL2Bucket: 'collaboration-habits',
    })
    expect(r1.status).toBe('completed')
    // 游标只覆盖本目标的来源桶：`calibration` 的 id 不得被记成「已消化」
    expect(r1.seenCount).toBe(1)
    const cursor1 = JSON.parse(
      store.getWatermark('L2', 'collaboration-habits', 'proj-a')!.cursorValue,
    ) as string[]
    expect(cursor1).toEqual([prefs[0]!.id])

    const r2 = await pipeline.rollupL1ToL2({
      projectId: 'proj-a',
      sourceL1Buckets: ['calibration'],
      targetL2Bucket: 'collaboration-habits',
    })
    // 换成 calibration 当来源桶时，那条 L1 仍看得见（没被上一轮铺游标铺掉）
    expect(r2.status).toBe('completed')
    expect(r2.seenCount).toBe(1)
    const cursor2 = JSON.parse(
      store.getWatermark('L2', 'collaboration-habits', 'proj-a')!.cursorValue,
    ) as string[]
    expect(cursor2).toEqual([calib[0]!.id])

    // 换回 preferences：p1 会重新提炼一次（at-least-once），但绝不会「永久看不见」
    const r3 = await pipeline.rollupL1ToL2({
      projectId: 'proj-a',
      sourceL1Buckets: ['collaboration-preferences'],
      targetL2Bucket: 'collaboration-habits',
    })
    expect(r3.status).toBe('completed')
    expect(r3.seenCount).toBe(1)
  })

  it('MEM-GAP-09: supersede 的 extra_source_refs 全部落库并计入 proof_count', () => {
    const t1 = addTurn('初始', 1)
    const t2 = addTurn('补充', 2)
    const t3 = addTurn('改口', 3)
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'evolve',
          title: '初始',
          body: '初始正文',
          extra: { wrong: 'a', right: 'b' },
          source_ref: turnRef(t1.turnSeq, t1.createdAt),
        },
      ],
    })

    const res = store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'supersede',
          bucket: 'calibration',
          entry_key: 'evolve',
          title: '改口',
          body: '现为改口正文',
          extra: { wrong: 'b', right: 'c' },
          reason: '用户改口',
          source_ref: turnRef(t3.turnSeq, t3.createdAt),
          extra_source_refs: [turnRef(t2.turnSeq, t2.createdAt)],
        },
      ],
    })
    expect(res.accepted).toBe(true)

    const active = store.listActiveEntries('L1', 'proj-a', 'calibration')[0]!
    expect(active.proofCount).toBe(2)
    expect(active.sourceRefs).toHaveLength(2)
    expect(active.sourceRefs.map((r) => (r.kind === 'task_turn' ? r.turn_seq : -1))).toEqual([3, 2])
  })

  it('MEM-GAP-10: invalidate 的 source_ref 可省略，也可携带并写入流水', () => {
    const t1 = addTurn('甲', 1)
    const t2 = addTurn('乙', 2)
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'no-ref',
          title: '甲',
          body: '甲正文',
          extra: { wrong: 'a', right: 'b' },
          source_ref: turnRef(t1.turnSeq, t1.createdAt),
        },
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'with-ref',
          title: '乙',
          body: '乙正文',
          extra: { wrong: 'a', right: 'b' },
          source_ref: turnRef(t1.turnSeq, t1.createdAt),
        },
      ],
    })

    const res = store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'manual',
      ops: [
        { op: 'invalidate', bucket: 'calibration', entry_key: 'no-ref', reason: '无引用失效' },
        {
          op: 'invalidate',
          bucket: 'calibration',
          entry_key: 'with-ref',
          reason: '带引用失效',
          source_ref: turnRef(t2.turnSeq, t2.createdAt),
        },
      ],
    })
    expect(res.accepted).toBe(true)
    expect(store.listActiveEntries('L1', 'proj-a', 'calibration')).toHaveLength(0)
    const logs = store.listOpLogs('L1', { projectId: 'proj-a', bucket: 'calibration' })
    const invalidations = logs.filter((l) => l.opType === 'invalidate')
    expect(invalidations).toHaveLength(2)
    const withRef = invalidations.find((l) => l.entryKey === 'with-ref')
    expect(withRef?.payload.op).toBe('invalidate')
    if (withRef?.payload.op === 'invalidate') {
      expect(withRef.payload.source_ref?.kind).toBe('task_turn')
    }
  })

  it('MEM-GAP-11: formatCapacityHint 的 85% 阈值边界（softLimit=30 → 25）', () => {
    expect(formatCapacityHint(24, 30)).toBe('24/30')
    expect(formatCapacityHint(25, 30)).toContain('接近软上限')
    expect(formatCapacityHint(29, 30)).toContain('接近软上限')
    expect(formatCapacityHint(30, 30)).toContain('已达软上限')
    expect(formatCapacityHint(31, 30)).toContain('已达软上限')
    expect(formatCapacityHint(0, 30)).toBe('0/30')
  })

  it('MEM-GAP-12: listOpLogs 支持 bucket 过滤', () => {
    const t1 = addTurn('甲', 1)
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'c1',
          title: '校准',
          body: '校准正文',
          extra: { wrong: 'a', right: 'b' },
          source_ref: turnRef(t1.turnSeq, t1.createdAt),
        },
        {
          op: 'add',
          bucket: 'collaboration-preferences',
          entry_key: 'p1',
          title: '习惯',
          body: '习惯正文',
          extra: { severity: 'soft', applies_to: ['planner'] },
          source_ref: turnRef(t1.turnSeq, t1.createdAt),
        },
      ],
    })

    expect(store.listOpLogs('L1', { projectId: 'proj-a' })).toHaveLength(2)
    const onlyCal = store.listOpLogs('L1', { projectId: 'proj-a', bucket: 'calibration' })
    expect(onlyCal).toHaveLength(1)
    expect(onlyCal[0]?.entryKey).toBe('c1')
  })

  it('MEM-GAP-13: getEntryHistoryChain 在 L2 上同样可用', () => {
    const t1 = addTurn('规则', 1)
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'collaboration-preferences',
          entry_key: 'p1',
          title: '规则',
          body: '规则正文',
          extra: { severity: 'soft', applies_to: ['planner'] },
          source_ref: turnRef(t1.turnSeq, t1.createdAt),
        },
      ],
    })
    const l1 = store.listActiveEntries('L1', 'proj-a', 'collaboration-preferences')[0]!
    const ref = { kind: 'l1_entry' as const, project_id: 'proj-a', entry_id: l1.id }

    expect(
      store.commitBatch({
        scope: 'L2',
        trigger_source: 'l2_rollup',
        ops: [
          {
            op: 'add',
            bucket: 'collaboration-habits',
            entry_key: 'h1',
            title: '全局规则',
            body: '全局规则正文',
            extra: { severity: 'soft', applies_to: ['planner'] },
            source_ref: ref,
          },
        ],
      }).accepted,
    ).toBe(true)

    const second = store.commitBatch({
      scope: 'L2',
      trigger_source: 'maintenance',
      ops: [
        {
          op: 'supersede',
          bucket: 'collaboration-habits',
          entry_key: 'h1',
          title: '全局规则 v2',
          body: '改后的全局规则',
          extra: { severity: 'hard', applies_to: ['planner'] },
          reason: '收紧',
          source_ref: ref,
        },
      ],
    })
    // maintenance 批次对 L2 不做时间倒灌校验，但 supersede 仍要求命中 active
    expect(second.accepted).toBe(true)

    const chain = store.getEntryHistoryChain('L2', 'collaboration-habits', 'h1')
    expect(chain).toHaveLength(2)
    expect(chain[0]?.status).toBe('superseded')
    expect(chain[1]?.status).toBe('active')
    expect(chain[0]?.supersededByKey).toBe(chain[1]?.entryKey)
  })
})

