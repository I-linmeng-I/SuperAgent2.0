/**
 * 去重的**跨调用**记忆（`docs/memory.md` §7.6「已优化」）。
 *
 * 缺陷：`keptPairs` 曾是单次调用内的局部变量。30 条桶共 435 对、`maxLlmCalls` 默认 50，
 * 每次调用只覆盖约 11%，而下次又从头问同一批前段对 —— 后段永远轮不到，
 * 「瘦身」实际只在最前面反复空转。
 *
 * 现在已问过的对按 `(scope, projectId, bucket)` 记忆，跨调用继续往后推进；
 * 合并成功后清掉涉及该两条的记录（正文变了，旧 keep 结论不再可信）。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MemoryMaintenancePipeline } from '../../src/memory/maintenance.js'
import { SqliteMemoryStore } from '../../src/memory/store.js'
import type { MemoryAgentPort, MemoryEntry } from '../../src/memory/types.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'

const T1 = '2026-11-25T01:00:00.000Z'

describe('memory/dedup 跨调用记忆', () => {
  let tmpDir: string
  let transcript: TaskTranscriptStore
  let store: SqliteMemoryStore

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'superagent-dedup-cross-'))
    transcript = new TaskTranscriptStore(tmpDir)
    store = new SqliteMemoryStore({ dataDir: tmpDir, transcriptReader: transcript })
  })

  afterEach(() => {
    store.closeAll()
    transcript.closeAll()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  /** 造 3 条互不相同、结构上也不会被「必然 keep」快路跳过的条目 */
  function seedThreeCalibrations(projectId = 'proj-a'): void {
    const turn = transcript.appendTurn(projectId, 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '三条互不相关的校准',
      createdAt: T1,
    })
    const ref = {
      kind: 'task_turn' as const,
      project_id: projectId,
      task_id: 't_1',
      turn_seq: turn.turnSeq,
      ts: turn.createdAt,
    }
    const res = store.commitBatch({
      scope: 'L1',
      project_id: projectId,
      trigger_source: 'task_lifecycle',
      caller: 'flow',
      ops: [
        { key: 'term-a', title: '术语甲', body: '甲表示导出的时间窗口' },
        { key: 'term-b', title: '术语乙', body: '乙表示分批拉取的批大小' },
        { key: 'term-c', title: '术语丙', body: '丙表示失败重试的退避间隔' },
      ].map((item) => ({
        op: 'add' as const,
        bucket: 'calibration' as const,
        entry_key: item.key,
        title: item.title,
        body: item.body,
        extra: { wrong: '旧理解', right: '新理解' },
        source_ref: ref,
      })),
    })
    expect(res.accepted).toBe(true)
  }

  function makePipeline(adjudicateDedup: MemoryAgentPort['adjudicateDedup']) {
    const agent: MemoryAgentPort = {
      consolidate: vi.fn(async () => '{"facts":[]}'),
      adjudicateDedup,
    }
    return new MemoryMaintenancePipeline({ store, transcriptReader: transcript, agent })
  }

  function askedPairs(mock: ReturnType<typeof vi.fn>): string[] {
    return (mock.mock.calls as unknown as Array<[{ left: MemoryEntry; right: MemoryEntry }]>).map(
      ([input]) => `${input.left.entryKey}::${input.right.entryKey}`,
    )
  }

  it('MEM-DDP-01 第二次调用不再重问第一次问过的对，而是继续往后推进', async () => {
    seedThreeCalibrations()
    const adjudicateDedup = vi.fn(async () => JSON.stringify({ action: 'keep', reason: '不同事' }))
    const pipeline = makePipeline(adjudicateDedup)

    const first = await pipeline.dedupBucket({
      scope: 'L1',
      projectId: 'proj-a',
      bucket: 'calibration',
      maxLlmCalls: 1,
    })
    expect(first.llmCalls).toBe(1)

    const second = await pipeline.dedupBucket({
      scope: 'L1',
      projectId: 'proj-a',
      bucket: 'calibration',
      maxLlmCalls: 1,
    })
    expect(second.llmCalls).toBe(1)

    const pairs = askedPairs(adjudicateDedup)
    expect(pairs).toHaveLength(2)
    // 关键：两次问的是**不同的**对（此前两次都会问 term-a::term-b）
    expect(pairs[0]).toBe('term-a::term-b')
    expect(pairs[1]).not.toBe(pairs[0])
  })

  it('MEM-DDP-02 覆盖完整：3 条 = 3 对，最多 3 次调用问完，之后不再空转', async () => {
    seedThreeCalibrations()
    const adjudicateDedup = vi.fn(async () => JSON.stringify({ action: 'keep', reason: '不同事' }))
    const pipeline = makePipeline(adjudicateDedup)

    for (let i = 0; i < 3; i++) {
      await pipeline.dedupBucket({
        scope: 'L1',
        projectId: 'proj-a',
        bucket: 'calibration',
        maxLlmCalls: 1,
      })
    }
    const pairs = askedPairs(adjudicateDedup)
    expect(new Set(pairs).size).toBe(3)

    // 全部问过之后再调用：一次 LLM 都不该再烧
    const idle = await pipeline.dedupBucket({
      scope: 'L1',
      projectId: 'proj-a',
      bucket: 'calibration',
      maxLlmCalls: 1,
    })
    expect(idle.llmCalls).toBe(0)
    expect(adjudicateDedup).toHaveBeenCalledTimes(3)
  })

  it('MEM-DDP-03 合并成功后清掉涉及该两条的记忆（正文变了，旧结论不再可信）', async () => {
    seedThreeCalibrations()
    const adjudicateDedup = vi.fn(async () =>
      JSON.stringify({
        action: 'merge',
        merged_title: '术语甲',
        merged_body: '甲与乙都是导出参数说明',
        reason: '语义等价',
      }),
    )
    const pipeline = makePipeline(adjudicateDedup)

    const merged = await pipeline.dedupBucket({
      scope: 'L1',
      projectId: 'proj-a',
      bucket: 'calibration',
      maxLlmCalls: 1,
    })
    expect(merged.mergesApplied).toBe(1)

    // 合并后 term-b 已失效，只剩 a 与 c 两方；记忆被清空 ⇒ 仍可再判定 a 与 c
    const after = await pipeline.dedupBucket({
      scope: 'L1',
      projectId: 'proj-a',
      bucket: 'calibration',
      maxLlmCalls: 5,
    })
    expect(after.llmCalls).toBeGreaterThan(0)
  })

  it('MEM-DDP-04 不同项目互不共享记忆（各自从第一对开始）', async () => {
    seedThreeCalibrations('proj-a')
    seedThreeCalibrations('proj-b')
    const adjudicateDedup = vi.fn(async () => JSON.stringify({ action: 'keep', reason: '不同事' }))
    const pipeline = makePipeline(adjudicateDedup)

    await pipeline.dedupBucket({
      scope: 'L1',
      projectId: 'proj-a',
      bucket: 'calibration',
      maxLlmCalls: 2,
    })
    await pipeline.dedupBucket({
      scope: 'L1',
      projectId: 'proj-b',
      bucket: 'calibration',
      maxLlmCalls: 2,
    })

    const pairs = askedPairs(adjudicateDedup)
    // proj-a 先问 term-a::term-b；proj-b 的记忆独立，也应从 term-a::term-b 开始
    expect(pairs).toHaveLength(4)
    expect(pairs[0]).toBe('term-a::term-b')
    expect(pairs[2]).toBe('term-a::term-b')
  })
})
