import { describe, expect, it } from 'vitest'
import type { CandidateFact, MemoryEntry } from '../../src/memory/types.js'
import {
  parseDedupDecision,
  parseFactVerdict,
  parsePruneDecision,
  stripThinkingAndFences,
  translateVerdictsToOps,
} from '../../src/memory/verdict.js'

const REF_1 = {
  kind: 'task_turn' as const,
  project_id: 'proj-a',
  task_id: 't_1',
  turn_seq: 1,
  ts: '2026-11-25T01:00:00.000Z',
}

const REF_2 = {
  kind: 'task_turn' as const,
  project_id: 'proj-a',
  task_id: 't_1',
  turn_seq: 2,
  ts: '2026-11-25T01:05:00.000Z',
}

const ACTIVE_ENTRY: MemoryEntry = {
  id: 'mem_existing_1',
  bucket: 'calibration',
  entryKey: 'ledger-sync-port',
  title: 'ledger-sync 端口',
  body: 'ledger-sync 监听 8443 端口',
  extra: { wrong: '以为监听 8080', right: '实际监听 8443' },
  status: 'active',
  supersededBy: null,
  invalidatedReason: null,
  proofCount: 1,
  sourceRefs: [REF_1],
  createdAt: REF_1.ts,
  updatedAt: REF_1.ts,
}

describe('memory/verdict (T1 纯函数)', () => {
  it('MEM-VRD-01: 剥离推理模型 <think> 块（含未闭合）与 Markdown 代码围栏', () => {
    const raw = `<think>先分析一下这两条事实...</think>
\`\`\`json
{
  "facts": [
    {
      "fact_id": "F1",
      "about": "stone",
      "kind": "lasting",
      "existing": [],
      "adds": "yes",
      "new": [
        {
          "entry_key": "stone-robot",
          "title": "石头指扫地机器人",
          "body": "用户说的石头指石头扫地机器人而非自然界石头",
          "extra": { "wrong": "自然界石头", "right": "石头扫地机器人" }
        }
      ]
    }
  ]
}
\`\`\``

    const parsed = parseFactVerdict(raw)
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.payload.facts).toHaveLength(1)
      expect(parsed.payload.facts[0]?.fact_id).toBe('F1')
    }

    const unclosed = stripThinkingAndFences('{"action":"keep"}<thinking>truncated reasoning')
    expect(unclosed).toBe('{"action":"keep"}')
  })

  it('MEM-VRD-02: momentary 噪音即使误填 adds=yes 与 new 也强制丢弃', () => {
    const candidates: CandidateFact[] = [
      { factId: 'F1', text: '好的收到谢谢', sourceRef: REF_1, ts: REF_1.ts },
    ]
    const result = translateVerdictsToOps({
      bucket: 'calibration',
      activeEntries: [],
      candidates,
      payload: {
        facts: [
          {
            fact_id: 'F1',
            about: 'user',
            kind: 'momentary',
            existing: [],
            adds: 'yes',
            new: [
              {
                entry_key: 'user-said-thanks',
                title: '用户说了谢谢',
                body: '用户回复好的收到谢谢',
                extra: { wrong: 'a', right: 'b' },
              },
            ],
          },
        ],
      },
    })

    expect(result.ops).toHaveLength(0)
    expect(result.dropped).toHaveLength(1)
    expect(result.dropped[0]?.reason).toContain('momentary')
  })

  it('MEM-VRD-03: 近似标识符主语不匹配（ledger-sync vs ledger-sink）拦截误改', () => {
    const candidates: CandidateFact[] = [
      { factId: 'F2', text: 'ledger-sink 监听 9000', sourceRef: REF_2, ts: REF_2.ts },
    ]
    const result = translateVerdictsToOps({
      bucket: 'calibration',
      activeEntries: [ACTIVE_ENTRY],
      candidates,
      payload: {
        facts: [
          {
            fact_id: 'F2',
            about: 'ledger-sink',
            kind: 'lasting',
            existing: [
              {
                entry_key: 'ledger-sync-port',
                existing_about: 'ledger-sync',
                effect: 'changes',
                merged_title: 'ledger-sync 端口',
                merged_body: '现为 9000；此前为 8443',
              },
            ],
            adds: 'no',
            new: [],
          },
        ],
      },
    })

    expect(result.ops).toHaveLength(0)
    expect(result.dropped.some((d) => d.reason.includes('confusable subject mismatch'))).toBe(true)
  })

  it('MEM-VRD-04: repeats / changes / ends 准确翻译为 merge / supersede / invalidate', () => {
    const candidates: CandidateFact[] = [
      { factId: 'F2', text: '再次确认监听 8443', sourceRef: REF_2, ts: REF_2.ts },
    ]

    const repeatRes = translateVerdictsToOps({
      bucket: 'calibration',
      activeEntries: [ACTIVE_ENTRY],
      candidates,
      payload: {
        facts: [
          {
            fact_id: 'F2',
            about: 'ledger-sync',
            kind: 'lasting',
            existing: [
              {
                entry_key: 'ledger-sync-port',
                existing_about: 'ledger-sync',
                effect: 'repeats',
              },
            ],
            adds: 'no',
            new: [],
          },
        ],
      },
    })
    expect(repeatRes.ops[0]?.op).toBe('merge')

    const changeRes = translateVerdictsToOps({
      bucket: 'calibration',
      activeEntries: [ACTIVE_ENTRY],
      candidates,
      payload: {
        facts: [
          {
            fact_id: 'F2',
            about: 'ledger-sync',
            kind: 'lasting',
            existing: [
              {
                entry_key: 'ledger-sync-port',
                existing_about: 'ledger-sync',
                effect: 'changes',
                merged_title: 'ledger-sync 端口变更',
                merged_body: '现监听 9443；此前监听 8443',
                merged_extra: { wrong: '8443', right: '9443' },
              },
            ],
            adds: 'no',
            new: [],
          },
        ],
      },
    })
    expect(changeRes.ops[0]?.op).toBe('supersede')

    const endRes = translateVerdictsToOps({
      bucket: 'calibration',
      activeEntries: [ACTIVE_ENTRY],
      candidates,
      payload: {
        facts: [
          {
            fact_id: 'F2',
            about: 'ledger-sync',
            kind: 'lasting',
            existing: [
              {
                entry_key: 'ledger-sync-port',
                existing_about: 'ledger-sync',
                effect: 'ends',
                merged_body: '服务已下线',
              },
            ],
            adds: 'no',
            new: [],
          },
        ],
      },
    })
    expect(endRes.ops[0]?.op).toBe('invalidate')
  })

  it('MEM-VRD-05: 同批冲突后胜前，且 same_as_fact 折叠到较早新建条目', () => {
    const candidates: CandidateFact[] = [
      { factId: 'F1', text: '字体用宋体', sourceRef: REF_1, ts: REF_1.ts },
      { factId: 'F2', text: '改成微软雅黑', sourceRef: REF_2, ts: REF_2.ts },
    ]
    const conflictRes = translateVerdictsToOps({
      bucket: 'collaboration-preferences',
      activeEntries: [],
      candidates,
      payload: {
        facts: [
          {
            fact_id: 'F1',
            about: 'font',
            kind: 'lasting',
            adds: 'yes',
            new: [
              {
                entry_key: 'ppt-font',
                title: 'PPT 字体',
                body: '统一使用宋体',
                extra: { severity: 'hard', applies_to: ['worker'] },
              },
            ],
          },
          {
            fact_id: 'F2',
            about: 'font',
            kind: 'lasting',
            adds: 'yes',
            new: [
              {
                entry_key: 'ppt-font',
                title: 'PPT 字体',
                body: '现为微软雅黑；此前曾定为宋体',
                extra: { severity: 'hard', applies_to: ['worker'] },
              },
            ],
          },
        ],
      },
    })
    expect(conflictRes.ops).toHaveLength(1)
    expect(conflictRes.ops[0]?.op === 'add' && conflictRes.ops[0].body).toBe(
      '现为微软雅黑；此前曾定为宋体',
    )

    const foldRes = translateVerdictsToOps({
      bucket: 'collaboration-preferences',
      activeEntries: [],
      candidates,
      payload: {
        facts: [
          {
            fact_id: 'F1',
            about: 'font',
            kind: 'lasting',
            adds: 'yes',
            new: [
              {
                entry_key: 'ppt-font',
                title: 'PPT 字体',
                body: '统一使用微软雅黑',
                extra: { severity: 'hard', applies_to: ['worker'] },
              },
            ],
          },
          {
            fact_id: 'F2',
            about: 'font',
            kind: 'lasting',
            adds: 'no',
            new: [],
            same_as_fact: 'F1',
          },
        ],
      },
    })
    expect(foldRes.ops).toHaveLength(1)
    expect(foldRes.foldedFacts).toEqual([
      { factId: 'F2', intoFactId: 'F1', entryKey: 'ppt-font' },
    ])
  })

  it('MEM-VRD-06: 1-by-1 去重仲裁 Fail-Closed（大小写归一，异常/缺失/非标量一律默认 keep）', () => {
    const merged = parseDedupDecision(
      '{"action": " Merge ", "merged_title": "合并标题", "merged_body": "合并正文", "reason": "同义"}',
    )
    expect(merged.action).toBe('merge')
    expect(merged.mergedBody).toBe('合并正文')

    expect(parseDedupDecision('not json at all').action).toBe('keep')
    expect(parseDedupDecision({ action: [] }).action).toBe('keep')
    expect(parseDedupDecision({ reason: 'missing action' }).action).toBe('keep')
    expect(parseDedupDecision({ action: 'merge', merged_body: '' }).action).toBe('keep')
    expect(parseDedupDecision({ action: 'delete' }).action).toBe('keep')
  })

  it('MEM-VRD-04: prune 同时接受 invalidate 与同义词 prune（历史上只认前者导致静默不淘汰）', () => {
    expect(parsePruneDecision('{"action":"invalidate","reason":"已被推翻"}')).toEqual({
      action: 'invalidate',
      reason: '已被推翻',
    })
    expect(parsePruneDecision('{"action":"prune","reason":"已细化"}').action).toBe(
      'invalidate',
    )
    expect(parsePruneDecision('{"action":" PRUNE "}').action).toBe('invalidate')
    // Fail-Closed：其余一律 keep
    expect(parsePruneDecision('{"action":"keep"}').action).toBe('keep')
    expect(parsePruneDecision('{"action":"delete"}').action).toBe('keep')
    expect(parsePruneDecision('not json').action).toBe('keep')
  })
})
