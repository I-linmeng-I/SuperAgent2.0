/**
 * 记忆层 v2 端到端管道、单写者后台队列与按角色裁切渲染测试。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MemoryMaintenancePipeline,
  MemoryWorkerQueue,
  PROJECT_POSITION_ENTRY_KEY,
  SqliteMemoryStore,
  renderMemoryForRole,
  type MemoryAgentPort,
  type MemoryEntry,
} from '../../src/memory/index.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'
import { FileMemoryPort } from '../../src/flows/memory-port.js'

let dataDir: string
let store: SqliteMemoryStore
let transcript: TaskTranscriptStore

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'sa2-mem-v2-'))
  transcript = new TaskTranscriptStore(dataDir)
  store = new SqliteMemoryStore({ dataDir, transcriptReader: transcript })
})

afterEach(() => {
  store.closeAll()
  transcript.closeAll()
  rmSync(dataDir, { recursive: true, force: true })
})

function stubAgent(over: Partial<MemoryAgentPort> = {}): MemoryAgentPort {
  return {
    consolidateL1: vi.fn(async () => '{"facts":[]}'),
    consolidateWorkflow: vi.fn(async () => '{"facts":[]}'),
    rollupL2: vi.fn(async () => '{"facts":[]}'),
    compactBucket: vi.fn(async () => '{"merges":[],"obsolete":[]}'),
    ...over,
  }
}

describe('MemoryMaintenancePipeline v2', () => {
  it('单条坏 op 被拒时隔离丢弃且推进水位，不再永久卡死', async () => {
    const t1 = transcript.appendTurn('p1', 't1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '记一条超长标题测试',
    })
    const agent = stubAgent({
      consolidateL1: vi.fn(async () =>
        JSON.stringify({
          facts: [
            {
              fact_id: `F${t1.turnSeq}`,
              about: '坏标题',
              kind: 'lasting',
              ops: [
                {
                  bucket: 'project-memory',
                  action: 'add',
                  entry_key: 'bad-title',
                  title: '这是一个故意超过四十个字符上限的非常非常非常非常非常非常非常非常长的标题用来触发校验失败',
                  body: '正文正常',
                  extra: { kind: 'habit', severity: 'soft' },
                },
              ],
            },
          ],
        }),
      ),
    })

    const pipeline = new MemoryMaintenancePipeline({ store, transcriptReader: transcript, agent })
    const res = await pipeline.consolidateL1({ projectId: 'p1', taskId: 't1' })

    expect(res.status).toBe('completed')
    expect(res.appliedCount).toBe(0)
    expect(res.isolatedFailures).toHaveLength(1)
    expect(res.watermarkSeq).toBe(t1.turnSeq)

    // 再次调用直接 noop，不再重烧 LLM
    const res2 = await pipeline.consolidateL1({ projectId: 'p1', taskId: 't1' })
    expect(res2.status).toBe('noop')
    expect(res2.llmCalls).toBe(0)
  })

  it('纯工人轮次零 LLM 调用直接推进水位；新用户轮次触发归纳 + 当场冲突覆盖', async () => {
    transcript.appendTurn('p1', 't1', {
      sessionId: 's1',
      speakerRole: 'worker',
      workerName: 'worker',
      content: '工人汇报进度',
    })
    const agent = stubAgent({
      consolidateL1: vi.fn(async () =>
        JSON.stringify({
          facts: [
            {
              fact_id: 'F2',
              about: '项目定位',
              kind: 'lasting',
              ops: [
                {
                  bucket: 'project-memory',
                  action: 'add',
                  entry_key: PROJECT_POSITION_ENTRY_KEY,
                  title: '项目定位',
                  body: '自动化工单引擎。',
                  extra: { kind: 'fact', wrong: '项目定位尚未成文', right: '自动化工单引擎' },
                },
              ],
            },
          ],
        }),
      ),
    })

    const pipeline = new MemoryMaintenancePipeline({ store, transcriptReader: transcript, agent })
    const r1 = await pipeline.consolidateL1({ projectId: 'p1', taskId: 't1' })
    expect(r1.llmCalls).toBe(0)
    expect(r1.watermarkSeq).toBe(1)

    transcript.appendTurn('p1', 't1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '项目定位是自动化工单引擎',
    })
    const r2 = await pipeline.consolidateL1({ projectId: 'p1', taskId: 't1' })
    expect(r2.llmCalls).toBe(1)
    expect(r2.appliedCount).toBe(1)
    expect(store.listActiveEntries('L1', 'p1', 'project-memory')).toHaveLength(1)
  })

  it('L1 -> L2 提取只复制不删 L1，且 L1 删除后 L2 依然独立存活', async () => {
    const t1 = transcript.appendTurn('p1', 't1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '注释一律中文',
    })
    store.commitBatch({
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: 'zh-comments',
          title: '注释一律中文',
          body: '所有代码注释必须用简体中文。',
          extra: { kind: 'habit', severity: 'hard' },
          source_ref: {
            kind: 'task_turn',
            project_id: 'p1',
            task_id: 't1',
            turn_seq: t1.turnSeq,
            ts: t1.createdAt,
          },
        },
      ],
    })

    const agent = stubAgent({
      rollupL2: vi.fn(async () =>
        JSON.stringify({
          facts: [
            {
              fact_id: 'L1_1',
              about: '注释语言',
              kind: 'lasting',
              ops: [
                {
                  bucket: 'user-preferences',
                  action: 'add',
                  entry_key: 'zh-comments',
                  title: '注释一律中文',
                  body: '所有代码注释必须用简体中文。',
                  extra: { kind: 'rule', severity: 'hard' },
                },
              ],
            },
          ],
        }),
      ),
    })

    const pipeline = new MemoryMaintenancePipeline({ store, transcriptReader: transcript, agent })
    const res = await pipeline.rollupL2({ projectId: 'p1' })
    expect(res.status).toBe('completed')
    expect(res.appliedCount).toBe(1)

    // L1 源条目完好无损（不删源、允许共存）
    expect(store.listActiveEntries('L1', 'p1', 'project-memory')).toHaveLength(1)
    expect(store.listActiveEntries('L2', undefined, 'user-preferences')).toHaveLength(1)
  })

  it('超软上限触发单次整桶整理并物理清理非活跃行，且防空转指纹避免重复调用', async () => {
    const t1 = transcript.appendTurn('p1', 't1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '准备三条规则',
    })
    const ref = {
      kind: 'task_turn' as const,
      project_id: 'p1',
      task_id: 't1',
      turn_seq: t1.turnSeq,
      ts: t1.createdAt,
    }
    store.commitBatch({
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: 'rule-a',
          title: '规则甲',
          body: '回复简短。',
          extra: { kind: 'habit', severity: 'soft' },
          source_ref: ref,
        },
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: 'rule-b',
          title: '规则乙',
          body: '尽量少废话。',
          extra: { kind: 'habit', severity: 'soft' },
          source_ref: ref,
        },
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: 'rule-c',
          title: '规则丙',
          body: '改动前先给方案。',
          extra: { kind: 'habit', severity: 'hard' },
          source_ref: ref,
        },
      ],
    })

    const compactMock = vi.fn(async () =>
      JSON.stringify({
        merges: [
          {
            keep_key: 'rule-a',
            drop_keys: ['rule-b'],
            title: '回复简短精炼',
            body: '回复尽量简短，不要冗长废话。',
            extra: { kind: 'habit', severity: 'soft' },
            reason: '合并重复简洁要求',
          },
        ],
        obsolete: [],
      }),
    )
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent({ compactBucket: compactMock }),
      projectMemorySoftLimit: 2,
    })

    const c1 = await pipeline.compactBucketIfNeeded({
      scope: 'L1',
      projectId: 'p1',
      bucket: 'project-memory',
    })
    expect(c1.status).toBe('completed')
    expect(c1.purgedCount).toBe(1)
    expect(store.listActiveEntries('L1', 'p1', 'project-memory')).toHaveLength(2)
    // 非活跃行已被物理清理
    expect(store.listEntries('L1', { projectId: 'p1', bucket: 'project-memory' })).toHaveLength(2)
  })
})

describe('MemoryWorkerQueue 单写者后台队列与 FileMemoryPort', () => {
  it('maintainAfterHandoff 非阻塞入队，同一 taskId 排队任务自动合并，drain 等待全部完成', async () => {
    const order: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r
    })

    const queue = new MemoryWorkerQueue(async (job) => {
      order.push(`start:${job.kind}:${'taskId' in job ? job.taskId : ''}`)
      if (order.length === 1) await firstGate
      order.push(`end:${job.kind}:${'taskId' in job ? job.taskId : ''}`)
    })

    const p1 = queue.enqueue({ kind: 'consolidate', projectId: 'p1', taskId: 't1' })
    const p2 = queue.enqueue({ kind: 'consolidate', projectId: 'p1', taskId: 't2' })
    // t2 仍在队列里，再次入队 t2 应合并为同一项
    const p3 = queue.enqueue({ kind: 'consolidate', projectId: 'p1', taskId: 't2' })

    expect(queue.pendingCount).toBe(1)
    releaseFirst()
    await Promise.all([p1, p2, p3])
    expect(await queue.drain()).toBe(true)
    expect(order).toEqual([
      'start:consolidate:t1',
      'end:consolidate:t1',
      'start:consolidate:t2',
      'end:consolidate:t2',
    ])
  })

  it('FileMemoryPort.maintainOnClose 串联归纳 + L2 提取 + 全桶硬删', async () => {
    const t1 = transcript.appendTurn('p1', 't1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '以后所有注释一律中文',
    })
    const agent = stubAgent({
      consolidateL1: vi.fn(async () =>
        JSON.stringify({
          facts: [
            {
              fact_id: `F${t1.turnSeq}`,
              about: '注释语言',
              kind: 'lasting',
              ops: [
                {
                  bucket: 'project-memory',
                  action: 'add',
                  entry_key: 'zh-comments',
                  title: '注释一律中文',
                  body: '代码注释必须使用中文。',
                  extra: { kind: 'habit', severity: 'hard' },
                },
              ],
            },
          ],
        }),
      ),
      rollupL2: vi.fn(async () =>
        JSON.stringify({
          facts: [
            {
              fact_id: 'L1_1',
              about: '注释语言',
              kind: 'lasting',
              ops: [
                {
                  bucket: 'user-preferences',
                  action: 'add',
                  entry_key: 'zh-comments',
                  title: '注释一律中文',
                  body: '代码注释必须使用中文。',
                  extra: { kind: 'rule', severity: 'hard' },
                },
              ],
            },
          ],
        }),
      ),
    })

    const pipeline = new MemoryMaintenancePipeline({ store, transcriptReader: transcript, agent })
    const port = new FileMemoryPort({ store, pipeline, transcript })
    await port.maintainOnClose('p1', 't1')

    expect(store.listActiveEntries('L1', 'p1', 'project-memory')).toHaveLength(1)
    expect(store.listActiveEntries('L2', undefined, 'user-preferences')).toHaveLength(1)
  })
})

describe('renderMemoryForRole 角色隔离与按需裁切', () => {
  it('worker 严禁看到 auditor-identity、trait、workflow；router 仅看到 project-position', () => {
    const ref = {
      kind: 'task_turn' as const,
      project_id: 'p1',
      task_id: 't1',
      turn_seq: 1,
      ts: '2026-12-03T10:00:00.000Z',
    }
    const mk = (
      bucket: MemoryEntry['bucket'],
      entryKey: string,
      title: string,
      body: string,
      extra: Record<string, unknown>,
    ): MemoryEntry => ({
      id: `mem_${entryKey}`,
      bucket,
      entryKey,
      title,
      body,
      extra,
      status: 'active',
      supersededByKey: null,
      invalidatedReason: null,
      proofCount: 1,
      sourceRefs: [ref],
      createdAt: ref.ts,
      updatedAt: ref.ts,
    })

    const l1: MemoryEntry[] = [
      mk('project-memory', PROJECT_POSITION_ENTRY_KEY, '项目定位', '自动化工厂', {
        kind: 'fact',
        wrong: '未定',
        right: '自动化工厂',
      }),
      mk('project-memory', 'term-gate', '门禁术语', '门禁是命令校验', {
        kind: 'fact',
        wrong: '人工审',
        right: '命令校验',
      }),
      mk('project-memory', 'plan-first', '先给方案', '改前先给方案', {
        kind: 'habit',
        severity: 'hard',
      }),
      mk('workflow', 'writer', '编写者', '写代码', {
        role: 'writer',
        is_entry: true,
        expected_output: '代码',
        hands_off_to: ['writer'],
        max_reject_rounds: 2,
      }),
    ]
    const l2: MemoryEntry[] = [
      mk('user-preferences', 'zh-comments', '中文注释', '注释用中文', {
        kind: 'rule',
        severity: 'hard',
      }),
      mk('user-preferences', 'fe-trait', '前端自主', '用户不管 CSS', {
        kind: 'trait',
        domain: 'frontend',
        intervention: 'auto_decide',
      }),
      mk('auditor-identity', 'no-nitpick', '文案不打回', '纯文案微调直接放行', {
        kind: 'redline',
      }),
    ]

    const workerText = renderMemoryForRole({ role: 'worker', l1Entries: l1, l2Entries: l2 })
    expect(workerText).toContain('project-position')
    expect(workerText).toContain('term-gate')
    expect(workerText).toContain('plan-first')
    expect(workerText).toContain('zh-comments')
    expect(workerText).not.toContain('auditor-identity')
    expect(workerText).not.toContain('fe-trait')
    expect(workerText).not.toContain('workflow')

    const routerText = renderMemoryForRole({ role: 'router', l1Entries: l1, l2Entries: l2 })
    expect(routerText).toContain('project-position')
    expect(routerText).toContain('plan-first')
    expect(routerText).toContain('zh-comments')
    expect(routerText).not.toContain('term-gate')
    expect(routerText).not.toContain('auditor-identity')
    expect(routerText).not.toContain('fe-trait')

    const plannerText = renderMemoryForRole({ role: 'planner', l1Entries: l1, l2Entries: l2 })
    expect(plannerText).toContain('auditor-identity')
    expect(plannerText).toContain('fe-trait')
    expect(plannerText).toContain('workflow')
    expect(plannerText).toContain('project-position')
  })
})
