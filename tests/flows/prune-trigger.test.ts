/**
 * ORC-PRUNE-01..04：`calibration` 单条有效性仲裁的提示词口径与自动触发
 * （docs/memory.md §7.5）。
 *
 * 回归重点：提示词要求模型输出 `invalidate`，而解析器只认 `invalidate` ——
 * 这两处曾经对不上（提示词写 `prune`），导致淘汰永远静默不生效。
 */

import { describe, expect, it, vi } from 'vitest'

import { createMemoryAgent } from '../../src/agents/memory-agent.js'
import { FileMemoryPort } from '../../src/flows/memory-port.js'
import type {
  MemoryEntry,
  MemoryMaintenancePipeline,
  SqliteMemoryStore,
} from '../../src/memory/index.js'
import type { TaskTranscriptStore } from '../../src/session/transcript.js'
import { makeFakeRuntime } from './fakes.js'

function makeEntry(entryKey: string): MemoryEntry {
  return {
    id: `mem_${entryKey}`,
    bucket: 'calibration',
    entryKey,
    title: entryKey,
    body: `${entryKey} 的正文`,
    extra: { wrong: '以为 A', right: '实际 B' },
    status: 'active',
    supersededBy: null,
    invalidatedReason: null,
    proofCount: 1,
    sourceRefs: [],
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
  }
}

describe('ORC-PRUNE-01 提示词与解析器 token 一致', () => {
  it('要求输出 invalidate，且带上桶专属问法与同桶上下文', () => {
    const runtime = makeFakeRuntime([{ text: '{"action":"keep","reason":"-"}' }])
    const agent = createMemoryAgent({ runtime, projectId: 'p1' })
    const entry = makeEntry('mem-a')
    const peer = makeEntry('mem-b')

    void agent.adjudicatePrune?.({
      mode: 'prune_adjudicate',
      scope: 'L1',
      bucket: 'calibration',
      entry,
      activeEntries: [entry, peer],
    })

    const prompt = runtime.requests[0]?.prompt ?? ''
    expect(prompt).toContain('mode=prune_adjudicate')
    // 输出契约必须是 invalidate（解析器只认它）
    expect(prompt).toContain('"invalidate"')
    expect(prompt).not.toContain('"keep" | "prune"')
    // 桶专属问法：不能退回「有没有价值」
    expect(prompt).toContain('已被后续对话推翻或细化')
    expect(prompt).not.toContain('是否还有复用价值')
    // 同桶其它条目要带上（上下文缺失会让判定退化）
    expect(prompt).toContain('mem-b')
    // 自身只作为 <entry> 出现一次，不能在 other_active_entries 里重复
    const selfLines = prompt.split('\n').filter((line) => line.startsWith('- mem-a |'))
    expect(selfLines).toHaveLength(1)
  })

  it('契约条款纪律写进提示词：久未提及/不重要都不是失效依据', () => {
    const runtime = makeFakeRuntime([{ text: '{"action":"keep"}' }])
    const agent = createMemoryAgent({ runtime, projectId: 'p1' })
    const entry = makeEntry('mem-a')
    void agent.adjudicatePrune?.({
      mode: 'prune_adjudicate',
      scope: 'L1',
      bucket: 'calibration',
      entry,
      activeEntries: [entry],
    })
    const prompt = runtime.requests[0]?.prompt ?? ''
    expect(prompt).toContain('久未被提及')
  })
})

describe('ORC-PRUNE-02 calibration 达软上限才自动触发', () => {
  function makePort(options: { calibration: MemoryEntry[]; softLimit: number }) {
    const calls: string[] = []
    const pipeline = {
      rollupL1ToL2: vi.fn(async () => ({})),
      updateL1FromTask: vi.fn(async () => ({})),
      dedupBucket: vi.fn(async () => {
        calls.push('dedup')
        return {}
      }),
      pruneBucket: vi.fn(async (input: { bucket: string }) => {
        calls.push(`prune:${input.bucket}`)
        return { status: 'noop', llmCalls: 1, invalidated: 0, kept: 1 }
      }),
      reconcileL2Orphans: vi.fn(() => 0),
    } as unknown as MemoryMaintenancePipeline

    const store = {
      listActiveEntries: (_scope: string, _projectId: string | undefined, bucket: string) =>
        bucket === 'calibration' ? options.calibration : [],
    } as unknown as SqliteMemoryStore

    const port = new FileMemoryPort({
      store,
      pipeline,
      transcript: {} as unknown as TaskTranscriptStore,
      softLimit: options.softLimit,
    })
    return { port, pipeline, calls }
  }

  it('未达上限 → 不跑 prune', async () => {
    const { port, pipeline } = makePort({ calibration: [makeEntry('a')], softLimit: 30 })
    await port.maintainAfterHandoff('p1', 't-1')
    expect(pipeline.pruneBucket).not.toHaveBeenCalled()
  })

  it('达上限 → 跑一次 prune，且只针对 calibration', async () => {
    const { port, pipeline, calls } = makePort({
      calibration: [makeEntry('a'), makeEntry('b')],
      softLimit: 2,
    })
    await port.maintainAfterHandoff('p1', 't-1')
    expect(pipeline.pruneBucket).toHaveBeenCalledTimes(1)
    expect(calls).toContain('prune:calibration')
  })

  it('prune 返回 failed 不抛错（记忆降级不中断任务）', async () => {
    const { port, pipeline } = makePort({
      calibration: [makeEntry('a'), makeEntry('b')],
      softLimit: 2,
    })
    vi.mocked(pipeline.pruneBucket).mockResolvedValueOnce({
      status: 'failed',
      llmCalls: 0,
      invalidated: 0,
      kept: 0,
      reason: 'boom',
    })
    await expect(port.maintainAfterHandoff('p1', 't-1')).resolves.toBeUndefined()
  })
})

describe('ORC-PRUNE-03 手动入口只转口，不加策略', () => {
  it('pruneBucket 原样转发 scope / bucket / maxLlmCalls', async () => {
    const pruneBucket = vi.fn(async () => ({
      status: 'noop' as const,
      llmCalls: 0,
      invalidated: 0,
      kept: 0,
    }))
    const port = new FileMemoryPort({
      store: {} as unknown as SqliteMemoryStore,
      pipeline: { pruneBucket } as unknown as MemoryMaintenancePipeline,
      transcript: {} as unknown as TaskTranscriptStore,
      enableAutoPrune: false,
    })

    await port.pruneBucket({ scope: 'L1', projectId: 'p1', bucket: 'calibration', maxLlmCalls: 3 })
    expect(pruneBucket).toHaveBeenCalledWith({
      scope: 'L1',
      projectId: 'p1',
      bucket: 'calibration',
      maxLlmCalls: 3,
    })
  })
})
