import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  formatCompactRef,
  MemoryMaintenancePipeline,
  parseFactVerdict,
  planMemoryBatch,
  SqliteMemoryStore,
  translateVerdictsToOps,
  type ActiveTaskExtra,
  type CandidateFact,
  type MemoryEntry,
} from '../../src/memory/index.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'

describe('memory/adversarial-p1 (P1 正确性与证据完整性 B1–B11)', () => {
  let tmpDir: string
  let transcript: TaskTranscriptStore
  let store: SqliteMemoryStore

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'superagent-mem-p1-'))
    transcript = new TaskTranscriptStore(tmpDir)
    store = new SqliteMemoryStore({ dataDir: tmpDir, transcriptReader: transcript })
  })

  afterEach(() => {
    store.closeAll()
    transcript.closeAll()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('MEM-P1-01 (B1): 同批多条 repeats / same_as_fact 保留全部证据指针且 proof_count 准确累加', () => {
    const t1 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '先出方案',
      createdAt: '2026-11-25T01:00:00.000Z',
    })
    const t2 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '再次强调先出方案',
      createdAt: '2026-11-25T01:05:00.000Z',
    })
    const t3 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '第三次强调先出方案',
      createdAt: '2026-11-25T01:10:00.000Z',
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
    const ref3 = {
      kind: 'task_turn' as const,
      project_id: 'proj-a',
      task_id: 't_1',
      turn_seq: t3.turnSeq,
      ts: t3.createdAt,
    }

    // 场景 A: F1 add + F2 same_as_fact → 2 条 ref 全部保留，proofCount = 2
    const foldCandidates: CandidateFact[] = [
      { factId: 'F1', text: t1.content, sourceRef: ref1, ts: t1.createdAt },
      { factId: 'F2', text: t2.content, sourceRef: ref2, ts: t2.createdAt },
    ]
    const foldTranslated = translateVerdictsToOps({
      bucket: 'collaboration-preferences',
      activeEntries: [],
      candidates: foldCandidates,
      payload: {
        facts: [
          {
            fact_id: 'F1',
            about: 'plan',
            kind: 'lasting',
            adds: 'yes',
            new: [
              {
                entry_key: 'plan-first',
                title: '方案先行',
                body: '改代码前必须先确认方案',
                extra: { severity: 'hard', applies_to: ['planner', 'worker'] },
              },
            ],
          },
          { fact_id: 'F2', about: 'plan', kind: 'lasting', adds: 'no', new: [], same_as_fact: 'F1' },
        ],
      },
    })
    const c1 = store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: foldTranslated.ops,
    })
    expect(c1.accepted).toBe(true)
    const entry1 = store.listActiveEntries('L1', 'proj-a', 'collaboration-preferences')[0]!
    expect(entry1.proofCount).toBe(2)
    expect(entry1.sourceRefs).toHaveLength(2)

    // 场景 B: 同批两轮同时 repeats 已有条目 → 两条新 ref 均保留，不覆盖丢失
    const repeatTranslated = translateVerdictsToOps({
      bucket: 'collaboration-preferences',
      activeEntries: [entry1],
      candidates: [
        { factId: 'F2', text: t2.content, sourceRef: ref2, ts: t2.createdAt },
        { factId: 'F3', text: t3.content, sourceRef: ref3, ts: t3.createdAt },
      ],
      payload: {
        facts: [
          {
            fact_id: 'F2',
            about: 'plan',
            kind: 'lasting',
            existing: [{ entry_key: 'plan-first', existing_about: '方案先行', effect: 'repeats' }],
            adds: 'no',
          },
          {
            fact_id: 'F3',
            about: 'plan',
            kind: 'lasting',
            existing: [{ entry_key: 'plan-first', existing_about: '方案先行', effect: 'repeats' }],
            adds: 'no',
          },
        ],
      },
    })
    const c2 = store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: repeatTranslated.ops,
    })
    expect(c2.accepted).toBe(true)
    const entry2 = store.listActiveEntries('L1', 'proj-a', 'collaboration-preferences')[0]!
    expect(entry2.proofCount).toBe(3)
    expect(entry2.sourceRefs.map((r) => (r.kind === 'task_turn' ? r.turn_seq : -1))).toEqual([
      1, 2, 3,
    ])
  })

  it('MEM-P1-02 (B2): kind 非 lasting（拼错/中文/缺失）一律 Fail-Closed 丢弃', () => {
    const raw = JSON.stringify({
      facts: [
        {
          fact_id: 'F1',
          about: 'x',
          kind: '瞬时',
          adds: 'yes',
          new: [
            {
              entry_key: 'should-drop-1',
              title: '不应入库',
              body: '中文 kind 必须被丢弃',
              extra: { wrong: 'a', right: 'b' },
            },
          ],
        },
        {
          fact_id: 'F2',
          about: 'y',
          adds: 'yes',
          new: [
            {
              entry_key: 'should-drop-2',
              title: '缺失 kind',
              body: '缺失 kind 必须被丢弃',
              extra: { wrong: 'a', right: 'b' },
            },
          ],
        },
      ],
    })
    const parsed = parseFactVerdict(raw)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    const ref = {
      kind: 'task_turn' as const,
      project_id: 'proj-a',
      task_id: 't_1',
      turn_seq: 1,
      ts: '2026-11-25T01:00:00.000Z',
    }
    const res = translateVerdictsToOps({
      bucket: 'calibration',
      activeEntries: [],
      candidates: [
        { factId: 'F1', text: 'a', sourceRef: ref, ts: ref.ts },
        { factId: 'F2', text: 'b', sourceRef: ref, ts: ref.ts },
      ],
      payload: parsed.payload,
    })
    expect(res.ops).toHaveLength(0)
    expect(res.dropped).toHaveLength(2)
  })

  it('MEM-P1-03 (B3): active-tasks 所有权校验对嵌套对象键序无关', () => {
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
    const baseExtra: ActiveTaskExtra = {
      task_id: 't_1',
      topic_id: 'omt_1',
      chat_id: 'oc_1',
      root_message_id: 'om_1',
      worker_session_id: 'sess_1',
      phase: 'active',
      current_agent: 'writer',
      next_step: '编码',
      confirmed_facts: [{ id: 'F1', text: '条款 1', source_turn: 1, status: 'active' }],
      non_goals: [],
      gate_types: ['command_pass'],
      checklist_path: 'data/projects/proj-a/t_1/checklist.md',
      counters: { auto_restart: 0, reject_streak: 1, gate_fail_streak: 0 },
      deviation_patterns: [],
    }
    const existing: MemoryEntry = {
      id: 'mem_t1',
      bucket: 'active-tasks',
      entryKey: 't-1',
      title: '任务 1',
      body: '进行中',
      extra: baseExtra as unknown as Record<string, unknown>,
      status: 'active',
      supersededByKey: null,
      invalidatedReason: null,
      proofCount: 1,
      sourceRefs: [ref1],
      createdAt: ref1.ts,
      updatedAt: ref1.ts,
    }

    // 传入不同键序但等价的 counters 对象
    const reorderedCounters = { gate_fail_streak: 0, reject_streak: 1, auto_restart: 0 }
    const res = planMemoryBatch([existing], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      caller: 'planner',
      ops: [
        {
          op: 'merge',
          bucket: 'active-tasks',
          entry_key: 't-1',
          body: '更新了下一步',
          extra: {
            ...baseExtra,
            counters: reorderedCounters,
            next_step: '跑测试',
          },
          source_ref: ref2,
        },
      ],
    })
    expect(res.accepted).toBe(true)
  })

  it('MEM-P1-04 (B4): dedup 合并 collaboration-* 时 applies_to 取并集，不同 severity 直接 keep', async () => {
    const t1 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '规则 A',
      createdAt: '2026-11-25T01:00:00.000Z',
    })
    const t2 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '规则 B',
      createdAt: '2026-11-25T01:05:00.000Z',
    })

    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'collaboration-preferences',
          entry_key: 'rule-a',
          title: '规则 A',
          body: '输出要简短',
          extra: { severity: 'soft', applies_to: ['planner'] },
          source_ref: {
            kind: 'task_turn',
            project_id: 'proj-a',
            task_id: 't_1',
            turn_seq: t1.turnSeq,
            ts: t1.createdAt,
          },
        },
        {
          op: 'add',
          bucket: 'collaboration-preferences',
          entry_key: 'rule-b',
          title: '规则 B',
          body: '禁止冗长回复',
          extra: { severity: 'soft', applies_to: ['worker'] },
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

    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: {
        consolidate: vi.fn(async () => '{"facts":[]}'),
        adjudicateDedup: vi.fn(async () =>
          JSON.stringify({
            action: 'merge',
            merged_title: '输出简短',
            merged_body: '输出保持简短，禁止冗长回复',
            reason: '同义合并',
          }),
        ),
      },
    })

    const res = await pipeline.dedupBucket({
      scope: 'L1',
      projectId: 'proj-a',
      bucket: 'collaboration-preferences',
    })
    expect(res.status).toBe('completed')
    const merged = store.listActiveEntries('L1', 'proj-a', 'collaboration-preferences')[0]!
    expect(merged.extra.severity).toBe('soft')
    expect(merged.extra.applies_to).toEqual(['planner', 'worker'])
  })

  it('MEM-P1-05 (B5): formatCompactRef 在乱序 sourceRefs 中始终选中最新时间戳/最大 turn_seq', () => {
    const newer = {
      kind: 'task_turn' as const,
      project_id: 'proj-a',
      task_id: 't_1',
      turn_seq: 9,
      ts: '2026-11-25T05:00:00.000Z',
    }
    const older = {
      kind: 'task_turn' as const,
      project_id: 'proj-a',
      task_id: 't_1',
      turn_seq: 2,
      ts: '2026-11-25T01:00:00.000Z',
    }
    // 新在前、旧在后（如 dedup 追加旧证据在后）
    expect(formatCompactRef([newer, older])).toBe('ref:t_1#t9')
  })

  it('MEM-P1-06 (B6): L2 rollup 游标自动紧凑化，清理已失效的旧 L1 entry_id', async () => {
    const t1 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '习惯 1',
      createdAt: '2026-11-25T01:00:00.000Z',
    })
    const t2 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '习惯 2',
      createdAt: '2026-11-25T01:05:00.000Z',
    })

    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'collaboration-preferences',
          entry_key: 'p-1',
          title: '回复用中文',
          body: '所有对用户的回复一律用中文',
          extra: { severity: 'soft', applies_to: ['planner'] },
          source_ref: {
            kind: 'task_turn',
            project_id: 'proj-a',
            task_id: 't_1',
            turn_seq: t1.turnSeq,
            ts: t1.createdAt,
          },
        },
        {
          op: 'add',
          bucket: 'collaboration-preferences',
          entry_key: 'p-2',
          title: '先给方案再动手',
          body: '未获用户确认前不修改任何文件',
          extra: { severity: 'soft', applies_to: ['planner'] },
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

    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: {
        consolidate: vi.fn(async () => '{"facts":[]}'),
        adjudicateDedup: vi.fn(async () => '{"action":"keep"}'),
      },
    })

    const r1 = await pipeline.rollupL1ToL2({
      projectId: 'proj-a',
      sourceL1Buckets: ['collaboration-preferences'],
      targetL2Bucket: 'collaboration-habits',
    })
    expect(r1.seenCount).toBe(2)

    // 将 L1 中 p-1 标为 invalidated 后再 rollup，游标应自动瘦身为 1 个 active ID
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'manual',
      ops: [
        {
          op: 'invalidate',
          bucket: 'collaboration-preferences',
          entry_key: 'p-1',
          reason: '废弃',
        },
      ],
    })

    const r2 = await pipeline.rollupL1ToL2({
      projectId: 'proj-a',
      sourceL1Buckets: ['collaboration-preferences'],
      targetL2Bucket: 'collaboration-habits',
    })
    expect(r2.status).toBe('noop')
    expect(r2.seenCount).toBe(1)
  })

  it('MEM-P1-07 (B7): dedupBucket 对 active-tasks 入口显式返回 failed，绝不伪装 noop', async () => {
    const adjudicateDedup = vi.fn(async () => '{"action":"keep"}')
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: { consolidate: vi.fn(async () => '{"facts":[]}'), adjudicateDedup },
    })

    const res = await pipeline.dedupBucket({
      scope: 'L1',
      projectId: 'proj-a',
      bucket: 'active-tasks',
    })
    expect(res.status).toBe('failed')
    expect(res.reason).toContain('active-tasks')
    expect(adjudicateDedup).not.toHaveBeenCalled()
  })

  it('MEM-P1-08 (B8): 区分「不在本批白名单」与「raw_turn.db 中根本不存在的幻觉指针」', () => {
    const t1 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '真实历史轮次',
      createdAt: '2026-11-25T01:00:00.000Z',
    })

    // 1. 真实存在但不在允许池 → 明确报 reference pool
    const outOfPool = store.commitBatch(
      {
        scope: 'L1',
        project_id: 'proj-a',
        trigger_source: 'task_lifecycle',
        ops: [
          {
            op: 'add',
            bucket: 'calibration',
            entry_key: 'k1',
            title: 't1',
            body: 'b1',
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
      { allowedSourceRefKeys: new Set(['task_turn:proj-a:t_1:2']) },
    )
    expect(outOfPool.accepted).toBe(false)
    if (!outOfPool.accepted) expect(outOfPool.reason).toContain('reference pool')

    // 2. 不存在的幻觉指针 → 明确报 not found in raw_turn.db
    const hallucinated = store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'k2',
          title: 't2',
          body: 'b2',
          extra: { wrong: 'a', right: 'b' },
          source_ref: {
            kind: 'task_turn',
            project_id: 'proj-a',
            task_id: 't_1',
            turn_seq: 999,
            ts: '2026-11-25T01:00:00.000Z',
          },
        },
      ],
    })
    expect(hallucinated.accepted).toBe(false)
    if (!hallucinated.accepted) expect(hallucinated.reason).toContain('not found in raw_turn.db')
  })

  it('MEM-P1-09 (B9): 长轮次自动分批并截断送审文本，raw_turn.db 原文不丢失', async () => {
    const hugeText = '超长对话内容'.repeat(2000) // 12000 chars
    for (let i = 1; i <= 5; i++) {
      transcript.appendTurn('proj-a', 't_1', {
        sessionId: 's1',
        speakerRole: 'user',
        content: i === 1 ? hugeText : `轮次 ${i}`,
        createdAt: `2026-11-25T01:0${i}:00.000Z`,
      })
    }

    const batchSizes: number[] = []
    let firstCandidateLen = 0
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      maxTurnsPerBatch: 2,
      maxTurnChars: 200,
      agent: {
        consolidate: vi.fn(async ({ candidates }) => {
          batchSizes.push(candidates.length)
          if (batchSizes.length === 1) {
            firstCandidateLen = [...candidates[0]!.text].length
          }
          return '{"facts":[]}'
        }),
        adjudicateDedup: vi.fn(async () => '{"action":"keep"}'),
      },
    })

    const res = await pipeline.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'calibration',
    })
    expect(res.status).toBe('completed')
    expect(batchSizes).toEqual([2, 2, 1])
    expect(res.llmCalls).toBe(3)
    expect(res.watermarkSeq).toBe(5)
    expect(firstCandidateLen).toBeLessThanOrEqual(220)
    // raw_turn.db 原文必须一字未截断
    expect(transcript.getTurn('proj-a', 't_1', 1)?.content).toBe(hugeText)
  })

  it('MEM-P1-10 (B10): 双连接独立 store 实例顺序/交替写入不发生快照陈旧覆盖', () => {
    const t1 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '轮次 1',
      createdAt: '2026-11-25T01:00:00.000Z',
    })
    const t2 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '轮次 2',
      createdAt: '2026-11-25T01:05:00.000Z',
    })

    const store2 = new SqliteMemoryStore({ dataDir: tmpDir, transcriptReader: transcript })
    try {
      const r1 = store.commitBatch({
        scope: 'L1',
        project_id: 'proj-a',
        trigger_source: 'task_lifecycle',
        ops: [
          {
            op: 'add',
            bucket: 'calibration',
            entry_key: 'shared-slot',
            title: '共享槽位',
            body: '实例 1 写入',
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
      })
      expect(r1.accepted).toBe(true)

      // 实例 2 在事务内读最新快照，尝试 add 同一槽位必须被拦截，只能 merge
      const conflictAdd = store2.commitBatch({
        scope: 'L1',
        project_id: 'proj-a',
        trigger_source: 'task_lifecycle',
        ops: [
          {
            op: 'add',
            bucket: 'calibration',
            entry_key: 'shared-slot',
            title: '重复写入',
            body: '实例 2 试图覆盖',
            extra: { wrong: 'a', right: 'c' },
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
      expect(conflictAdd.accepted).toBe(false)

      const validMerge = store2.commitBatch({
        scope: 'L1',
        project_id: 'proj-a',
        trigger_source: 'task_lifecycle',
        ops: [
          {
            op: 'merge',
            bucket: 'calibration',
            entry_key: 'shared-slot',
            body: '实例 1+2 合并结果',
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
      expect(validMerge.accepted).toBe(true)
      expect(store.listActiveEntries('L1', 'proj-a', 'calibration')[0]?.proofCount).toBe(2)
    } finally {
      store2.closeAll()
    }
  })

  it('MEM-P1-11 (B11): proof_count 语义契约锁定（merge 累加，supersede 按新版本证据数重置）', () => {
    const t1 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '旧规则',
      createdAt: '2026-11-25T01:00:00.000Z',
    })
    const t2 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '旧规则强化',
      createdAt: '2026-11-25T01:05:00.000Z',
    })
    const t3 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '彻底推翻改成新规则',
      createdAt: '2026-11-25T01:10:00.000Z',
    })

    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'rule-x',
          title: '旧规则',
          body: '旧内容',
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
    })
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'merge',
          bucket: 'calibration',
          entry_key: 'rule-x',
          body: '旧内容（二次确认）',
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
    expect(store.listActiveEntries('L1', 'proj-a', 'calibration')[0]?.proofCount).toBe(2)

    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'supersede',
          bucket: 'calibration',
          entry_key: 'rule-x',
          title: '新规则',
          body: '现为新内容；此前为旧内容',
          extra: { wrong: 'b', right: 'c' },
          reason: '用户改口',
          source_ref: {
            kind: 'task_turn',
            project_id: 'proj-a',
            task_id: 't_1',
            turn_seq: t3.turnSeq,
            ts: t3.createdAt,
          },
        },
      ],
    })
    expect(store.listActiveEntries('L1', 'proj-a', 'calibration')[0]?.proofCount).toBe(1)
  })
})

