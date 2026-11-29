import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MemoryMaintenancePipeline,
  normalizeMemoryText,
  parseFactVerdict,
  planMemoryBatch,
  renderMemoryForRole,
  SqliteMemoryStore,
  type ActiveTaskExtra,
  type MemoryEntry,
} from '../../src/memory/index.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'

const REF_1 = {
  kind: 'task_turn' as const,
  project_id: 'proj-a',
  task_id: 't_1',
  turn_seq: 1,
  ts: '2026-11-25T01:00:00.000Z',
}

describe('memory/adversarial-ext (6 类额外高对抗边界 EXT-01..06)', () => {
  let tmpDir: string
  let transcript: TaskTranscriptStore
  let store: SqliteMemoryStore

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'superagent-mem-ext-'))
    transcript = new TaskTranscriptStore(tmpDir)
    store = new SqliteMemoryStore({ dataDir: tmpDir, transcriptReader: transcript })
  })

  afterEach(() => {
    store.closeAll()
    transcript.closeAll()
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it('MEM-EXT-01: Unicode 代理对精准字数边界 + 零宽字符/全角/NFC-NFD 防绕过防重', () => {
    // Emoji 代理对：恰好 40 个 emoji 应通过，41 个拒绝
    const exactly40Emoji = '🚀'.repeat(40)
    const over41Emoji = '🚀'.repeat(41)
    const ok = planMemoryBatch([], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'emoji-40',
          title: exactly40Emoji,
          body: '正常正文内容',
          extra: { wrong: 'a', right: 'b' },
          source_ref: REF_1,
        },
      ],
    })
    expect(ok.accepted).toBe(true)

    const tooLong = planMemoryBatch([], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'emoji-41',
          title: over41Emoji,
          body: '正常正文内容',
          extra: { wrong: 'a', right: 'b' },
          source_ref: REF_1,
        },
      ],
    })
    expect(tooLong.accepted).toBe(false)

    // 零宽空格 + 全角字符 + NFD 组合音标试图绕过归一化防重 → 必须相等并被拦截
    const base = 'Cafe\u0301 规则 123' // NFD é
    const disguised = 'Café\u200B　规则\uFEFF １２３' // NFC é + 零宽 + 全角空格 + 全角数字
    expect(normalizeMemoryText(base)).toBe(normalizeMemoryText(disguised))

    const existing: MemoryEntry = {
      id: 'm1',
      bucket: 'calibration',
      entryKey: 'norm-a',
      title: '规范化测试',
      body: base,
      extra: { wrong: 'a', right: 'b' },
      status: 'active',
      supersededByKey: null,
      invalidatedReason: null,
      proofCount: 1,
      sourceRefs: [REF_1],
      createdAt: REF_1.ts,
      updatedAt: REF_1.ts,
    }
    const bypass = planMemoryBatch([existing], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'norm-b',
          title: '伪装重复',
          body: disguised,
          extra: { wrong: 'a', right: 'b' },
          source_ref: REF_1,
        },
      ],
    })
    expect(bypass.accepted).toBe(false)
  })

  it('MEM-EXT-02: JSON 对抗（嵌套花括号/转义引号）、原型污染键与 active-tasks 深层字段校验', () => {
    // 1. JSON 字符串内含嵌套 {} 与转义引号
    const trickyRaw = `前置说明文字 {"facts":[{"fact_id":"F1","about":"json","kind":"lasting","adds":"yes","new":[{"entry_key":"tricky-json","title":"含花括号","body":"格式为 {\\"k\\": \\"v\\"} 不可改","extra":{"wrong":"a","right":"b"}}]}]} 后置闲聊`
    const parsed = parseFactVerdict(trickyRaw)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.payload.facts[0]?.new?.[0]?.body).toBe('格式为 {"k": "v"} 不可改')
    }

    // 2. extra 含原型污染键 constructor / __proto__ → 拒绝
    const pollutedExtra = JSON.parse('{"wrong":"a","right":"b","__proto__":{"polluted":true}}') as Record<
      string,
      unknown
    >
    const polluted = planMemoryBatch([], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'calibration',
          entry_key: 'proto-test',
          title: '污染测试',
          body: '正文',
          extra: pollutedExtra,
          source_ref: REF_1,
        },
      ],
    })
    expect(polluted.accepted).toBe(false)

    // 3. active-tasks 的 confirmed_facts 缺 source_turn 或 counters 为负数 → 拒绝
    const baseTaskExtra: ActiveTaskExtra = {
      task_id: 't_1',
      topic_id: 'omt_1',
      chat_id: 'oc_1',
      root_message_id: 'om_1',
      worker_session_id: 'sess_1',
      phase: 'active',
      current_agent: 'writer',
      next_step: '编码',
      confirmed_facts: [{ id: 'F1', text: '条款', source_turn: 1, status: 'active' }],
      non_goals: [],
      gate_types: [],
      checklist_path: '',
      counters: { auto_restart: 0, reject_streak: 0, gate_fail_streak: 0 },
      deviation_patterns: [],
    }

    const badFact = planMemoryBatch([], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      caller: 'flow',
      ops: [
        {
          op: 'add',
          bucket: 'active-tasks',
          entry_key: 't-1',
          title: '任务 1',
          body: '正文',
          extra: {
            ...baseTaskExtra,
            confirmed_facts: [{ id: 'F1', text: '缺轮次', source_turn: 0, status: 'active' }],
          },
          source_ref: REF_1,
        },
      ],
    })
    expect(badFact.accepted).toBe(false)

    const badCounter = planMemoryBatch([], {
      scope: 'L1',
      project_id: 'proj-a',
      trigger_source: 'task_lifecycle',
      caller: 'flow',
      ops: [
        {
          op: 'add',
          bucket: 'active-tasks',
          entry_key: 't-2',
          title: '任务 2',
          body: '正文',
          extra: {
            ...baseTaskExtra,
            counters: { auto_restart: -1, reject_streak: 0, gate_fail_streak: 0 },
          },
          source_ref: REF_1,
        },
      ],
    })
    expect(badCounter.accepted).toBe(false)
  })

  it('MEM-EXT-03: 纯噪音批次（全 momentary、ops 为空）仍单事务推进水位，不重复喂给 LLM', async () => {
    for (let i = 1; i <= 3; i++) {
      transcript.appendTurn('proj-a', 't_1', {
        sessionId: 's1',
        speakerRole: 'user',
        content: `好的收到 ${i}`,
        createdAt: `2026-11-25T01:0${i}:00.000Z`,
      })
    }

    const consolidate = vi.fn(async ({ candidates }) =>
      JSON.stringify({
        facts: candidates.map((c) => ({
          fact_id: c.factId,
          about: 'user',
          kind: 'momentary',
          adds: 'no',
          new: [],
        })),
      }),
    )
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: { consolidate, adjudicateDedup: vi.fn(async () => '{"action":"keep"}') },
    })

    const r1 = await pipeline.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'calibration',
    })
    expect(r1.status).toBe('completed')
    expect(r1.appliedCount).toBe(0)
    expect(r1.droppedCount).toBe(3)
    expect(r1.watermarkSeq).toBe(3)

    // 再次运行应直接 noop，不重复调用 LLM
    const r2 = await pipeline.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'calibration',
    })
    expect(r2.status).toBe('noop')
    expect(consolidate).toHaveBeenCalledTimes(1)
  })

  it('MEM-EXT-04: 跨时区 ISO 时间戳（+08:00 vs Z）按真实 UTC 排序且同毫秒按 entry_key 平局', () => {
    const taskBase: ActiveTaskExtra = {
      task_id: 't_a',
      topic_id: 'omt_1',
      chat_id: 'oc_1',
      root_message_id: 'om_1',
      worker_session_id: 's1',
      phase: 'active',
      current_agent: 'writer',
      next_step: '',
      confirmed_facts: [],
      non_goals: [],
      gate_types: [],
      checklist_path: '',
      counters: { auto_restart: 0, reject_streak: 0, gate_fail_streak: 0 },
      deviation_patterns: [],
    }
    // 2026-11-25T10:00:00+08:00 === 2026-11-25T02:00:00Z（比 03:00:00Z 更早！）
    // 字符串比较 "10:00" > "03:00" 会排错，epoch ms 比较必须把 03:00Z 排在最前
    const entries: MemoryEntry[] = [
      {
        id: 'm_tz',
        bucket: 'active-tasks',
        entryKey: 't-beijing',
        title: '北京十点（实际 UTC 02:00）',
        body: '更早',
        extra: { ...taskBase, task_id: 't-beijing' } as unknown as Record<string, unknown>,
        status: 'active',
        supersededByKey: null,
        invalidatedReason: null,
        proofCount: 1,
        sourceRefs: [REF_1],
        createdAt: '2026-11-25T10:00:00+08:00',
        updatedAt: '2026-11-25T10:00:00+08:00',
      },
      {
        id: 'm_utc_b',
        bucket: 'active-tasks',
        entryKey: 't-utc-b',
        title: 'UTC 三点 B',
        body: '同毫秒 B',
        extra: { ...taskBase, task_id: 't-utc-b' } as unknown as Record<string, unknown>,
        status: 'active',
        supersededByKey: null,
        invalidatedReason: null,
        proofCount: 1,
        sourceRefs: [REF_1],
        createdAt: '2026-11-25T03:00:00.000Z',
        updatedAt: '2026-11-25T03:00:00.000Z',
      },
      {
        id: 'm_utc_a',
        bucket: 'active-tasks',
        entryKey: 't-utc-a',
        title: 'UTC 三点 A',
        body: '同毫秒 A',
        extra: { ...taskBase, task_id: 't-utc-a' } as unknown as Record<string, unknown>,
        status: 'active',
        supersededByKey: null,
        invalidatedReason: null,
        proofCount: 1,
        sourceRefs: [REF_1],
        createdAt: '2026-11-25T03:00:00.000Z',
        updatedAt: '2026-11-25T03:00:00.000Z',
      },
    ]

    const rendered = renderMemoryForRole({ role: 'router', l1Entries: entries, l2Entries: [] })
    const idxA = rendered.indexOf('[t-utc-a]')
    const idxB = rendered.indexOf('[t-utc-b]')
    const idxBj = rendered.indexOf('[t-beijing]')
    expect(idxA).toBeLessThan(idxB)
    expect(idxB).toBeLessThan(idxBj)
  })

  it('MEM-EXT-05: 连续 4 次 supersede 历史链无环 + closeAll 后自动重连 + 损坏行可控降级', () => {
    for (let i = 1; i <= 5; i++) {
      const t = transcript.appendTurn('proj-a', 't_1', {
        sessionId: 's1',
        speakerRole: 'user',
        content: `版本 ${i}`,
        createdAt: `2026-11-25T01:0${i}:00.000Z`,
      })
      const op =
        i === 1
          ? ({
              op: 'add',
              bucket: 'calibration',
              entry_key: 'evolving-term',
              title: '演进 V1',
              body: '当前版本 V1',
              extra: { wrong: 'v0', right: 'v1' },
              source_ref: {
                kind: 'task_turn',
                project_id: 'proj-a',
                task_id: 't_1',
                turn_seq: t.turnSeq,
                ts: t.createdAt,
              },
            } as const)
          : ({
              op: 'supersede',
              bucket: 'calibration',
              entry_key: 'evolving-term',
              title: `演进 V${i}`,
              body: `现为 V${i}；此前为 V${i - 1}`,
              extra: { wrong: `v${i - 1}`, right: `v${i}` },
              reason: `upgrade to v${i}`,
              source_ref: {
                kind: 'task_turn',
                project_id: 'proj-a',
                task_id: 't_1',
                turn_seq: t.turnSeq,
                ts: t.createdAt,
              },
            } as const)

      const res = store.commitBatch({
        scope: 'L1',
        project_id: 'proj-a',
        trigger_source: 'task_lifecycle',
        ops: [op],
      })
      expect(res.accepted).toBe(true)
    }

    // closeAll 后再次读取自动重连
    store.closeAll()
    const chain = store.getEntryHistoryChain('L1', 'calibration', 'evolving-term', 'proj-a')
    expect(chain).toHaveLength(5)
    expect(chain.filter((e) => e.status === 'active')).toHaveLength(1)
    expect(chain[4]?.status).toBe('active')
    for (let i = 0; i < 4; i++) {
      expect(chain[i]?.status).toBe('superseded')
      expect(chain[i]?.supersededByKey).toBe(chain[i + 1]?.entryKey)
    }

    // 人工损坏一条记录的 extra_json，读取时降级为空对象不崩溃
    const db = store.openDb('L1', 'proj-a')
    db.prepare(`UPDATE memory_entries SET extra_json = '{bad json' WHERE id = ?`).run(chain[4]!.id)
    const reloaded = store.getEntryById('L1', chain[4]!.id, 'proj-a')
    expect(reloaded?.extra).toEqual({})
  })

  it('MEM-EXT-06: 5 并发失败后自动补跑恢复 + 静态架构红线（src/memory 零 import lark/harness/git/flows）', async () => {
    transcript.appendTurn('proj-a', 't_1', {
      sessionId: 's1',
      speakerRole: 'user',
      content: '规则 1',
      createdAt: '2026-11-25T01:00:00.000Z',
    })

    let releaseFirst!: () => void
    const gate = new Promise<void>((r) => {
      releaseFirst = r
    })
    let calls = 0
    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: {
        consolidate: vi.fn(async () => {
          calls++
          if (calls === 1) {
            await gate
            return 'BROKEN_JSON'
          }
          return JSON.stringify({
            facts: [
              {
                fact_id: 'F1',
                about: 'r1',
                kind: 'lasting',
                adds: 'yes',
                new: [
                  {
                    entry_key: 'recovered-rule',
                    title: '恢复规则',
                    body: '首轮失败后补跑成功落库',
                    extra: { wrong: 'a', right: 'b' },
                  },
                ],
              },
            ],
          })
        }),
        adjudicateDedup: vi.fn(async () => '{"action":"keep"}'),
      },
    })

    const p1 = pipeline.updateL1FromTask({
      projectId: 'proj-a',
      taskId: 't_1',
      bucket: 'calibration',
    })
    // 4 个并发提交应全部合并到同一个 pending 补跑 Promise
    const pending = [
      pipeline.updateL1FromTask({ projectId: 'proj-a', taskId: 't_1', bucket: 'calibration' }),
      pipeline.updateL1FromTask({ projectId: 'proj-a', taskId: 't_1', bucket: 'calibration' }),
      pipeline.updateL1FromTask({ projectId: 'proj-a', taskId: 't_1', bucket: 'calibration' }),
      pipeline.updateL1FromTask({ projectId: 'proj-a', taskId: 't_1', bucket: 'calibration' }),
    ]
    expect(new Set(pending).size).toBe(1)

    releaseFirst()
    const [r1, r2] = await Promise.all([p1, pending[0]!])
    expect(r1.status).toBe('failed')
    expect(r2.status).toBe('completed')
    expect(r2.appliedCount).toBe(1)
    expect(calls).toBe(2)

    // 静态架构守卫：src/memory/*.ts 禁止依赖 lark / harness / git / flows / agents
    // 同时覆盖静态 import、动态 import() 与 require()，并允许无尾斜杠的裸模块名
    const memDir = resolve(process.cwd(), 'src', 'memory')
    const files = readdirSync(memDir).filter((f) => f.endsWith('.ts'))
    const forbiddenRe = /(?:from|import\s*\(|require\s*\()\s*['"][^'"]*(?:lark|harness|git|flows|agents)(?:\/[^'"]*)?['"]/
    for (const file of files) {
      const content = readFileSync(join(memDir, file), 'utf8')
      expect(forbiddenRe.test(content), `${file} violates dependency boundary`).toBe(false)
    }

    // 守卫自身必须真能拦住三种写法，否则等于没测
    const samples = [
      "import { x } from '../lark/client.js'",
      "import { y } from '../harness'",
      "const m = await import('../git/index.js')",
      "const z = require('../flows/runner')",
    ]
    for (const sample of samples) {
      expect(forbiddenRe.test(sample), `guard failed to catch: ${sample}`).toBe(true)
    }
    // 不误伤自身与合法的同名前缀模块
    expect(forbiddenRe.test("import type { T } from '../session/transcript.js'")).toBe(false)
  })
})

