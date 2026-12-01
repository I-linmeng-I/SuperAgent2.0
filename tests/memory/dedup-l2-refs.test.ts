/**
 * L2 去重的存量引用（`docs/memory.md` §8.7 双份消除的副作用）。
 *
 * 缺陷：`collaboration-preferences` → `collaboration-habits` 提升后，L1 源条目被
 * 标 `promoted to L2` 并硬删，于是 L2 条目的每个 `l1_entry` 引用都「不存在或非 active」。
 * `verifyExternalSourceRefs` 会因此整批拒绝 `merge`，**该桶的去重合并永远生效不了**。
 *
 * 修法：维护性合并搬运的是**存量**引用（写时就验过），提交时带
 * `trustStoredL1Refs: true`，不再重验。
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

describe('memory/dedup L2 存量引用', () => {
  let tmpDir: string
  let transcript: TaskTranscriptStore
  let store: SqliteMemoryStore

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'superagent-dedup-l2-'))
    transcript = new TaskTranscriptStore(tmpDir)
    store = new SqliteMemoryStore({ dataDir: tmpDir, transcriptReader: transcript })
  })

  afterEach(() => {
    store.closeAll()
    transcript.closeAll()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  function seedTwoPreferences(): void {
    const turn = transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '两条不同的协作偏好',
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
          bucket: 'collaboration-preferences',
          entry_key: 'reply-short',
          title: '回复尽量简短',
          body: '回复保持简短，不要长篇大论',
          extra: { severity: 'soft', applies_to: ['planner'] },
          source_ref: ref,
        },
        {
          op: 'add',
          bucket: 'collaboration-preferences',
          entry_key: 'comment-chinese',
          title: '注释一律用中文',
          body: '代码注释一律使用中文书写',
          extra: { severity: 'soft', applies_to: ['planner'] },
          source_ref: ref,
        },
      ],
    })
    expect(res.accepted).toBe(true)
  }

  function makePipeline(adjudicateDedup: MemoryAgentPort['adjudicateDedup']) {
    const agent: MemoryAgentPort = {
      // 两条候选各提升为一条 L2 习惯（标题/正文差异明显，不触发近似标题护栏）
      consolidate: vi.fn(async (input: { candidates: Array<{ factId: string }> }) =>
        JSON.stringify({
          facts: input.candidates.map((c, i) => ({
            fact_id: c.factId,
            about: `习惯${i}`,
            kind: 'lasting',
            existing: [],
            adds: 'yes',
            new: [
              {
                entry_key: i === 0 ? 'reply-short' : 'comment-chinese',
                title: i === 0 ? '答复精炼' : '注释语言',
                body: i === 0 ? '答复保持简短精炼' : '代码注释使用中文撰写',
                extra: { severity: 'soft', applies_to: ['planner'] },
              },
            ],
          })),
        }),
      ),
      adjudicateDedup,
    }
    return new MemoryMaintenancePipeline({ store, transcriptReader: transcript, agent })
  }

  it('MEM-L2REF-01 提升导致 L1 源条目失效后，L2 去重仍能合并', async () => {
    seedTwoPreferences()
    const pipeline = makePipeline(vi.fn(async () =>
      JSON.stringify({
        action: 'merge',
        merged_title: '回复简短且注释中文',
        merged_body: '回复保持简短，注释使用中文',
        reason: '语义近似',
      }),
    ))

    const rollup = await pipeline.rollupL1ToL2({
      projectId: 'proj-a',
      sourceL1Buckets: ['collaboration-preferences'],
      targetL2Bucket: 'collaboration-habits',
    })
    expect(rollup.status).toBe('completed')
    expect(rollup.l1Invalidated).toBe(2)

    // 前提确认：L1 源条目已按设计失效（这就是问题来源）
    const l1 = store.listEntries('L1', { projectId: 'proj-a', bucket: 'collaboration-preferences' })
    expect(l1.every((e) => e.status === 'invalidated')).toBe(true)

    const dedup = await pipeline.dedupBucket({
      scope: 'L2',
      bucket: 'collaboration-habits',
      maxLlmCalls: 5,
    })
    expect(dedup.status).toBe('completed')
    expect(dedup.mergesApplied).toBe(1)
    expect(store.listActiveEntries('L2', undefined, 'collaboration-habits')).toHaveLength(1)
  })

  it('MEM-L2REF-02 新写入仍然强校验 L1 引用（不是无条件放开）', async () => {
    seedTwoPreferences()
    const l1 = store.listActiveEntries('L1', 'proj-a', 'collaboration-preferences')[0]!

    // 直接写 L2 但引用一条不存在的 L1 条目：必须被拒
    const res = store.commitBatch({
      scope: 'L2',
      trigger_source: 'manual',
      caller: 'manual',
      ops: [
        {
          op: 'add',
          bucket: 'collaboration-habits',
          entry_key: 'bogus',
          title: '伪造引用',
          body: '这条引用了不存在的顶层记忆',
          extra: { severity: 'soft', applies_to: ['planner'] },
          source_ref: { kind: 'l1_entry', project_id: 'proj-a', entry_id: 'mem_does_not_exist' },
        },
      ],
    })
    expect(res.accepted).toBe(false)

    // 引用现存但非 active 的条目：默认也要拒
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'manual',
      caller: 'manual',
      ops: [
        { op: 'invalidate', bucket: 'collaboration-preferences', entry_key: l1.entryKey, reason: '测试' },
      ],
    })
    const res2 = store.commitBatch({
      scope: 'L2',
      trigger_source: 'manual',
      caller: 'manual',
      ops: [
        {
          op: 'add',
          bucket: 'collaboration-habits',
          entry_key: 'dead-ref',
          title: '引用已失效条目',
          body: '这条引用了一条已失效的顶层记忆',
          extra: { severity: 'soft', applies_to: ['planner'] },
          source_ref: { kind: 'l1_entry', project_id: 'proj-a', entry_id: l1.id },
        },
      ],
    })
    expect(res2.accepted).toBe(false)
  })
})
