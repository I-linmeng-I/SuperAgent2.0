import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryMaintenancePipeline } from '../../src/memory/maintenance.js'
import { SqliteMemoryStore } from '../../src/memory/store.js'
import type { MemoryAgentPort } from '../../src/memory/types.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'

describe('memory/maintenance (T3 维护管道端到端)', () => {
  let tmpDir: string
  let transcript: TaskTranscriptStore
  let store: SqliteMemoryStore

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'superagent-mem-maint-'))
    transcript = new TaskTranscriptStore(tmpDir)
    store = new SqliteMemoryStore({ dataDir: tmpDir, transcriptReader: transcript })
  })

  afterEach(() => {
    store.closeAll()
    transcript.closeAll()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('MEM-MNT-01: 增量水位与幂等（无新轮次不调 LLM 且库不变）', async () => {
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '石头指的是石头扫地机器人',
      createdAt: '2026-11-25T01:00:00.000Z',
    })

    const consolidate = vi.fn(async () =>
      JSON.stringify({
        facts: [
          {
            fact_id: 'F1',
            about: '石头',
            kind: 'lasting',
            existing: [],
            adds: 'yes',
            new: [
              {
                entry_key: 'stone-robot',
                title: '石头指扫地机器人',
                body: '用户说的石头指石头扫地机器人而非自然界石头',
                extra: { wrong: '自然界石头', right: '石头扫地机器人' },
              },
            ],
          },
        ],
      }),
    )
    const agent: MemoryAgentPort = {
      consolidate,
      adjudicateDedup: vi.fn(async () => '{"action":"keep","reason":"n/a"}'),
    }
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent,
    })

    const r1 = await pipeline.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'calibration',
    })
    expect(r1.status).toBe('completed')
    expect(r1.appliedCount).toBe(1)
    expect(r1.watermarkSeq).toBe(1)
    expect(consolidate).toHaveBeenCalledTimes(1)

    // 无新轮次再次调用：不调 LLM，直接 noop
    const r2 = await pipeline.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'calibration',
    })
    expect(r2.status).toBe('noop')
    expect(r2.llmCalls).toBe(0)
    expect(consolidate).toHaveBeenCalledTimes(1)
  })

  it('MEM-MNT-02: 失败不推进游标、不卡死桶锁，下次重试正常恢复', async () => {
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '术语 X 含义是 Y',
      createdAt: '2026-11-25T01:00:00.000Z',
    })

    let attempt = 0
    const agent: MemoryAgentPort = {
      consolidate: vi.fn(async () => {
        attempt++
        if (attempt === 1) {
          return '<<<broken non-json garbage>>>'
        }
        return JSON.stringify({
          facts: [
            {
              fact_id: 'F1',
              about: 'X',
              kind: 'lasting',
              existing: [],
              adds: 'yes',
              new: [
                {
                  entry_key: 'term-x',
                  title: '术语 X',
                  body: '术语 X 的含义是 Y',
                  extra: { wrong: '旧含义', right: 'Y' },
                },
              ],
            },
          ],
        })
      }),
      adjudicateDedup: vi.fn(async () => '{"action":"keep","reason":"n/a"}'),
    }

    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent,
    })

    const failed = await pipeline.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'calibration',
    })
    expect(failed.status).toBe('failed')
    expect(failed.watermarkSeq).toBe(0)
    expect(store.getWatermark('L1', 'calibration', 't_1', 'proj-a')).toBeUndefined()

    // 重试不被旧锁卡死且能消费同一轮次落库
    const recovered = await pipeline.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'calibration',
    })
    expect(recovered.status).toBe('completed')
    expect(recovered.appliedCount).toBe(1)
    expect(recovered.watermarkSeq).toBe(1)
    expect(store.listActiveEntries('L1', 'proj-a', 'calibration')).toHaveLength(1)
  })

  it('MEM-MNT-03: dedup 0-edits 早停，且合并后保留双方完整 source_refs 与累加 proof_count', async () => {
    const t1 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '回复简洁',
      createdAt: '2026-11-25T01:00:00.000Z',
    })
    const t2 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '答复尽量精炼',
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
          entry_key: 'concise-a',
          title: '回复简洁',
          body: '回复尽量简短直接',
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
          entry_key: 'concise-b',
          title: '答复精炼',
          body: '输出保持精炼避免冗长',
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

    const adjudicateDedup = vi.fn(async () =>
      JSON.stringify({
        action: 'merge',
        merged_title: '回复简短精炼',
        merged_body: '回复保持简短精炼，避免冗长',
        reason: '语义等价',
      }),
    )
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: {
        consolidate: vi.fn(async () => '{"facts":[]}'),
        adjudicateDedup,
      },
    })

    const res = await pipeline.dedupBucket({
      scope: 'L1',
      projectId: 'proj-a',
      bucket: 'collaboration-preferences',
      maxIterations: 3,
    })
    expect(res.status).toBe('completed')
    expect(res.mergesApplied).toBe(1)
    expect(res.convergedEarly).toBe(true)
    expect(res.iterationsRun).toBe(1)

    const remaining = store.listActiveEntries('L1', 'proj-a', 'collaboration-preferences')
    expect(remaining).toHaveLength(1)
    expect(remaining[0]?.proofCount).toBe(2)
    expect(remaining[0]?.sourceRefs).toHaveLength(2)
  })

  it('MEM-MNT-04: 并发提交去重，且 processing 期间新增轮次在下一轮自动补跑不丢失', async () => {
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '第一条术语校准',
      createdAt: '2026-11-25T01:00:00.000Z',
    })

    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })

    const seenBatches: string[][] = []
    const agent: MemoryAgentPort = {
      consolidate: vi.fn(async ({ candidates }) => {
        seenBatches.push(candidates.map((c) => c.factId))
        if (seenBatches.length === 1) {
          await firstGate
        }
        return JSON.stringify({
          facts: candidates.map((c) => ({
            fact_id: c.factId,
            about: c.factId,
            kind: 'lasting',
            existing: [],
            adds: 'yes',
            new: [
              {
                entry_key: `key-${c.factId.toLowerCase()}`,
                title: `标题 ${c.factId}`,
                body: `正文 ${c.text}`,
                extra: { wrong: 'old', right: 'new' },
              },
            ],
          })),
        })
      }),
      adjudicateDedup: vi.fn(async () => '{"action":"keep","reason":"n/a"}'),
    }

    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent,
    })

    // 启动第一轮（卡在 firstGate，处于 processing）
    const p1 = pipeline.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'calibration',
    })

    // 在第一轮 processing 期间，写入第 2 轮对话并连续触发两次提交（应合并为 1 次补跑）
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '第二条术语校准',
      createdAt: '2026-11-25T01:05:00.000Z',
    })
    const p2 = pipeline.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'calibration',
    })
    const p3 = pipeline.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'calibration',
    })

    // pending 合并：p2 与 p3 共享同一补跑任务
    expect(p2).toBe(p3)

    releaseFirst()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.status).toBe('completed')
    expect(r1.watermarkSeq).toBe(1)
    expect(r2.status).toBe('completed')
    expect(r2.watermarkSeq).toBe(2)
    expect(seenBatches).toEqual([['F1'], ['F2']])
    expect(store.listActiveEntries('L1', 'proj-a', 'calibration')).toHaveLength(2)
  })

  it('MEM-MNT-05: L1 → L2 rollup 仅读取 L1 memory_entries（不碰 raw_turn.db）且指针可解析', async () => {
    const t1 = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '所有项目都要先出方案再动手',
      createdAt: '2026-11-25T01:00:00.000Z',
    })
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'collaboration-preferences',
          entry_key: 'plan-first-p1',
          title: '先确认方案',
          body: '动手改文件前必须先确认方案',
          extra: { severity: 'hard', applies_to: ['planner', 'worker'] },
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

    const listTurnsSpy = vi.spyOn(transcript, 'listTurns')
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: {
        consolidate: vi.fn(async ({ candidates }) =>
          JSON.stringify({
            facts: candidates.map((c) => ({
              fact_id: c.factId,
              about: 'plan-first',
              kind: 'lasting',
              existing: [],
              adds: 'yes',
              new: [
                {
                  entry_key: 'global-plan-first',
                  title: '全局方案先行',
                  body: '跨项目通用：未获确认前不修改文件',
                  extra: { severity: 'hard', applies_to: ['planner', 'worker'] },
                },
              ],
            })),
          }),
        ),
        adjudicateDedup: vi.fn(async () => '{"action":"keep","reason":"n/a"}'),
      },
    })

    const res = await pipeline.rollupL1ToL2({
      projectId: 'proj-a',
      sourceL1Buckets: ['collaboration-preferences'],
      targetL2Bucket: 'collaboration-habits',
    })
    expect(res.status).toBe('completed')
    expect(res.appliedCount).toBe(1)
    expect(listTurnsSpy).not.toHaveBeenCalled()

    const l2Entries = store.listActiveEntries('L2', undefined, 'collaboration-habits')
    expect(l2Entries).toHaveLength(1)
    const ref = l2Entries[0]?.sourceRefs[0]
    expect(ref?.kind).toBe('l1_entry')
    if (ref?.kind === 'l1_entry') {
      expect(store.hasL1Entry(ref.project_id, ref.entry_id)).toBe(true)
    }

    // 再次 rollup 无新增 L1 条目 → noop
    const res2 = await pipeline.rollupL1ToL2({
      projectId: 'proj-a',
      sourceL1Buckets: ['collaboration-preferences'],
      targetL2Bucket: 'collaboration-habits',
    })
    expect(res2.status).toBe('noop')
    expect(res2.llmCalls).toBe(0)
  })
})
