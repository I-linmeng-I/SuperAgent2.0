import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  capAddsPerCall,
  MemoryMaintenancePipeline,
  PROMOTION_INVALIDATION_PREFIX,
} from '../../src/memory/maintenance.js'
import { SqliteMemoryStore } from '../../src/memory/store.js'
import type { MemoryAgentPort, MemoryEntry, MemoryOp } from '../../src/memory/types.js'
import { translateVerdictsToOps } from '../../src/memory/verdict.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'

/**
 * 2026-11-26 定稿策略的回归：
 * - 每轮 add 预算（默认 5）
 * - workflow 每次 handoff 对账重建（不再要求 manual 触发）
 * - L2 契约/画像桶：用户来源不限，worker 来源超 N（默认 10）淘汰
 * - origin 从 speakerRole 继承
 * - 仅 calibration 可 prune（project-position 豁免）；workflow 与契约/画像桶拒绝
 * - D2：抄写核对失败不再整条丢弃（仅 turns 改为硬拒）
 */
describe('memory/maintenance-policy (预算 / 来源 / 上界 / pruning)', () => {
  let tmpDir: string
  let transcript: TaskTranscriptStore
  let store: SqliteMemoryStore

  const T1 = '2026-11-25T01:00:00.000Z'
  const T2 = '2026-11-25T02:00:00.000Z'

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'superagent-mem-policy-'))
    transcript = new TaskTranscriptStore(tmpDir)
    store = new SqliteMemoryStore({ dataDir: tmpDir, transcriptReader: transcript })
  })

  afterEach(() => {
    store.closeAll()
    transcript.closeAll()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  /** 一轮一条候选事实：按输入 candidates 逐个产出，保证 fact_id 全部命中 */
  function factsForCandidates(input: { candidates: Array<{ factId: string }> }): string {
    return JSON.stringify({
      facts: input.candidates.map((c, i) => ({
        fact_id: c.factId,
        about: `主体${i + 1}`,
        kind: 'lasting',
        existing: [],
        adds: 'yes',
        new: [
          {
            entry_key: `key-${c.factId.toLowerCase()}`,
            title: `标题${c.factId}`,
            body: `正文-${c.factId}`,
            extra: { wrong: 'a', right: 'b' },
          },
        ],
      })),
    })
  }

  /** 同上，但产出 collaboration-* 合法的 extra（标题互不相似，避免触发同义标题护栏） */
  function habitFactsForCandidates(
    input: { candidates: Array<{ factId: string }> },
    prefix: string,
  ): string {
    const titles = ['注释一律中文', '先给方案再动手', '不确定就问我', '不要过度设计', '回复要简短']
    return JSON.stringify({
      facts: input.candidates.map((c, i) => ({
        fact_id: c.factId,
        about: `主体${i + 1}`,
        kind: 'lasting',
        existing: [],
        adds: 'yes',
        new: [
          {
            entry_key: `${prefix}-${i + 1}`,
            title: titles[i % titles.length]!,
            body: `${prefix}正文-${i + 1}`,
            extra: { severity: 'hard', applies_to: ['worker'] },
          },
        ],
      })),
    })
  }

  function makePipeline(overrides: Partial<MemoryAgentPort> = {}, opts: {
    maxAddsPerCall?: number
    l2WorkerEntryLimit?: number
  } = {}): MemoryMaintenancePipeline {
    const agent: MemoryAgentPort = {
      consolidate: vi.fn(async () => '{"facts":[]}'),
      adjudicateDedup: vi.fn(async () => '{"action":"keep","reason":"n/a"}'),
      ...overrides,
    }
    return new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent,
      ...opts,
    })
  }

  it('MEM-POL-01: capAddsPerCall 只截断 add，不动 merge/supersede/invalidate', () => {
    const ops: MemoryOp[] = [
      { op: 'add', bucket: 'calibration', entry_key: 'a1', title: 't', body: 'b', extra: {}, source_ref: { kind: 'task_turn', project_id: 'p', task_id: 't', turn_seq: 1, ts: T1 } },
      { op: 'merge', bucket: 'calibration', entry_key: 'm1', body: 'b', source_ref: { kind: 'task_turn', project_id: 'p', task_id: 't', turn_seq: 1, ts: T1 } },
      { op: 'add', bucket: 'calibration', entry_key: 'a2', title: 't', body: 'b', extra: {}, source_ref: { kind: 'task_turn', project_id: 'p', task_id: 't', turn_seq: 1, ts: T1 } },
      { op: 'invalidate', bucket: 'calibration', entry_key: 'i1', reason: 'r' },
      { op: 'add', bucket: 'calibration', entry_key: 'a3', title: 't', body: 'b', extra: {}, source_ref: { kind: 'task_turn', project_id: 'p', task_id: 't', turn_seq: 1, ts: T1 } },
    ]
    const capped = capAddsPerCall(ops, 2)
    expect(capped.ops.map((o) => o.op)).toEqual(['add', 'merge', 'add', 'invalidate'])
    expect(capped.droppedAdds).toBe(1)
  })

  it('MEM-POL-02: 每轮 add 预算默认 5，超出部分计入 droppedCount', async () => {
    for (let i = 1; i <= 7; i++) {
      transcript.appendTurn('proj-a', 't_1', {
        sessionId: 's1',
        speakerRole: 'user',
        content: `第${i}件事`,
        createdAt: `2026-11-25T0${i}:00:00.000Z`,
      })
    }
    const pipeline = makePipeline({
      consolidate: vi.fn(async (input: { candidates: Array<{ factId: string }> }) =>
        factsForCandidates(input),
      ),
    })

    const r = await pipeline.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'calibration',
    })
    expect(r.status).toBe('completed')
    expect(r.appliedCount).toBe(5)
    expect(r.droppedCount).toBe(2)
    expect(store.listActiveEntries('L1', 'proj-a', 'calibration')).toHaveLength(5)
  })

  it('MEM-POL-03: 显式 maxAdds 覆盖默认预算', async () => {
    for (let i = 1; i <= 3; i++) {
      transcript.appendTurn('proj-a', 't_1', {
        sessionId: 's1',
        speakerRole: 'user',
        content: `第${i}件事`,
        createdAt: `2026-11-25T0${i}:00:00.000Z`,
      })
    }
    const pipeline = makePipeline({
      consolidate: vi.fn(async (input: { candidates: Array<{ factId: string }> }) =>
        factsForCandidates(input),
      ),
    })
    const r = await pipeline.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'calibration',
      maxAdds: 1,
    })
    expect(r.appliedCount).toBe(1)
    expect(r.droppedCount).toBe(2)
  })

  it('MEM-POL-04: workflow 桶参与每次 handoff 的对账重建（不再要求 manual）', async () => {
    const pipeline = makePipeline()
    const allowed = await pipeline.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'workflow',
    })
    // 入口不再拒绝；无新轮次 → noop，且不烧 LLM
    expect(allowed.status).toBe('noop')
    expect(allowed.llmCalls).toBe(0)
  })

  it('MEM-POL-05: origin 从 speakerRole 继承（worker 轮次产出 worker 条目）', async () => {
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'worker',
      workerName: 'writer',
      content: '我已完成，测试都过了',
      createdAt: T1,
    })
    const pipeline = makePipeline({
      consolidate: vi.fn(async () =>
        JSON.stringify({
          facts: [
            {
              fact_id: 'F1',
              about: '测试状态',
              kind: 'lasting',
              existing: [],
              adds: 'yes',
              new: [
                {
                  entry_key: 'worker-claim',
                  title: '工人自述',
                  body: '工人自称测试已过',
                  extra: { wrong: 'a', right: 'b' },
                },
              ],
            },
          ],
        }),
      ),
    })

    const r = await pipeline.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'calibration',
    })
    expect(r.appliedCount).toBe(1)
    const entry = store.listActiveEntries('L1', 'proj-a', 'calibration')[0]
    expect(entry?.origin).toBe('worker')
  })

  it('MEM-POL-06: L2 上界只淘汰 worker 来源，用户来源永不淘汰', () => {
    // L2 的 source_ref 必须指向真实存在且 active 的 L1 条目
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '证据轮次',
      createdAt: T1,
    })
    const seedCommit = store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'manual',
      caller: 'manual',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'evidence',
          title: '证据',
          body: '证据正文',
          extra: { wrong: 'a', right: 'b' },
          source_ref: {
            kind: 'task_turn',
            project_id: 'proj-a',
            task_id: 't_1',
            turn_seq: 1,
            ts: T1,
          },
        },
      ],
    })
    expect(seedCommit.accepted).toBe(true)
    const evId = store.listActiveEntries('L1', 'proj-a', 'calibration')[0]?.id
    expect(evId).toBeDefined()
    const l1Ref = {
      kind: 'l1_entry' as const,
      project_id: 'proj-a',
      entry_id: evId!,
    }
    // 先造 3 条用户来源（标题语义互不相近，避免触发同义标题护栏）
    const userTitles = ['回复必须用中文', '先给方案再动手', '不确定就问我']
    for (let i = 1; i <= 3; i++) {
      const res = store.commitBatch({
        scope: 'L2',
        trigger_source: 'manual',
        caller: 'manual',
        ops: [
          {
            op: 'add',
            bucket: 'collaboration-habits',
            entry_key: `user-${i}`,
            title: userTitles[i - 1]!,
            body: `用户正文-${i}`,
            extra: { severity: 'soft', applies_to: ['planner'] },
            source_ref: l1Ref,
            origin: 'user',
          },
        ],
      })
      expect(res.accepted).toBe(true)
    }

    // 再造 15 条 worker 来源（proofCount 只有 1，severity 混合）
    const workerTitles = [
      '接口返回统一包装', '日志带请求号', '禁止跨层调用', '配置走环境变量', '异常统一兜底',
      '禁止吞异常', '表名用复数', '分页参数统一', '缓存加过期时间', '禁止内联 SQL',
      '测试覆盖主路径', '提交信息写动机', '分支命名带任务号', '发布前打标签', '回滚预案必须写',
    ]
    for (let i = 1; i <= 15; i++) {
      const res = store.commitBatch({
        scope: 'L2',
        trigger_source: 'manual',
        caller: 'manual',
        ops: [
          {
            op: 'add',
            bucket: 'collaboration-habits',
            entry_key: `worker-${i}`,
            title: workerTitles[i - 1]!,
            body: `工人正文-${i}`,
            extra: {
              severity: i === 15 ? 'hard' : 'soft',
              applies_to: ['worker'],
            },
            source_ref: l1Ref,
            origin: 'worker',
          },
        ],
      })
      expect(res.accepted).toBe(true)
    }

    const result = store.enforceWorkerBound({
      scope: 'L2',
      bucket: 'collaboration-habits',
      limit: 10,
    })
    expect(result.purged).toBe(5)

    const actives = store.listActiveEntries('L2', undefined, 'collaboration-habits')
    expect(actives.filter((e) => e.origin === 'user')).toHaveLength(3)
    expect(actives.filter((e) => e.origin === 'worker')).toHaveLength(10)
    // hard 优先保留
    expect(actives.some((e) => e.entryKey === 'worker-15')).toBe(true)
    // 最早的被淘汰
    expect(actives.some((e) => e.entryKey === 'worker-1')).toBe(false)
  })

  it('MEM-POL-07: prune 只允许 calibration/workflow，契约画像桶显式拒绝', async () => {
    const adjudicatePrune = vi.fn(async () => '{"action":"kind of"}')
    const pipeline = makePipeline({ adjudicatePrune })

    const rejected = await pipeline.pruneBucket({
      scope: 'L2',
      bucket: 'collaboration-habits',
    })
    expect(rejected.status).toBe('failed')
    expect(rejected.reason).toContain('contract/profile')
    expect(adjudicatePrune).not.toHaveBeenCalled()

    const unsupported = await pipeline.pruneBucket({ scope: 'L1', projectId: 'p', bucket: 'calibration' })
    expect(unsupported.status).toBe('noop')
  })

  it('MEM-POL-08: prune 端口缺失时显式失败，不静默 noop', async () => {
    const pipeline = makePipeline()
    const res = await pipeline.pruneBucket({
      scope: 'L1',
      projectId: 'proj-a',
      bucket: 'calibration',
    })
    expect(res.status).toBe('failed')
    expect(res.reason).toContain('adjudicatePrune')
  })

  it('MEM-POL-09: prune 判定 invalidate 的条目被失效', async () => {
    for (let i = 1; i <= 2; i++) {
      transcript.appendTurn('proj-a', 't_1', {
        sessionId: 's1',
        speakerRole: 'user',
        content: `第${i}件事`,
        createdAt: `2026-11-25T0${i}:00:00.000Z`,
      })
    }
    const seed = makePipeline({
      consolidate: vi.fn(async (input: { candidates: Array<{ factId: string }> }) =>
        factsForCandidates(input),
      ),
    })
    await seed.updateL1FromTask({ projectId: 'proj-a', taskId: 't_1', bucket: 'calibration' })
    expect(store.listActiveEntries('L1', 'proj-a', 'calibration')).toHaveLength(2)

    const prunePipeline = makePipeline({
      adjudicatePrune: vi.fn(async () =>
        JSON.stringify({ action: 'invalidate', reason: '已被后续事实推翻' }),
      ),
    })
    const res = await prunePipeline.pruneBucket({
      scope: 'L1',
      projectId: 'proj-a',
      bucket: 'calibration',
    })
    expect(res.status).toBe('completed')
    expect(res.invalidated).toBe(2)
  })

  it('MEM-POL-15: prune 跳过 calibration.project-position（项目定位无过期态）', async () => {
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '这个项目先走 Copilot，不做 DSH',
      createdAt: T1,
    })
    const seeded = store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'bootstrap',
      caller: 'flow',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'project-position',
          title: '项目定位',
          body: 'v0 走 Copilot，DSH 留作第二条实现',
          extra: { wrong: '项目定位尚未成文', right: 'v0 走 Copilot' },
          source_ref: {
            kind: 'task_turn',
            project_id: 'proj-a',
            task_id: 't_1',
            turn_seq: 1,
            ts: T1,
          },
        },
      ],
    })
    if (!seeded.accepted) throw new Error(`seed rejected: ${seeded.reason}`)

    const adjudicatePrune = vi.fn(async () =>
      JSON.stringify({ action: 'invalidate', reason: '久未提及' }),
    )
    const pipeline = makePipeline({ adjudicatePrune })
    const res = await pipeline.pruneBucket({
      scope: 'L1',
      projectId: 'proj-a',
      bucket: 'calibration',
    })
    expect(res.status).toBe('noop')
    expect(adjudicatePrune).not.toHaveBeenCalled()
    expect(store.listActiveEntries('L1', 'proj-a', 'calibration')).toHaveLength(1)
  })

  it('MEM-POL-16: workflow 桶不再支持单条 prune（删除随对账重建发生）', async () => {
    const adjudicatePrune = vi.fn(async () => JSON.stringify({ action: 'keep' }))
    const pipeline = makePipeline({ adjudicatePrune })
    const res = await pipeline.pruneBucket({
      scope: 'L1',
      projectId: 'proj-a',
      bucket: 'workflow',
    })
    expect(res.status).toBe('failed')
    expect(res.reason).toContain('rebuilt atomically')
    expect(adjudicatePrune).not.toHaveBeenCalled()
  })

  it('MEM-POL-11: dedup 对结构化必然 keep 的对不调 LLM（user-profile 跨 domain）', async () => {
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '证据轮次',
      createdAt: T1,
    })
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'manual',
      caller: 'manual',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'ev',
          title: '证据',
          body: '证据正文',
          extra: { wrong: 'a', right: 'b' },
          source_ref: { kind: 'task_turn', project_id: 'proj-a', task_id: 't_1', turn_seq: 1, ts: T1 },
        },
      ],
    })
    const evId = store.listActiveEntries('L1', 'proj-a', 'calibration')[0]?.id
    const l1Ref = { kind: 'l1_entry' as const, project_id: 'proj-a', entry_id: evId! }

    for (const [key, domain] of [
      ['git-pref', 'git'],
      ['ui-pref', 'ui'],
    ] as const) {
      expect(
        store.commitBatch({
          scope: 'L2',
          trigger_source: 'manual',
          caller: 'manual',
          ops: [
            {
              op: 'add',
              bucket: 'user-profile',
              entry_key: key,
              title: `偏好-${domain}`,
              body: `用户偏好-${domain}`,
              extra: { domain, intervention: 'info' },
              source_ref: l1Ref,
            },
          ],
        }).accepted,
      ).toBe(true)
    }

    const adjudicateDedup = vi.fn(async () => '{"action":"merge","merged_body":"x","reason":"r"}')
    const pipeline = makePipeline({ adjudicateDedup })
    const res = await pipeline.dedupBucket({ scope: 'L2', bucket: 'user-profile' })
    expect(adjudicateDedup).not.toHaveBeenCalled()
    expect(res.mergesApplied).toBe(0)
  })

  it('MEM-POL-10 (D2): 多主题轮次的抄写不严格不再整条丢弃（仅 changes/ends 硬拒）', () => {
    const active: MemoryEntry[] = [
      {
        id: 'mem_1',
        bucket: 'calibration',
        entryKey: 'existing-key',
        title: '旧标题',
        body: '旧正文内容',
        extra: { wrong: 'a', right: 'b' },
        status: 'active',
        supersededByKey: null,
        invalidatedReason: null,
        proofCount: 1,
        sourceRefs: [],
        origin: 'user',
        createdAt: T1,
        updatedAt: T1,
      },
    ]
    const candidates = [
      {
        factId: 'F1',
        text: '多主题',
        ts: T2,
        sourceRef: { kind: 'task_turn' as const, project_id: 'p', task_id: 't', turn_seq: 1, ts: T2 },
      },
    ]

    // repeats：抄写不严格 → 软告警，但仍合并证据
    const repeats = translateVerdictsToOps({
      bucket: 'calibration',
      activeEntries: active,
      candidates,
      payload: {
        facts: [
          {
            fact_id: 'F1',
            about: '另一个主题',
            kind: 'lasting',
            existing: [
              { entry_key: 'existing-key', existing_about: '完全对不上的主语', effect: 'repeats' },
            ],
            adds: 'no',
            new: [],
          },
        ],
      },
    })
    expect(repeats.ops).toHaveLength(1)
    expect(repeats.ops[0]?.op).toBe('merge')
    expect(repeats.dropped).toHaveLength(0)
    expect(repeats.softWarnings).toHaveLength(1)

    // changes：抄写不严格 → 仍然硬拒（会改正文，风险更高）
    const changes = translateVerdictsToOps({
      bucket: 'calibration',
      activeEntries: active,
      candidates,
      payload: {
        facts: [
          {
            fact_id: 'F1',
            about: '另一个主题',
            kind: 'lasting',
            existing: [
              {
                entry_key: 'existing-key',
                existing_about: '完全对不上的主语',
                effect: 'changes',
                merged_body: '新正文',
              },
            ],
            adds: 'no',
            new: [],
          },
        ],
      },
    })
    expect(changes.ops).toHaveLength(0)
    expect(changes.dropped).toHaveLength(1)
  })

  it('MEM-POL-12: L2 提升成功后失效 L1 源条目，消除双份；reconcile 不误杀', async () => {
    // 造 2 条 L1 项目习惯
    for (let i = 1; i <= 2; i++) {
      transcript.appendTurn('proj-a', 't_1', {
        sessionId: 's1',
        speakerRole: 'user',
        content: `第${i}件事`,
        createdAt: `2026-11-25T0${i}:00:00.000Z`,
      })
    }
    const seed = makePipeline({
      consolidate: vi.fn(async (input: { candidates: Array<{ factId: string }> }) =>
        habitFactsForCandidates(input, 'local'),
      ),
    })
    await seed.updateL1FromTask({ projectId: 'proj-a', taskId: 't_1', bucket: 'collaboration-preferences' })
    const seeded = store.listActiveEntries('L1', 'proj-a', 'collaboration-preferences')
    expect(seeded).toHaveLength(2)

    // rollup：每条候选提升为一条 L2 习惯
    const rollupPipeline = makePipeline({
      consolidate: vi.fn(async (input: { candidates: Array<{ factId: string }> }) =>
        JSON.stringify({
          facts: input.candidates.map((c, i) => ({
            fact_id: c.factId,
            about: `主体${i + 1}`,
            kind: 'lasting',
            existing: [],
            adds: 'yes',
            new: [
              {
                entry_key: `global-${i + 1}`,
                title: ['注释一律中文','先给方案再动手','不确定就问我'][i % 3]! + '-全局',
                body: `全局正文-${i + 1}`,
                extra: { severity: 'hard', applies_to: ['worker'] },
              },
            ],
          })),
        }),
      ),
    })

    const r = await rollupPipeline.rollupL1ToL2({
      projectId: 'proj-a',
      sourceL1Buckets: ['collaboration-preferences'],
      targetL2Bucket: 'collaboration-habits',
    })
    expect(r.status).toBe('completed')
    expect(r.l1Invalidated).toBe(2)

    // L1 已清空（双份消除），L2 有 2 条
    expect(store.listActiveEntries('L1', 'proj-a', 'collaboration-preferences')).toHaveLength(0)
    expect(store.listActiveEntries('L2', undefined, 'collaboration-habits')).toHaveLength(2)

    // 被提升而失效的条目带 promotion 标记
    const all = store.listEntries('L1', { projectId: 'proj-a', bucket: 'collaboration-preferences' })
    expect(all.every((e) => e.status === 'invalidated')).toBe(true)
    expect(all.every((e) => (e.invalidatedReason ?? '').startsWith('promoted to L2'))).toBe(true)

    // reconcile 不得把刚提升的 L2 条目当孤儿杀掉
    const rec = rollupPipeline.reconcileL2Orphans()
    expect(rec.invalidated).toBe(0)
    expect(store.listActiveEntries('L2', undefined, 'collaboration-habits')).toHaveLength(2)
  })

  it('MEM-POL-12b: calibration 提升到 user-profile 不失效 L1 源（读者集合未被覆盖）', async () => {
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '这个仓库改为做网页版 X',
      createdAt: T1,
    })
    const seeded = store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      caller: 'flow',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'project-position',
          title: '项目定位',
          body: '做网页版 X',
          extra: { wrong: '未知', right: '做网页版 X' },
          source_ref: {
            kind: 'task_turn',
            project_id: 'proj-a',
            task_id: 't_1',
            turn_seq: 1,
            ts: T1,
          },
        },
      ],
    })
    expect(seeded.accepted).toBe(true)

    const rollupPipeline = makePipeline({
      consolidate: vi.fn(async (input: { candidates: Array<{ factId: string }> }) =>
        JSON.stringify({
          facts: input.candidates.map((c) => ({
            fact_id: c.factId,
            about: '项目领域',
            kind: 'lasting',
            existing: [],
            adds: 'yes',
            new: [
              {
                entry_key: 'web-project',
                title: '领域：网页',
                body: '用户在做网页版项目',
                extra: { domain: 'web', intervention: 'info' },
              },
            ],
          })),
        }),
      ),
    })

    const r = await rollupPipeline.rollupL1ToL2({
      projectId: 'proj-a',
      sourceL1Buckets: ['calibration'],
      targetL2Bucket: 'user-profile',
    })
    expect(r.status).toBe('completed')
    expect(store.listActiveEntries('L2', undefined, 'user-profile')).toHaveLength(1)

    // 关键：calibration 是 router/worker 也读的桶，user-profile 只有 planner 读；
    // 读者集合不被覆盖 ⇒ L1 源条目必须保持 active，否则项目会被打回初始化闸门。
    expect(r.l1Invalidated).toBe(0)
    expect(store.listActiveEntries('L1', 'proj-a', 'calibration')).toHaveLength(1)
  })

  it('MEM-POL-12c: L1 源被硬删后，op_log 判定「提升后清理」与「真废弃」', async () => {
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '先给方案再动手',
      createdAt: T1,
    })
    const ref = {
      kind: 'task_turn' as const,
      project_id: 'proj-a',
      task_id: 't_1',
      turn_seq: 1,
      ts: T1,
    }

    /** 造一对 L1(prefs) → L2(habits)，返回 L1 的 entry_key */
    const seedPair = (key: string, title: string, body: string): void => {
      const l1 = store.commitBatch({
        scope: 'L1',
        project_id: 'proj-a',
        trigger_source: 'task_lifecycle',
        caller: 'flow',
        ops: [
          {
            op: 'add',
            bucket: 'collaboration-preferences',
            entry_key: key,
            title,
            body,
            extra: { severity: 'hard', applies_to: ['planner'] },
            source_ref: ref,
          },
        ],
      })
      expect(l1.accepted).toBe(true)
      const entryId = store
        .listActiveEntries('L1', 'proj-a', 'collaboration-preferences')
        .find((e) => e.entryKey === key)!.id
      const l2 = store.commitBatch({
        scope: 'L2',
        trigger_source: 'l2_rollup',
        caller: 'memory_agent',
        ops: [
          {
            op: 'add',
            bucket: 'collaboration-habits',
            entry_key: key,
            title,
            body,
            extra: { severity: 'hard', applies_to: ['planner'] },
            source_ref: { kind: 'l1_entry', project_id: 'proj-a', entry_id: entryId },
          },
        ],
      })
      expect(l2.accepted).toBe(true)
    }

    // A：提升后失效 + 硬删 → 仍算活着，不杀 L2
    seedPair('promoted-one', '方案先确认', '未获确认前不改文件')
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'l2_rollup',
      caller: 'memory_agent',
      ops: [
        {
          op: 'invalidate',
          bucket: 'collaboration-preferences',
          entry_key: 'promoted-one',
          reason: `${PROMOTION_INVALIDATION_PREFIX}(survives in L2)`,
        },
      ],
    })
    store.purgeInactive('L1', { projectId: 'proj-a', bucket: 'collaboration-preferences' })
    expect(store.listEntries('L1', { projectId: 'proj-a' })).toHaveLength(0)

    const recA = makePipeline().reconcileL2Orphans()
    expect(recA.invalidated).toBe(0)
    expect(store.listActiveEntries('L2', undefined, 'collaboration-habits')).toHaveLength(1)

    // B：真废弃 + 硬删 → 证据已死，L2 必须被失效（此前这一步会被保守跳过）
    seedPair('abandoned-one', '导出格式统一为 JSON', '所有导出都必须是 JSON 对象，不要 CSV')
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_close',
      caller: 'flow',
      ops: [
        {
          op: 'invalidate',
          bucket: 'collaboration-preferences',
          entry_key: 'abandoned-one',
          reason: '用户明确废弃',
        },
      ],
    })
    store.purgeInactive('L1', { projectId: 'proj-a', bucket: 'collaboration-preferences' })

    const recB = makePipeline().reconcileL2Orphans()
    expect(recB.invalidated).toBe(1)
    const remaining = store.listActiveEntries('L2', undefined, 'collaboration-habits')
    expect(remaining.map((e) => e.entryKey)).toEqual(['promoted-one'])
  })

  it('MEM-POL-15: L2 提升的任务指令要求逐条判断「是否跨项目通用」', async () => {
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '先给方案再动手',
      createdAt: T1,
    })
    store.commitBatch({
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      caller: 'flow',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'plan-first',
          title: '方案先行',
          body: '用户要求先给方案',
          extra: { wrong: '直接动手', right: '先给方案' },
          source_ref: {
            kind: 'task_turn',
            project_id: 'proj-a',
            task_id: 't_1',
            turn_seq: 1,
            ts: T1,
          },
        },
      ],
    })

    const notes: string[] = []
    const pipeline = makePipeline({
      consolidate: vi.fn(async (input: { scope: string; taskNote?: string }) => {
        if (input.scope === 'L2') notes.push(input.taskNote ?? '')
        return '{"facts":[]}'
      }),
    })
    await pipeline.rollupL1ToL2({
      projectId: 'proj-a',
      sourceL1Buckets: ['calibration'],
      targetL2Bucket: 'user-profile',
    })

    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain('跨项目通用')
    expect(notes[0]).toContain('不要要求它已经在两个以上项目里出现过')
  })

  it('MEM-POL-13: L1 条目真被废弃时 reconcile 仍会失效对应 L2 条目', async () => {
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '一件事',
      createdAt: T1,
    })
    const seed = makePipeline({
      consolidate: vi.fn(async (input: { candidates: Array<{ factId: string }> }) =>
        habitFactsForCandidates(input, 'local'),
      ),
    })
    await seed.updateL1FromTask({ projectId: 'proj-a', taskId: 't_1', bucket: 'collaboration-preferences' })

    const rollupPipeline = makePipeline({
      consolidate: vi.fn(async (input: { candidates: Array<{ factId: string }> }) =>
        JSON.stringify({
          facts: input.candidates.map((c, i) => ({
            fact_id: c.factId,
            about: `主体${i + 1}`,
            kind: 'lasting',
            existing: [],
            adds: 'yes',
            new: [
              {
                entry_key: `global-${i + 1}`,
                title: ['注释一律中文','先给方案再动手','不确定就问我'][i % 3]! + '-全局',
                body: `全局正文-${i + 1}`,
                extra: { severity: 'hard', applies_to: ['worker'] },
              },
            ],
          })),
        }),
      ),
    })
    await rollupPipeline.rollupL1ToL2({
      projectId: 'proj-a',
      sourceL1Buckets: ['collaboration-preferences'],
      targetL2Bucket: 'collaboration-habits',
    })
    expect(store.listActiveEntries('L2', undefined, 'collaboration-habits')).toHaveLength(1)

    // 用「非提升」原因重新造一条 L1 并让它成为唯一证据：模拟用户真的废弃
    const l2 = store.listActiveEntries('L2', undefined, 'collaboration-habits')[0]!
    const prevL1Id = (l2.sourceRefs[0] as { entry_id: string }).entry_id

    // 把该 L1 条目的失效原因改成「用户废弃」
    const db = store.openDb('L1', 'proj-a')
    db.prepare(`UPDATE memory_entries SET invalidated_reason = ? WHERE id = ?`).run(
      '用户明确废弃',
      prevL1Id,
    )

    const rec = rollupPipeline.reconcileL2Orphans()
    expect(rec.invalidated).toBe(1)
    expect(store.listActiveEntries('L2', undefined, 'collaboration-habits')).toHaveLength(0)
  })

  it('MEM-POL-14: collaboration-* 的 applies_to 收窄为 planner/worker，router 被剔除', async () => {
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '先给方案再动手，不确定就问我',
      createdAt: T1,
    })
    const pipeline = makePipeline({
      consolidate: vi.fn(async () =>
        JSON.stringify({
          facts: [
            {
              fact_id: 'F1',
              about: '协作方式',
              kind: 'lasting',
              existing: [],
              adds: 'yes',
              new: [
                {
                  entry_key: 'plan-first',
                  title: '先给方案再动手',
                  body: '先给方案再动手',
                  extra: { severity: 'hard', applies_to: ['router', 'worker'] },
                },
                {
                  entry_key: 'ask-when-unsure',
                  title: '不确定就问我',
                  body: '不确定就问我',
                  extra: { severity: 'hard', applies_to: ['router'] },
                },
              ],
            },
          ],
        }),
      ),
    })

    const r = await pipeline.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'collaboration-preferences',
    })
    expect(r.appliedCount).toBe(2)

    const entries = store.listActiveEntries('L1', 'proj-a', 'collaboration-preferences')
    const byKey = new Map(entries.map((e) => [e.entryKey, e]))
    // router 被剔除，保留其余合法角色
    expect(byKey.get('plan-first')?.extra.applies_to).toEqual(['worker'])
    // 只剩 router → 剔空后回落到两个角色，绝不产生空数组
    expect(byKey.get('ask-when-unsure')?.extra.applies_to).toEqual(['planner', 'worker'])
  })

  /**
   * 把每条候选事实提升成一条 L2 习惯。
   *
   * entry_key / 标题都按**候选正文**稳定派生，而不是按数组下标 —— 同一条 L1 证据
   * 在不同轮次里下标会变（第一轮 1、第二轮 0），用下标会跟已存在的 L2 条目撞键，
   * 变成 merge 而不是 add，把「预算截断后能否补提炼」的断言搞乱。
   */
  function l2HabitFacts(input: {
    candidates: Array<{ factId: string; text: string; sourceRef?: { entry_id?: string } }>
  }): string {
    const titles = ['注释一律中文', '先给方案再动手', '不确定就问我', '不要过度设计', '回复要简短']
    return JSON.stringify({
      facts: input.candidates.map((c) => {
        let seed = 7
        for (const ch of c.text) seed = (seed * 31 + ch.charCodeAt(0)) % 100000
        const id = c.sourceRef?.entry_id ?? String(seed)
        // entry_key 只接受字母数字（不能有下划线），按 id 尾部派生一个稳定后缀。
        const slug = id.replace(/[^a-z0-9]/gi, '').slice(-10)
        return {
          fact_id: c.factId,
          about: `主体${slug}`,
          kind: 'lasting',
          existing: [],
          adds: 'yes',
          new: [
            {
              entry_key: `global-${slug}`,
              title: titles[seed % titles.length]!,
              body: `全局正文-${slug}`,
              extra: { severity: 'hard', applies_to: ['worker'] },
            },
          ],
        }
      }),
    })
  }

  it('MEM-POL-17: ⑪ 被 add 预算截掉的 L1 候选不写进游标，下一轮还会被提炼', async () => {
    for (let i = 1; i <= 2; i++) {
      transcript.appendTurn('proj-a', 't_1', {
        sessionId: 's1',
        speakerRole: 'user',
        content: `第${i}件事`,
        createdAt: `2026-11-25T0${i}:00:00.000Z`,
      })
    }
    const seed = makePipeline({
      consolidate: vi.fn(async (input: { candidates: Array<{ factId: string }> }) =>
        habitFactsForCandidates(input, 'local'),
      ),
    })
    await seed.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'collaboration-preferences',
    })
    const seeded = store.listActiveEntries('L1', 'proj-a', 'collaboration-preferences')
    expect(seeded).toHaveLength(2)

    // 预算只允许 1 条 add：必然留下 1 条没进 L2 的候选
    const pipeline = makePipeline(
      {
        consolidate: vi.fn(async (input: { candidates: Array<{ factId: string }> }) =>
          l2HabitFacts(input),
        ),
      },
      { maxAddsPerCall: 1 },
    )
    const r1 = await pipeline.rollupL1ToL2({
      projectId: 'proj-a',
      sourceL1Buckets: ['collaboration-preferences'],
      targetL2Bucket: 'collaboration-habits',
    })
    expect(r1.status, r1.status === 'failed' ? r1.reason : undefined).toBe('completed')
    expect(store.listActiveEntries('L2', undefined, 'collaboration-habits')).toHaveLength(1)

    // 游标只能记「真的进了 L2 的那条」
    const cursor1 = JSON.parse(
      store.getWatermark('L2', 'collaboration-habits', 'proj-a')!.cursorValue,
    ) as string[]
    expect(cursor1).toHaveLength(1)
    expect(seeded.map((e) => e.id)).toContain(cursor1[0])

    // 被截掉的那条仍 active，且 id 不在游标里 → 下一轮还看得见
    const remaining = store.listActiveEntries('L1', 'proj-a', 'collaboration-preferences')
    expect(remaining).toHaveLength(1)
    expect(cursor1).not.toContain(remaining[0]!.id)

    // 第二轮：被推迟的候选重新被提炼，没有被静默丢弃
    const r2 = await pipeline.rollupL1ToL2({
      projectId: 'proj-a',
      sourceL1Buckets: ['collaboration-preferences'],
      targetL2Bucket: 'collaboration-habits',
    })
    expect(r2.status, r2.status === 'failed' ? r2.reason : undefined).toBe('completed')
    expect(store.listActiveEntries('L1', 'proj-a', 'collaboration-preferences')).toHaveLength(0)
  })

  it('MEM-POL-18: ⑪ 游标只覆盖本源桶，不把别的 L1 桶的 id 记成已消化', async () => {
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '先给方案再动手',
      createdAt: T1,
    })
    transcript.appendTurn('proj-a', 't_2', {
      sessionId: 's2',
      speakerRole: 'user',
      content: '我以为 A 实际是 B',
      createdAt: T2,
    })
    const seedPrefs = makePipeline({
      consolidate: vi.fn(async (input: { candidates: Array<{ factId: string }> }) =>
        habitFactsForCandidates(input, 'local'),
      ),
    })
    await seedPrefs.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'collaboration-preferences',
    })
    const seedCalib = makePipeline({
      consolidate: vi.fn(async (input: { candidates: Array<{ factId: string }> }) =>
        factsForCandidates(input),
      ),
    })
    await seedCalib.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_2',
      bucket: 'calibration',
    })

    const prefs = store.listActiveEntries('L1', 'proj-a', 'collaboration-preferences')
    const calib = store.listActiveEntries('L1', 'proj-a', 'calibration')
    expect(prefs).toHaveLength(1)
    expect(calib).toHaveLength(1)

    const pipeline = makePipeline({
      consolidate: vi.fn(async (input: { candidates: Array<{ factId: string }> }) =>
        l2HabitFacts(input),
      ),
    })
    const r = await pipeline.rollupL1ToL2({
      projectId: 'proj-a',
      sourceL1Buckets: ['collaboration-preferences'],
      targetL2Bucket: 'collaboration-habits',
    })
    expect(r.status, r.status === 'failed' ? r.reason : undefined).toBe('completed')

    const cursor = JSON.parse(
      store.getWatermark('L2', 'collaboration-habits', 'proj-a')!.cursorValue,
    ) as string[]
    // 只认本源桶：calibration 那条必须留在游标外面
    expect(cursor).toEqual([prefs[0]!.id])
    expect(cursor).not.toContain(calib[0]!.id)
  })
})
