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
  vi.restoreAllMocks()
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
  it('没有正式工作流时每轮都触发 workflow 归纳（无需关键词正则匹配）', async () => {
    transcript.appendTurn('p1', 't1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '好的，先这样吧。',
    })
    const consolidateWorkflow = vi.fn(async () => '{"facts":[]}')
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent({ consolidateWorkflow }),
    })

    await pipeline.consolidateL1({ projectId: 'p1', taskId: 't1' })

    expect(consolidateWorkflow).toHaveBeenCalledOnce()
  })

  it('跨水位的工人方案与用户短确认合并归纳，并以用户确认轮次为证据', async () => {
    const proposal = transcript.appendTurn('p1', 't1', {
      sessionId: 's1',
      speakerRole: 'worker',
      workerName: 'worker',
      content: '工作流：写手先出大纲和初稿，再交审校员做四轮审核。这样安排对吗？',
    })
    const seenCandidates: Array<{ factId: string; role: string; text: string }> = []
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent({
        consolidateWorkflow: vi.fn(async ({ candidates }) => {
          seenCandidates.push(
            ...candidates.map(({ factId, role, text }) => ({ factId, role, text })),
          )
          return JSON.stringify({
            facts: [
              {
                fact_id: 'F2',
                about: '工作流',
                kind: 'lasting',
                ops: [
                  {
                    bucket: 'workflow',
                    action: 'changes',
                    entry_key: 'worker',
                    about: 'worker',
                    existing_about: 'worker',
                    title: '写手与审校员协作',
                    body: '写手先出大纲和初稿，再交审校员做四轮审核。',
                    extra: {
                      role: 'worker',
                      is_entry: true,
                      expected_output: '写手出大纲和初稿，审校员审核四轮。',
                      hands_off_to: ['worker'],
                      max_reject_rounds: 4,
                    },
                    reason: '用户确认工人提出的工作流',
                  },
                ],
              },
            ],
          })
        }),
      }),
    })

    const first = await pipeline.consolidateL1({ projectId: 'p1', taskId: 't1' })
    expect(first.llmCalls).toBe(0)
    expect(first.watermarkSeq).toBe(proposal.turnSeq)

    store.commitBatch({
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'bootstrap',
      caller: 'flow',
      ops: [
        {
          op: 'add',
          bucket: 'workflow',
          entry_key: 'worker',
          title: '初始化占位',
          body: '初始化工作流占位。',
          extra: {
            role: 'worker',
            is_entry: true,
            bootstrap: true,
            expected_output: '按初始化剧本推进。',
            hands_off_to: ['worker'],
            max_reject_rounds: 0,
          },
          source_ref: {
            kind: 'task_turn',
            project_id: 'p1',
            task_id: 't1',
            turn_seq: proposal.turnSeq,
            ts: proposal.createdAt,
          },
        },
      ],
    })
    transcript.appendTurn('p1', 't1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '确认',
    })

    const result = await pipeline.consolidateL1({ projectId: 'p1', taskId: 't1' })
    const activeWorkflow = store.listActiveEntries('L1', 'p1', 'workflow')

    expect(result.status).toBe('completed')
    expect(activeWorkflow[0]!.extra.expected_output).toBe('写手出大纲和初稿，审校员审核四轮。')
    expect(seenCandidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ factId: 'F1', role: 'context', text: proposal.content }),
        expect.objectContaining({ factId: 'F2', role: 'user', text: '确认' }),
      ]),
    )
    expect(activeWorkflow[0]!.sourceRefs.at(-1)).toMatchObject({
      kind: 'task_turn',
      task_id: 't1',
      turn_seq: 2,
    })
  })

  it('用户短确认单独成批时补入紧邻工人轮，项目定位得以入库（真实事故回归）', async () => {
    const positionTurn = transcript.appendTurn('p1', 't1', {
      sessionId: 's1',
      speakerRole: 'worker',
      workerName: 'worker',
      content: '项目定位：在千星奇域里玩的消消乐式小游戏。这样理解对吗？',
    })
    const seen: string[] = []
    const consolidateL1 = vi.fn(async ({ candidates }) => {
      seen.push(...candidates.map((c) => `${c.factId}:${c.role}`))
      const confirm = candidates.find((c) => c.role === 'user')
      if (!confirm) return '{"facts":[]}'
      return JSON.stringify({
        facts: [
          {
            fact_id: confirm.factId,
            about: '项目定位',
            kind: 'lasting',
            ops: [
              {
                bucket: 'project-memory',
                action: 'add',
                entry_key: PROJECT_POSITION_ENTRY_KEY,
                about: '项目定位',
                existing_about: '',
                title: '项目定位',
                body: '在千星奇域里玩的消消乐式小游戏。',
                extra: {
                  kind: 'fact',
                  wrong: '项目定位尚未成文',
                  right: '千星奇域消消乐式小游戏',
                },
                reason: '',
              },
            ],
          },
        ],
      })
    })
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent({ consolidateL1 }),
    })

    // 工人方案轮单独成批（非初始化任务）：直接推水位、不进 LLM
    const first = await pipeline.consolidateL1({ projectId: 'p1', taskId: 't1' })
    expect(first.llmCalls).toBe(0)
    expect(first.watermarkSeq).toBe(positionTurn.turnSeq)

    const confirmTurn = transcript.appendTurn('p1', 't1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '大概对了',
    })
    const result = await pipeline.consolidateL1({ projectId: 'p1', taskId: 't1' })

    expect(result.status).toBe('completed')
    expect(seen).toEqual(
      expect.arrayContaining([
        `F${positionTurn.turnSeq}:context`,
        `F${confirmTurn.turnSeq}:user`,
      ]),
    )
    const position = store
      .listActiveEntries('L1', 'p1', 'project-memory')
      .find((entry) => entry.entryKey === PROJECT_POSITION_ENTRY_KEY)
    expect(position?.body).toBe('在千星奇域里玩的消消乐式小游戏。')
  })

  it('初始化任务里纯工人轮不再跳过归纳，项目定位可直接入库', async () => {
    const positionTurn = transcript.appendTurn('p1', 't1', {
      sessionId: 's1',
      speakerRole: 'worker',
      workerName: 'worker',
      content: '项目定位：在千星奇域里玩的消消乐式小游戏。',
    })
    const consolidateL1 = vi.fn(async ({ candidates }) =>
      JSON.stringify({
        facts: [
          {
            fact_id: candidates[0]!.factId,
            about: '项目定位',
            kind: 'lasting',
            ops: [
              {
                bucket: 'project-memory',
                action: 'add',
                entry_key: PROJECT_POSITION_ENTRY_KEY,
                about: '项目定位',
                existing_about: '',
                title: '项目定位',
                body: '在千星奇域里玩的消消乐式小游戏。',
                extra: {
                  kind: 'fact',
                  wrong: '项目定位尚未成文',
                  right: '千星奇域消消乐式小游戏',
                },
                reason: '',
              },
            ],
          },
        ],
      }),
    )
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent({ consolidateL1 }),
    })

    const result = await pipeline.consolidateL1({
      projectId: 'p1',
      taskId: 't1',
      triggerSource: 'bootstrap',
    })

    expect(consolidateL1).toHaveBeenCalledOnce()
    expect(result.watermarkSeq).toBe(positionTurn.turnSeq)
    const position = store
      .listActiveEntries('L1', 'p1', 'project-memory')
      .find((entry) => entry.entryKey === PROJECT_POSITION_ENTRY_KEY)
    expect(position).toBeDefined()
  })

  it('初始化任务里用户带编号确认也会补入紧邻工人轮作为上下文', async () => {
    const positionTurn = transcript.appendTurn('p1', 't-num', {
      sessionId: 's1',
      speakerRole: 'worker',
      workerName: 'worker',
      content: '项目定位：SillyTavern 前端聊天壳子。',
    })
    const seen: string[] = []
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent({
        consolidateL1: vi.fn(async ({ candidates }) => {
          seen.push(...candidates.map((c) => `${c.factId}:${c.role}`))
          return '{"facts":[]}'
        }),
      }),
    })

    // 工人轮先过一次水位
    await pipeline.consolidateL1({
      projectId: 'p1',
      taskId: 't-num',
      triggerSource: 'bootstrap',
    })
    seen.length = 0

    const confirmTurn = transcript.appendTurn('p1', 't-num', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '1.项目定位没错。 2.用方案a',
    })
    await pipeline.consolidateL1({
      projectId: 'p1',
      taskId: 't-num',
      triggerSource: 'bootstrap',
    })

    expect(seen).toEqual(
      expect.arrayContaining([
        `F${positionTurn.turnSeq}:context`,
        `F${confirmTurn.turnSeq}:user`,
      ]),
    )
  })

  it('非初始化阶段（project-position 已存在）consolidateL1 不向候选列表注入工人回复轮', async () => {
    const seedTurn = transcript.appendTurn('p1', 't-seed', {
      sessionId: 's0',
      speakerRole: 'user',
      content: '项目是滑雪小游戏',
    })
    store.commitBatch({
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'bootstrap',
      caller: 'memory_agent',
      ops: [
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: PROJECT_POSITION_ENTRY_KEY,
          title: '项目定位',
          body: '滑雪小游戏',
          extra: { kind: 'fact', wrong: '未成文', right: '滑雪小游戏' },
          source_ref: {
            kind: 'task_turn',
            project_id: 'p1',
            task_id: 't-seed',
            turn_seq: seedTurn.turnSeq,
            ts: seedTurn.createdAt,
          },
        },
      ],
    })

    transcript.appendTurn('p1', 't-work', {
      sessionId: 's1',
      speakerRole: 'worker',
      workerName: 'plan',
      content: '房子尺寸 420x340，清净半径 500px，概率 0.06。',
    })
    const userTurn = transcript.appendTurn('p1', 't-work', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '行，开工吧',
    })

    const seenRoles: string[] = []
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent({
        consolidateL1: vi.fn(async ({ candidates }) => {
          seenRoles.push(...candidates.map((c) => `${c.factId}:${c.role}`))
          return '{"facts":[]}'
        }),
      }),
    })

    await pipeline.consolidateL1({ projectId: 'p1', taskId: 't-work' })
    expect(seenRoles).toEqual([`F${userTurn.turnSeq}:user`])
  })

  it('两阶段拆分：空草案跳过 reconcileL1；非空草案触发对账并拦截第 2 步凭空新增的非草案 fact_id', async () => {
    const seedTurn = transcript.appendTurn('p1', 't-seed', {
      sessionId: 's0',
      speakerRole: 'user',
      content: '回复用中文',
    })
    store.commitBatch({
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'bootstrap',
      caller: 'memory_agent',
      ops: [
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: PROJECT_POSITION_ENTRY_KEY,
          title: '项目定位',
          body: '自动化工厂',
          extra: { kind: 'fact', wrong: '未成文', right: '自动化工厂' },
          source_ref: {
            kind: 'task_turn',
            project_id: 'p1',
            task_id: 't-seed',
            turn_seq: seedTurn.turnSeq,
            ts: seedTurn.createdAt,
          },
        },
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: 'reply-lang',
          title: '回复语言',
          body: '默认中文回复',
          extra: { kind: 'habit', severity: 'hard' },
          source_ref: {
            kind: 'task_turn',
            project_id: 'p1',
            task_id: 't-seed',
            turn_seq: seedTurn.turnSeq,
            ts: seedTurn.createdAt,
          },
        },
      ],
    })

    // 1) 空草案轮次：reconcileL1 不应被调用
    transcript.appendTurn('p1', 't-two', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '好的，继续',
    })
    const reconcileL1 = vi.fn(async () => '{"facts":[]}')
    const pipeline1 = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent({
        consolidateL1: vi.fn(async () => '{"facts":[{"fact_id":"F1","about":"确认","kind":"momentary","ops":[]}]}'),
        reconcileL1,
      }),
    })
    const rEmpty = await pipeline1.consolidateL1({ projectId: 'p1', taskId: 't-two' })
    expect(rEmpty.status).toBe('completed')
    expect(reconcileL1).not.toHaveBeenCalled()

    // 2) 非空草案轮次：第 1 步提出 add 草案，第 2 步对账为 changes，并试图对非草案 F1 夹带私货（应被拦截）
    const prefTurn = transcript.appendTurn('p1', 't-two', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '我听不懂英文，所有回复必须简体中文短句',
    })
    const reconcileStep2 = vi.fn(async ({ draftFacts }) => {
      expect(draftFacts).toHaveLength(1)
      expect(draftFacts[0]!.fact_id).toBe(`F${prefTurn.turnSeq}`)
      return JSON.stringify({
        facts: [
          {
            fact_id: `F${prefTurn.turnSeq}`,
            about: '回复语言',
            kind: 'lasting',
            ops: [
              {
                bucket: 'project-memory',
                action: 'changes',
                entry_key: 'reply-lang',
                about: '回复语言',
                existing_about: '回复语言',
                title: '简体中文短句回复',
                body: '所有回复一律使用简体中文短句。',
                extra: { kind: 'habit', severity: 'hard' },
                reason: '用户细化语言要求',
              },
            ],
          },
          {
            fact_id: 'F999',
            about: '越界夹带',
            kind: 'lasting',
            ops: [
              {
                bucket: 'project-memory',
                action: 'add',
                entry_key: 'hallucinated-key',
                title: '凭空新增',
                body: '不该落库',
                extra: { kind: 'habit', severity: 'soft' },
              },
            ],
          },
        ],
      })
    })
    const pipeline2 = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent({
        consolidateL1: vi.fn(async () =>
          JSON.stringify({
            facts: [
              {
                fact_id: `F${prefTurn.turnSeq}`,
                about: '回复语言',
                kind: 'lasting',
                ops: [
                  {
                    bucket: 'project-memory',
                    action: 'add',
                    entry_key: 'chinese-only',
                    title: '简体中文短句回复',
                    body: '所有回复一律使用简体中文短句。',
                    extra: { kind: 'habit', severity: 'hard' },
                  },
                ],
              },
            ],
          }),
        ),
        reconcileL1: reconcileStep2,
      }),
    })

    const rTwo = await pipeline2.consolidateL1({ projectId: 'p1', taskId: 't-two' })
    expect(rTwo.status).toBe('completed')
    expect(reconcileStep2).toHaveBeenCalledOnce()

    const active = store.listActiveEntries('L1', 'p1', 'project-memory')
    expect(active.find((e) => e.entryKey === 'reply-lang')?.body).toBe('所有回复一律使用简体中文短句。')
    expect(active.find((e) => e.entryKey === 'hallucinated-key')).toBeUndefined()
  })

  it('按需钻探：非初始化阶段第 1 步返回 need_context 时拉取上一轮工人发言补提再入库', async () => {
    const seedTurn = transcript.appendTurn('p1', 't-seed', {
      sessionId: 's0',
      speakerRole: 'user',
      content: '项目定位是自动化工厂',
    })
    store.commitBatch({
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'bootstrap',
      caller: 'memory_agent',
      ops: [
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: PROJECT_POSITION_ENTRY_KEY,
          title: '项目定位',
          body: '自动化工厂',
          extra: { kind: 'fact', wrong: '未成文', right: '自动化工厂' },
          source_ref: {
            kind: 'task_turn',
            project_id: 'p1',
            task_id: 't-seed',
            turn_seq: seedTurn.turnSeq,
            ts: seedTurn.createdAt,
          },
        },
      ],
    })

    const workerTurn = transcript.appendTurn('p1', 't-drill', {
      sessionId: 's1',
      speakerRole: 'worker',
      workerName: 'plan',
      content: '我按「结论 / 风险 / 下一步」三段式模板汇报。',
    })
    const userTurn = transcript.appendTurn('p1', 't-drill', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '记住这个，以后都按这套来',
    })

    const callCandidates: string[][] = []
    const consolidateL1 = vi.fn(async ({ candidates }) => {
      callCandidates.push(candidates.map((c) => `${c.factId}:${c.role}`))
      if (callCandidates.length === 1) {
        return JSON.stringify({
          facts: [{ fact_id: `F${userTurn.turnSeq}`, about: '汇报格式', kind: 'momentary', ops: [] }],
          need_context: [`F${userTurn.turnSeq}`],
        })
      }
      return JSON.stringify({
        facts: [
          {
            fact_id: `F${userTurn.turnSeq}`,
            about: '汇报格式',
            kind: 'lasting',
            ops: [
              {
                bucket: 'project-memory',
                action: 'add',
                entry_key: 'report-three-part',
                title: '三段式汇报格式',
                body: '每次汇报按「结论 / 风险 / 下一步」三段式输出。',
                extra: { kind: 'habit', severity: 'hard' },
              },
            ],
          },
        ],
      })
    })
    const reconcileL1 = vi.fn(async ({ draftFacts }) => JSON.stringify({ facts: draftFacts }))

    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent({ consolidateL1, reconcileL1 }),
    })

    const res = await pipeline.consolidateL1({ projectId: 'p1', taskId: 't-drill' })
    expect(res.status).toBe('completed')
    expect(callCandidates).toEqual([
      [`F${userTurn.turnSeq}:user`],
      [`F${workerTurn.turnSeq}:context`, `F${userTurn.turnSeq}:user`],
    ])
    expect(reconcileL1).toHaveBeenCalledOnce()
    expect(
      store
        .listActiveEntries('L1', 'p1', 'project-memory')
        .find((e) => e.entryKey === 'report-three-part')?.body,
    ).toBe('每次汇报按「结论 / 风险 / 下一步」三段式输出。')
  })

  it('初始化硬兜底：project-position 缺失且 consolidateL1 漏提时，自动触发 extractProjectPosition 补提并忽略非定位条目', async () => {
    const workerTurn = transcript.appendTurn('p1', 't-boot-fallback', {
      sessionId: 's1',
      speakerRole: 'worker',
      workerName: 'worker',
      content: '项目定位：RuaCat 是千星奇域里的画线解谜游戏。对得上就回确认。',
    })
    const userTurn = transcript.appendTurn('p1', 't-boot-fallback', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '对，项目理解正确，工作流沿用仓库约定。',
    })

    const extractProjectPosition = vi.fn(async ({ candidates }) => {
      expect(candidates.map((c) => `${c.factId}:${c.role}`)).toEqual(
        expect.arrayContaining([
          `F${workerTurn.turnSeq}:context`,
          `F${userTurn.turnSeq}:user`,
        ]),
      )
      return JSON.stringify({
        facts: [
          {
            fact_id: `F${userTurn.turnSeq}`,
            about: '项目定位',
            kind: 'lasting',
            ops: [
              {
                bucket: 'project-memory',
                action: 'add',
                entry_key: PROJECT_POSITION_ENTRY_KEY,
                about: '项目定位',
                title: 'RuaCat 项目定位',
                body: '千星奇域画线解谜游戏。',
                extra: { kind: 'fact', wrong: '项目定位尚未成文', right: '千星奇域画线解谜游戏' },
              },
              {
                bucket: 'project-memory',
                action: 'add',
                entry_key: 'extra-noise',
                about: '杂质',
                title: '不应落库',
                body: '聚焦补提只允许写 project-position',
                extra: { kind: 'habit', severity: 'soft' },
              },
            ],
          },
        ],
      })
    })

    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent({
        // 模拟常规 consolidateL1 只抽出协作习惯、漏掉 project-position
        consolidateL1: vi.fn(async () =>
          JSON.stringify({
            facts: [
              {
                fact_id: `F${userTurn.turnSeq}`,
                about: '工作流约定',
                kind: 'lasting',
                ops: [
                  {
                    bucket: 'project-memory',
                    action: 'add',
                    entry_key: 'collab-workflow',
                    title: '多人接力工作流',
                    body: 'plan -> coder -> reviewer',
                    extra: { kind: 'habit', severity: 'hard' },
                  },
                ],
              },
            ],
          }),
        ),
        extractProjectPosition,
      }),
    })

    const res = await pipeline.consolidateL1({
      projectId: 'p1',
      taskId: 't-boot-fallback',
      triggerSource: 'bootstrap',
    })

    expect(res.status).toBe('completed')
    expect(extractProjectPosition).toHaveBeenCalledOnce()
    const active = store.listActiveEntries('L1', 'p1', 'project-memory')
    expect(active.find((e) => e.entryKey === PROJECT_POSITION_ENTRY_KEY)?.body).toBe(
      '千星奇域画线解谜游戏。',
    )
    expect(active.find((e) => e.entryKey === 'collab-workflow')).toBeDefined()
    expect(active.find((e) => e.entryKey === 'extra-noise')).toBeUndefined()
  })

  it('已有正式工作流时中途绝不触发 workflow 归纳，只在结单（task_close）时兜底扫一次', async () => {
    const initTurn = transcript.appendTurn('p1', 't-init', {
      sessionId: 's0',
      speakerRole: 'user',
      content: '确认单人工作流',
    })
    const wfCommit = store.commitBatch({
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'manual',
      caller: 'manual',
      ops: [
        {
          op: 'add',
          bucket: 'workflow',
          entry_key: 'worker',
          title: '单人推进',
          body: '单人接手逐轮推进',
          extra: {
            role: 'worker',
            is_entry: true,
            hands_off_to: ['worker'],
            max_reject_rounds: 0,
          },
          source_ref: {
            kind: 'task_turn',
            project_id: 'p1',
            task_id: 't-init',
            turn_seq: initTurn.turnSeq,
            ts: initTurn.createdAt,
          },
        },
      ],
    })
    expect(wfCommit.accepted).toBe(true)

    // 1. 中途即使出现「角色分工」「工作流」等词，task_lifecycle 也不触发 workflow 归纳
    transcript.appendTurn('p1', 't-chat', {
      sessionId: 's2',
      speakerRole: 'worker',
      workerName: 'worker',
      content: '建议先确认 workflow 里的 reviewer 机制。',
    })
    transcript.appendTurn('p1', 't-chat', {
      sessionId: 's2',
      speakerRole: 'user',
      content: '以后调整下角色分工，增加审校把关。',
    })

    const consolidateWorkflow = vi.fn(async () => '{"facts":[]}')
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent({ consolidateWorkflow }),
    })

    await pipeline.consolidateL1({ projectId: 'p1', taskId: 't-chat', triggerSource: 'task_lifecycle' })
    expect(consolidateWorkflow).not.toHaveBeenCalled()

    // 2. 水位已追平后的 task_close：仍应兜底扫一次全任务轮次
    const closeRes = await pipeline.consolidateL1({
      projectId: 'p1',
      taskId: 't-chat',
      triggerSource: 'task_close',
    })
    expect(closeRes.status).toBe('completed')
    expect(consolidateWorkflow).toHaveBeenCalledOnce()
    expect(consolidateWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        candidates: expect.arrayContaining([
          expect.objectContaining({ factId: 'F1', role: 'context' }),
          expect.objectContaining({ factId: 'F2', role: 'user' }),
        ]),
      }),
    )
  })

  it('workflow 归纳的异常、解析失败与被丢弃 verdict 都有日志且不阻断 L1', async () => {
    const parseFailure = 'not-json'
    const disallowedVerdict = JSON.stringify({
      facts: [
        {
          fact_id: 'F1',
          about: '项目事实',
          kind: 'lasting',
          ops: [
            {
              bucket: 'project-memory',
              action: 'add',
              entry_key: 'unallowed',
              title: '不允许写入',
              body: '该 op 不属于 workflow 桶。',
              extra: { kind: 'fact', wrong: '此前未明确', right: '不允许' },
            },
          ],
        },
      ],
    })
    const responses: Array<string | Error> = [
      new Error('provider unavailable'),
      parseFailure,
      disallowedVerdict,
    ]
    const consolidateWorkflow = vi.fn(async () => {
      const response = responses.shift()!
      if (response instanceof Error) throw response
      return response
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent({ consolidateWorkflow }),
    })

    for (const taskId of ['throw', 'parse', 'drop']) {
      transcript.appendTurn('p1', taskId, {
        sessionId: `s-${taskId}`,
        speakerRole: 'user',
        content: '请调整工作流中的审校员职责。',
      })
      const result = await pipeline.consolidateL1({ projectId: 'p1', taskId })
      expect(result.status).toBe('completed')
    }

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('workflow consolidation failed project=p1 task=throw'),
      expect.any(Error),
    )
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('workflow verdict parse failed project=p1 task=parse'),
    )
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('workflow verdicts dropped project=p1 task=drop'),
      expect.arrayContaining([
        expect.objectContaining({ reason: expect.stringContaining('not allowed') }),
      ]),
    )
  })

  it('单条坏 op 被拒时隔离丢弃但不推进水位：项目定位没拿到，水位停在原地等下次重提', async () => {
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
    // 需求变更（2026-12-27，用户裁定方案 1）：水位只在拿到 project-position 后才推进。
    // 坏 op 仍被单独丢弃（不卡整批），但不再顺手把水推过去 —— 否则项目定位会被永远跳在后面。
    expect(res.watermarkSeq).toBe(0)
    expect(store.getWatermark('L1', 'project-memory', 't1', 'p1')).toBeUndefined()

    // 水位没动 → 下一次仍会重跑归纳，继续尝试补提项目定位（不是 noop，也不永久卡死）
    const res2 = await pipeline.consolidateL1({ projectId: 'p1', taskId: 't1' })
    expect(res2.status).toBe('completed')
    expect(res2.llmCalls).toBeGreaterThan(0)
    expect(res2.isolatedFailures).toHaveLength(1)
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
    // 尚无正式工作流时：1 次 consolidateL1 + 1 次 consolidateWorkflow
    expect(r2.llmCalls).toBe(2)
    expect(r2.appliedCount).toBe(1)
    expect(store.listActiveEntries('L1', 'p1', 'project-memory')).toHaveLength(1)
  })

  it('极简 workflow（不填 expected_output）可通过写校验并正常渲染', () => {
    const t1 = transcript.appendTurn('p1', 't-min', {
      sessionId: 's1',
      speakerRole: 'user',
      content: 'plan -> coder -> reviewer',
    })
    const res = store.commitBatch({
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'task_close',
      caller: 'memory_agent',
      ops: [
        {
          op: 'add',
          bucket: 'workflow',
          entry_key: 'plan',
          title: '方案规划',
          body: '负责出方案并交给 coder',
          extra: {
            role: 'plan',
            is_entry: true,
            hands_off_to: ['coder'],
            max_reject_rounds: 0,
          },
          source_ref: {
            kind: 'task_turn',
            project_id: 'p1',
            task_id: 't-min',
            turn_seq: t1.turnSeq,
            ts: t1.createdAt,
          },
        },
      ],
    })
    expect(res.accepted).toBe(true)
    const rendered = renderMemoryForRole({
      role: 'planner',
      l1Entries: store.listActiveEntries('L1', 'p1'),
      l2Entries: [],
    })
    expect(rendered).toContain('role=plan, 入口, 交接=[coder], 打回上限=0')
    expect(rendered).not.toContain('产出=')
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

  it('L1 整桶合并后，L2 里指向被并条目的 l1_entry 指针自动改指保留条目并去重', async () => {
    const t1 = transcript.appendTurn('p1', 't1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '回复简短点，别啰嗦。',
      createdAt: '2026-12-03T10:00:00.000Z',
    })
    const turnRef = {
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
          title: '回复简短',
          body: '回复尽量简短。',
          extra: { kind: 'habit', severity: 'soft' },
          source_ref: turnRef,
        },
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: 'rule-b',
          title: '不要冗长废话',
          body: '不要写冗长废话。',
          extra: { kind: 'habit', severity: 'soft' },
          source_ref: turnRef,
        },
      ],
    })
    const l1 = store.listActiveEntries('L1', 'p1', 'project-memory')
    const idA = l1.find((e) => e.entryKey === 'rule-a')!.id
    const idB = l1.find((e) => e.entryKey === 'rule-b')!.id

    store.commitBatch({
      scope: 'L2',
      trigger_source: 'l2_rollup',
      ops: [
        {
          op: 'add',
          bucket: 'user-preferences',
          entry_key: 'pref-only-b',
          title: '只引 B',
          body: '证据来自 B。',
          extra: { kind: 'rule', severity: 'soft' },
          source_ref: { kind: 'l1_entry', project_id: 'p1', entry_id: idB },
        },
        {
          op: 'add',
          bucket: 'user-preferences',
          entry_key: 'pref-a-and-b',
          title: '同时引 A 和 B',
          body: '两条同源证据。',
          extra: { kind: 'rule', severity: 'soft' },
          source_ref: { kind: 'l1_entry', project_id: 'p1', entry_id: idA },
          extra_source_refs: [{ kind: 'l1_entry', project_id: 'p1', entry_id: idB }],
        },
      ],
    })

    expect(store.listActiveEntries('L2', undefined, 'user-preferences')).toHaveLength(2)

    const compactMock = vi.fn(async () =>
      JSON.stringify({
        merges: [
          {
            keep_key: 'rule-a',
            drop_keys: ['rule-b'],
            title: '回复简短',
            body: '回复尽量简短，不写冗长废话。',
            extra: { kind: 'habit', severity: 'soft' },
            reason: '两条同义合并',
          },
        ],
        obsolete: [],
        off_scope: [],
      }),
    )
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent({ compactBucket: compactMock }),
      projectMemorySoftLimit: 1,
    })

    const commit = vi.spyOn(store, 'commitBatch').mockReturnValueOnce({ accepted: false, reason: 'invalid merge' })
    const failed = await pipeline.compactBucket({ scope: 'L1', projectId: 'p1', bucket: 'project-memory', force: true })
    expect(failed.status).toBe('failed')
    expect(commit).toHaveBeenCalledTimes(1)
    commit.mockRestore()
    expect(store.listActiveEntries('L2', undefined, 'user-preferences').find((entry) => entry.entryKey === 'pref-only-b')?.sourceRefs)
      .toEqual([{ kind: 'l1_entry', project_id: 'p1', entry_id: idB }])

    const res = await pipeline.compactBucket({
      scope: 'L1',
      projectId: 'p1',
      bucket: 'project-memory',
      force: true,
    })
    expect(res.status).toBe('completed')
    // 被并条目已物理删除，内容留在保留条目里
    expect(store.listEntries('L1', { projectId: 'p1', bucket: 'project-memory' }).map((e) => e.entryKey)).toEqual([
      'rule-a',
    ])

    const l2 = store.listActiveEntries('L2', undefined, 'user-preferences')
    // 指针改指保留条目，条目本身没被死引用清理删掉
    const onlyB = l2.find((e) => e.entryKey === 'pref-only-b')!
    expect(onlyB.sourceRefs).toEqual([{ kind: 'l1_entry', project_id: 'p1', entry_id: idA }])
    // 同时引用 A 与 B 的条目：去重后只剩一条证据
    const both = l2.find((e) => e.entryKey === 'pref-a-and-b')!
    expect(both.sourceRefs).toEqual([{ kind: 'l1_entry', project_id: 'p1', entry_id: idA }])
    expect(both.proofCount).toBe(1)
  })

  it('compactBucket 支持最多补 2 轮 need_context 下钻（短回复自动带前轮、第 2 轮扩大窗口并硬封顶）', async () => {
    const t1 = transcript.appendTurn('p1', 't1', {
      sessionId: 's1',
      speakerRole: 'worker',
      workerName: 'worker',
      content:
        '我整理了三个方案：方案 1 全量重写；方案 2 只在核心模块加英文注释，业务层保持中文；方案 3 不加注释。请问选哪一个？',
      createdAt: '2026-12-03T10:00:00.000Z',
    })
    const t2 = transcript.appendTurn('p1', 't1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '按方案 2 来',
      createdAt: '2026-12-03T10:01:00.000Z',
    })
    const t3 = transcript.appendTurn('p1', 't1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '记住以后回复都用简体中文，这是硬要求。',
      createdAt: '2026-12-03T10:02:00.000Z',
    })
    void t1

    store.commitBatch({
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: 'comment-all-en',
          title: '全部用英文注释',
          body: '所有代码注释一律使用英文。',
          extra: { kind: 'habit', severity: 'hard' },
          source_ref: {
            kind: 'task_turn',
            project_id: 'p1',
            task_id: 't1',
            turn_seq: t2.turnSeq,
            ts: t2.createdAt,
          },
        },
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: 'reply-zh',
          title: '简体中文回复',
          body: '所有回复使用简体中文。',
          extra: { kind: 'habit', severity: 'hard' },
          source_ref: {
            kind: 'task_turn',
            project_id: 'p1',
            task_id: 't1',
            turn_seq: t3.turnSeq,
            ts: t3.createdAt,
          },
        },
      ],
    })

    const compactMock = vi.fn(async (req) => {
      expect(req.sourceSnippets?.get('comment-all-en')).toContain('[前轮worker]')
      expect(req.sourceSnippets?.get('comment-all-en')).toContain('按方案 2 来')
      return JSON.stringify({
        merges: [],
        obsolete: [],
        off_scope: [],
        need_context: ['comment-all-en'],
      })
    })

    const verifyCalls: Array<{ drillRound: number; drilled: string }> = []
    const verifyMock = vi.fn(async (req) => {
      verifyCalls.push({ drillRound: req.drillRound, drilled: req.drilledContext })
      if (req.drillRound === 1) {
        return JSON.stringify({ verdict: 'need_more', reason: '需要更大窗口确认' })
      }
      return JSON.stringify({
        verdict: 'drop',
        reason: '用户选的是方案 2（仅核心模块英文、业务层中文），记忆说 A 记成 B',
      })
    })

    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent({ compactBucket: compactMock, verifyEntryWithContext: verifyMock }),
      projectMemorySoftLimit: 1,
    })

    const res = await pipeline.compactBucket({
      scope: 'L1',
      projectId: 'p1',
      bucket: 'project-memory',
      force: true,
    })

    expect(res.status).toBe('completed')
    // 1 次主整理 + 2 轮按条独立核验 = 共 3 次调用
    expect(res.llmCalls).toBe(3)
    expect(verifyCalls.map((c) => c.drillRound)).toEqual([1, 2])
    expect(verifyCalls[0]!.drilled).toContain('#t1 (worker)')
    expect(verifyCalls[0]!.drilled).toContain('★目标轮')
    expect(verifyCalls[1]!.drilled).toContain('方案 2 只在核心模块加英文注释')

    // 失真条目已清理，忠实条目保留
    const remaining = store.listActiveEntries('L1', 'p1', 'project-memory')
    expect(remaining.map((e) => e.entryKey)).toEqual(['reply-zh'])
  })

  it('compactBucket 超过 10 条 need_context 时按每批 10 路并发跑完全量，不截断不丢弃', async () => {
    const t1 = transcript.appendTurn('p1', 't1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '准备 23 条待核验条目',
      createdAt: '2026-12-03T10:00:00.000Z',
    })
    const topics = [
      '鉴权网关', '日志归档', '订单对账', '缓存刷新', '消息重试',
      '定时任务', '灰度发布', '监控告警', '权限审计', '报表导出',
      '文件上传', '图片压缩', '搜索分词', '邮件通知', '短信通道',
      '支付回调', '库存扣减', '物流追踪', '会员积分', '优惠核销',
      '工单分派', '客服路由', '数据脱敏',
    ]
    const ops = topics.map((name, idx) => ({
      op: 'add' as const,
      bucket: 'project-memory' as const,
      entry_key: `entry-${String(idx + 1).padStart(2, '0')}`,
      title: `${name}约束`,
      body: `${name}场景（编号${idx + 100}）需遵循独立处理流程。`,
      extra: { kind: 'habit', severity: 'soft' },
      source_ref: {
        kind: 'task_turn' as const,
        project_id: 'p1',
        task_id: 't1',
        turn_seq: t1.turnSeq,
        ts: t1.createdAt,
      },
    }))
    const seeded = store.commitBatch({
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'task_lifecycle',
      ops,
    })
    expect(seeded.accepted).toBe(true)

    const allKeys = ops.map((o) => o.entry_key)
    let inFlight = 0
    let maxInFlight = 0
    const verifiedKeys: string[] = []

    const compactMock = vi.fn(async () =>
      JSON.stringify({ merges: [], obsolete: [], off_scope: [], need_context: allKeys }),
    )
    const verifyMock = vi.fn(async (req) => {
      inFlight++
      if (inFlight > maxInFlight) maxInFlight = inFlight
      await new Promise((r) => setTimeout(r, 15))
      verifiedKeys.push(req.entry.entryKey)
      inFlight--
      // 偶数编号 drop，奇数 keep
      const num = Number(req.entry.entryKey.split('-')[1])
      return JSON.stringify({
        verdict: num % 2 === 0 ? 'drop' : 'keep',
        reason: num % 2 === 0 ? '测试清出' : '测试保留',
      })
    })

    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: stubAgent({ compactBucket: compactMock, verifyEntryWithContext: verifyMock }),
      projectMemorySoftLimit: 5,
    })

    const res = await pipeline.compactBucket({
      scope: 'L1',
      projectId: 'p1',
      bucket: 'project-memory',
      force: true,
    })

    expect(res.status).toBe('completed')
    // 23 条全部核验完，不截断（1 次主整理 + 23 次单条核验）
    expect(verifiedKeys).toHaveLength(23)
    expect(res.llmCalls).toBe(24)
    // 峰值并发严格封顶在 10 路（10 + 10 + 3）
    expect(maxInFlight).toBeLessThanOrEqual(10)
    expect(maxInFlight).toBe(10)
    // 11 条偶数被删，12 条奇数保留
    expect(res.purgedCount).toBe(11)
    expect(store.listActiveEntries('L1', 'p1', 'project-memory')).toHaveLength(12)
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
