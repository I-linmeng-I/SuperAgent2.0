/**
 * rollup 的提交隔离（`docs/memory.md` §7.4）。
 *
 * 缺陷：`rollupL1ToL2` 原先是整批原子提交。只要有一条 op 被拒（例如模型给了非法
 * `extra`、撞上正文防重护栏），**整批 + 水位一起回滚**；下一轮又拿到同一批候选，
 * 模型大概率再给同一条坏 op —— 该项目的提升永久卡死。
 *
 * 现改为：整批原子优先；被拒且 op > 1 条时逐条提交，坏的丢弃并记录，其余落库，
 * 水位照常推进。代价是那条候选被计为「已消化」（不是静默丢失：`isolatedFailures` 可见），
 * 换来「一个坏候选不会卡死整个项目」。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MemoryMaintenancePipeline } from '../../src/memory/maintenance.js'
import { SqliteMemoryStore } from '../../src/memory/store.js'
import type { MemoryAgentPort } from '../../src/memory/types.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'

const T1 = '2026-11-25T01:00:00.000Z'

describe('memory/rollup 提交隔离', () => {
  let tmpDir: string
  let transcript: TaskTranscriptStore
  let store: SqliteMemoryStore

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'superagent-rollup-iso-'))
    transcript = new TaskTranscriptStore(tmpDir)
    store = new SqliteMemoryStore({ dataDir: tmpDir, transcriptReader: transcript })
  })

  afterEach(() => {
    store.closeAll()
    transcript.closeAll()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function seedTwoCalibrations(): void {
    const turn = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '两条不同的校准',
      createdAt: T1,
    })
    const ref = {
      kind: 'task_turn' as const,
      project_id: 'proj-a',
      task_id: 't_1',
      turn_seq: turn.turnSeq,
      ts: turn.createdAt,
    }
    const res = store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      caller: 'flow',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'term-alpha',
          title: '术语甲',
          body: '甲表示导出的时间窗口',
          extra: { wrong: '以为甲是文件格式', right: '甲是导出的时间窗口' },
          source_ref: ref,
        },
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'term-beta',
          title: '术语乙',
          body: '乙表示分批拉取的批大小',
          extra: { wrong: '以为乙是超时时间', right: '乙是分批拉取的批大小' },
          source_ref: ref,
        },
      ],
    })
    expect(res.accepted).toBe(true)
  }

  it('MEM-ROLLUP-ISO-01 一条坏 op 不再阻塞其余 op 与水位推进', async () => {
    seedTwoCalibrations()

    const agent: MemoryAgentPort = {
      // 候选 0 → 非法 extra（user-profile 必须有 domain/intervention）；
      // 候选 1 → 合法条目
      consolidate: vi.fn(async (input: { candidates: Array<{ factId: string }> }) =>
        JSON.stringify({
          facts: input.candidates.map((c, i) => ({
            fact_id: c.factId,
            about: `领域${i}`,
            kind: 'lasting',
            existing: [],
            adds: 'yes',
            new: [
              i === 0
                ? {
                    entry_key: 'bad-entry',
                    title: '坏条目',
                    body: '这条的 extra 不合法',
                    extra: {},
                  }
                : {
                    entry_key: 'good-entry',
                    title: '好条目',
                    body: '这条能正常落库',
                    extra: { domain: 'web', intervention: 'info' },
                  },
            ],
          })),
        }),
      ),
      adjudicateDedup: vi.fn(async () => JSON.stringify({ action: 'keep', reason: 'n/a' })),
    }
    const pipeline = new MemoryMaintenancePipeline({ store, transcriptReader: transcript, agent })

    const first = await pipeline.rollupL1ToL2({
      projectId: 'proj-a',
      sourceL1Buckets: ['calibration'],
      targetL2Bucket: 'user-profile',
    })

    expect(first.status).toBe('completed')
    expect(first.appliedCount).toBe(1)
    expect(first.isolatedFailures).toHaveLength(1)
    expect(first.isolatedFailures?.[0]?.entryKey).toBe('bad-entry')
    expect(store.listActiveEntries('L2', undefined, 'user-profile').map((e) => e.entryKey)).toEqual([
      'good-entry',
    ])

    // 水位已推进：再跑一次不再送审（否则就是「永久卡死」那个缺陷）
    const second = await pipeline.rollupL1ToL2({
      projectId: 'proj-a',
      sourceL1Buckets: ['calibration'],
      targetL2Bucket: 'user-profile',
    })
    expect(second.status).toBe('noop')
    expect(second.llmCalls).toBe(0)
  })

  it('MEM-ROLLUP-ISO-02 全部合法时仍是单次原子提交，不产生 isolatedFailures', async () => {
    seedTwoCalibrations()

    const agent: MemoryAgentPort = {
      consolidate: vi.fn(async (input: { candidates: Array<{ factId: string }> }) =>
        JSON.stringify({
          facts: input.candidates.map((c, i) => ({
            fact_id: c.factId,
            about: `领域${i}`,
            kind: 'lasting',
            existing: [],
            adds: 'yes',
            new: [
              {
                entry_key: `ok-${i}`,
                title: `画像${i}`,
                body: `画像正文${i}`,
                extra: { domain: `d${i}`, intervention: 'info' },
              },
            ],
          })),
        }),
      ),
      adjudicateDedup: vi.fn(async () => JSON.stringify({ action: 'keep', reason: 'n/a' })),
    }
    const pipeline = new MemoryMaintenancePipeline({ store, transcriptReader: transcript, agent })

    const res = await pipeline.rollupL1ToL2({
      projectId: 'proj-a',
      sourceL1Buckets: ['calibration'],
      targetL2Bucket: 'user-profile',
    })

    expect(res.status).toBe('completed')
    expect(res.appliedCount).toBe(2)
    expect(res.isolatedFailures).toBeUndefined()
  })
})
