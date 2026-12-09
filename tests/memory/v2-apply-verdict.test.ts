/**
 * 记忆层核心写校验与翻译测试（v2：`apply.ts` + `verdict.ts`）。
 */

import { describe, expect, it } from 'vitest'
import {
  PROJECT_POSITION_ENTRY_KEY,
  parseCompactBucket,
  parseFactVerdict,
  planMemoryBatch,
  translateCompactToOps,
  translateVerdictsToOps,
  type CandidateFact,
  type MemoryEntry,
  type SourceRef,
} from '../../src/memory/index.js'

const REF1: SourceRef = {
  kind: 'task_turn',
  project_id: 'p1',
  task_id: 't1',
  turn_seq: 1,
  ts: '2026-12-03T10:00:00.000Z',
}

const REF2: SourceRef = {
  kind: 'task_turn',
  project_id: 'p1',
  task_id: 't1',
  turn_seq: 2,
  ts: '2026-12-03T10:05:00.000Z',
}

const REF_OLD: SourceRef = {
  kind: 'task_turn',
  project_id: 'p1',
  task_id: 't2',
  turn_seq: 1,
  ts: '2026-12-03T09:50:00.000Z',
}

function makeEntry(over: Partial<MemoryEntry> & Pick<MemoryEntry, 'bucket' | 'entryKey' | 'title' | 'body' | 'extra'>): MemoryEntry {
  return {
    id: `mem_${over.entryKey}`,
    status: 'active',
    supersededByKey: null,
    invalidatedReason: null,
    proofCount: 1,
    sourceRefs: [REF1],
    createdAt: REF1.ts,
    updatedAt: REF1.ts,
    ...over,
  }
}

describe('apply.ts 硬校验与保护规则', () => {
  it('按新 5 桶 + extra.kind 硬校验，拒绝 workflow.role !== entry_key', () => {
    const ok = planMemoryBatch([], {
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: PROJECT_POSITION_ENTRY_KEY,
          title: '项目定位',
          body: '面向中小团队的飞书工单自动化引擎。',
          extra: { kind: 'fact', wrong: '项目定位尚未成文', right: '飞书工单自动化引擎' },
          source_ref: REF1,
        },
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: 'comment-zh',
          title: '注释一律中文',
          body: '所有代码注释必须使用简体中文。',
          extra: { kind: 'habit', severity: 'hard' },
          source_ref: REF1,
        },
      ],
    })
    expect(ok.accepted).toBe(true)

    const badWf = planMemoryBatch([], {
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'workflow',
          entry_key: 'writer',
          title: '编写者',
          body: '负责编写代码',
          extra: {
            role: 'coder',
            is_entry: true,
            expected_output: '代码',
            hands_off_to: ['reviewer'],
            max_reject_rounds: 2,
          },
          source_ref: REF1,
        },
      ],
    })
    expect(badWf.accepted).toBe(false)
    if (!badWf.accepted) expect(badWf.reason).toContain('must equal entry_key')
  })

  it('全桶正文（含 active-tasks）均要求单行 <=240 字，拒绝换行与超长', () => {
    const multilineTask = planMemoryBatch([], {
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'task_lifecycle',
      caller: 'flow',
      ops: [
        {
          op: 'add',
          bucket: 'active-tasks',
          entry_key: 't1',
          title: '任务',
          body: '第一行\n第二行',
          extra: {
            task_id: 't1',
            topic_id: 'omt_1',
            chat_id: 'oc_1',
            root_message_id: 'om_1',
            worker_session_id: 's1',
            phase: 'active',
            current_agent: 'worker',
            next_step: '',
            confirmed_facts: [],
            non_goals: [],
            counters: { auto_restart: 0, reject_streak: 0, gate_fail_streak: 0 },
            deviation_patterns: [],
          },
          source_ref: REF1,
        },
      ],
    })
    expect(multilineTask.accepted).toBe(false)

    const summaryBatch = planMemoryBatch([], {
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'task_lifecycle',
      caller: 'flow',
      ops: [
        {
          op: 'add',
          bucket: 'project-memory',
          entry_key: 'multi-line-summary',
          title: '多行摘要',
          body: '第一段\n第二段',
          extra: { kind: 'habit', severity: 'soft' },
          source_ref: REF1,
        },
      ],
    })
    expect(summaryBatch.accepted).toBe(false)
  })

  it('memory_agent 硬禁止 invalidate project-position，flow/manual 允许', () => {
    const pos = makeEntry({
      bucket: 'project-memory',
      entryKey: PROJECT_POSITION_ENTRY_KEY,
      title: '项目定位',
      body: '自动化工厂',
      extra: { kind: 'fact', wrong: '未定', right: '自动化工厂' },
    })

    const blocked = planMemoryBatch([pos], {
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'maintenance',
      caller: 'memory_agent',
      ops: [
        {
          op: 'invalidate',
          bucket: 'project-memory',
          entry_key: PROJECT_POSITION_ENTRY_KEY,
          reason: '尝试误删',
        },
      ],
    })
    expect(blocked.accepted).toBe(false)

    const allowed = planMemoryBatch([pos], {
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'manual',
      caller: 'flow',
      ops: [
        {
          op: 'invalidate',
          bucket: 'project-memory',
          entry_key: PROJECT_POSITION_ENTRY_KEY,
          reason: '用户 /reinit 重置',
        },
      ],
    })
    expect(allowed.accepted).toBe(true)
  })

  it('repeats (merge) 放行较早时间戳证据累加，supersede 严格拦截旧事实倒灌', () => {
    const existing = makeEntry({
      bucket: 'project-memory',
      entryKey: 'comment-zh',
      title: '注释一律中文',
      body: '所有代码注释必须用中文。',
      extra: { kind: 'habit', severity: 'hard' },
      updatedAt: REF2.ts,
      sourceRefs: [REF2],
    })

    const mergeRes = planMemoryBatch([existing], {
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'merge',
          bucket: 'project-memory',
          entry_key: 'comment-zh',
          body: existing.body,
          source_ref: REF_OLD,
        },
      ],
    })
    expect(mergeRes.accepted).toBe(true)
    if (mergeRes.accepted) {
      expect(mergeRes.nextActive[0]!.proofCount).toBe(2)
      // updatedAt 不回拨
      expect(mergeRes.nextActive[0]!.updatedAt).toBe(REF2.ts)
    }

    const supRes = planMemoryBatch([existing], {
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'supersede',
          bucket: 'project-memory',
          entry_key: 'comment-zh',
          title: '注释一律英文',
          body: '所有代码注释改用英文。',
          extra: { kind: 'habit', severity: 'hard' },
          reason: '旧轮倒灌',
          source_ref: REF_OLD,
        },
      ],
    })
    expect(supRes.accepted).toBe(false)
    if (!supRes.accepted) expect(supRes.reason).toContain('backfill rejected')
  })

  it('auditor-identity 允许在 L2 直接使用 task_turn 溯源', () => {
    const res = planMemoryBatch([], {
      scope: 'L2',
      trigger_source: 'task_lifecycle',
      ops: [
        {
          op: 'add',
          bucket: 'auditor-identity',
          entry_key: 'no-copy-nitpick',
          title: '纯文案微调不打回',
          body: '仅涉及文案微调且未违背硬红线时直接放行，不打回。',
          extra: { kind: 'calibration' },
          source_ref: REF1,
        },
      ],
    })
    expect(res.accepted).toBe(true)
  })
})

describe('verdict.ts 翻译与整桶整理校验', () => {
  it('同批连续改口自动折叠为后胜前并累加 sourceRefs，忽略 context 工人轮次', () => {
    const existing = makeEntry({
      bucket: 'project-memory',
      entryKey: 'comment-lang',
      title: '注释语言',
      body: '注释一律英文。',
      extra: { kind: 'habit', severity: 'hard' },
    })
    const candidates: CandidateFact[] = [
      { factId: 'F0', text: '工人自述', ts: REF1.ts, role: 'context', sourceRef: REF1 },
      { factId: 'F1', text: '注释改中文', ts: REF1.ts, role: 'user', sourceRef: REF1 },
      { factId: 'F2', text: '还是函数注释中文行内英文', ts: REF2.ts, role: 'user', sourceRef: REF2 },
    ]
    const raw = JSON.stringify({
      facts: [
        {
          fact_id: 'F0',
          about: 'worker',
          kind: 'lasting',
          ops: [
            {
              bucket: 'project-memory',
              action: 'add',
              entry_key: 'worker-guess',
              title: '猜测',
              body: '不该入库',
              extra: { kind: 'habit', severity: 'soft' },
            },
            {
              bucket: 'project-memory',
              action: 'add',
              entry_key: 'worker-feature-spec',
              title: '工人汇报的功能规格',
              body: '按钮点击后先杀旧进程再重启。',
              extra: { kind: 'fact', wrong: '此前未明确', right: '按钮先杀旧进程' },
            },
          ],
        },
        {
          fact_id: 'F1',
          about: '注释语言',
          kind: 'lasting',
          ops: [
            {
              bucket: 'project-memory',
              action: 'changes',
              entry_key: 'comment-lang',
              existing_about: '注释语言',
              title: '注释改中文',
              body: '所有注释改用中文。',
              extra: { kind: 'habit', severity: 'hard' },
              reason: '首次改口',
            },
          ],
        },
        {
          fact_id: 'F2',
          about: '注释语言',
          kind: 'lasting',
          ops: [
            {
              bucket: 'project-memory',
              action: 'changes',
              entry_key: 'comment-lang',
              existing_about: '注释语言',
              title: '中英混合注释',
              body: '函数注释用中文，行内注释用英文。',
              extra: { kind: 'habit', severity: 'hard' },
              reason: '最终改口',
            },
          ],
        },
      ],
    })

    const parsed = parseFactVerdict(raw)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    const translated = translateVerdictsToOps({
      allowedBuckets: new Set(['project-memory', 'auditor-identity']),
      activeEntries: [existing],
      candidates,
      payload: parsed.payload,
    })

    expect(translated.ops).toHaveLength(1)
    const op = translated.ops[0]!
    expect(op.op).toBe('supersede')
    if (op.op === 'supersede') {
      expect(op.body).toBe('函数注释用中文，行内注释用英文。')
      expect(op.extra_source_refs).toHaveLength(1)
    }
    const f0Dropped = translated.dropped.filter((d) => d.factId === 'F0')
    expect(f0Dropped).toHaveLength(2)
  })

  it('workflow 桶豁免近似标识符误杀，允许把占位 worker 替换为 writer -> reviewer', () => {
    const placeholder = makeEntry({
      bucket: 'workflow',
      entryKey: 'worker',
      title: '初始化占位',
      body: '占位角色',
      extra: {
        role: 'worker',
        is_entry: true,
        expected_output: '剧本',
        hands_off_to: ['worker'],
        max_reject_rounds: 0,
      },
    })
    const parsed = parseFactVerdict(
      JSON.stringify({
        facts: [
          {
            fact_id: 'F1',
            about: 'workflow',
            kind: 'lasting',
            ops: [
              {
                bucket: 'workflow',
                action: 'ends',
                entry_key: 'worker',
                existing_about: 'worker',
                reason: '替换为双角色',
              },
              {
                bucket: 'workflow',
                action: 'add',
                entry_key: 'writer',
                title: '编写者',
                body: '负责实现代码',
                extra: {
                  role: 'writer',
                  is_entry: true,
                  expected_output: '实现代码',
                  hands_off_to: ['reviewer'],
                  max_reject_rounds: 2,
                },
              },
            ],
          },
        ],
      }),
    )
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    const translated = translateVerdictsToOps({
      allowedBuckets: new Set(['workflow']),
      activeEntries: [placeholder],
      candidates: [{ factId: 'F1', text: '改成双角色', ts: REF1.ts, role: 'user', sourceRef: REF1 }],
      payload: parsed.payload,
    })

    expect(translated.dropped).toHaveLength(0)
    expect(translated.ops.map((o) => `${o.op}:${o.entry_key}`)).toEqual(['invalidate:worker', 'add:writer'])
  })

  it('compact_bucket 强护栏：保护 project-position、禁跨 kind 合并、hard 不降级、禁淘汰更新条目、禁 key 重叠', () => {
    const entries: MemoryEntry[] = [
      makeEntry({
        bucket: 'project-memory',
        entryKey: PROJECT_POSITION_ENTRY_KEY,
        title: '项目定位',
        body: '自动化工厂',
        extra: { kind: 'fact', wrong: '未定', right: '自动化工厂' },
      }),
      makeEntry({
        bucket: 'project-memory',
        entryKey: 'zh-1',
        title: '注释必须中文',
        body: '所有注释必须中文。',
        extra: { kind: 'habit', severity: 'hard' },
      }),
      makeEntry({
        bucket: 'project-memory',
        entryKey: 'zh-2',
        title: '注释尽量中文',
        body: '注释尽量使用中文。',
        extra: { kind: 'habit', severity: 'soft' },
        sourceRefs: [REF2],
      }),
      makeEntry({
        bucket: 'project-memory',
        entryKey: 'log-old',
        title: '纯文本日志',
        body: '日志使用纯文本格式。',
        extra: { kind: 'habit', severity: 'soft' },
        updatedAt: '2026-12-03T10:00:00.000Z',
      }),
      makeEntry({
        bucket: 'project-memory',
        entryKey: 'log-new',
        title: 'JSON 日志',
        body: '日志统一使用 JSON 格式。',
        extra: { kind: 'habit', severity: 'soft' },
        updatedAt: '2026-12-03T11:00:00.000Z',
      }),
      makeEntry({
        bucket: 'project-memory',
        entryKey: 'auth-fact',
        title: '鉴权方式',
        body: '鉴权使用飞书 OAuth。',
        extra: { kind: 'fact', wrong: 'JWT', right: '飞书 OAuth' },
      }),
    ]

    const parsed = parseCompactBucket(
      JSON.stringify({
        merges: [
          // 合法同 kind 合并，故意填 soft 测试强抬回 hard
          {
            keep_key: 'zh-1',
            drop_keys: ['zh-2'],
            title: '代码注释必须用中文',
            body: '所有代码注释必须使用中文。',
            extra: { kind: 'habit', severity: 'soft' },
            reason: '合并重复中文注释规则',
          },
          // 非法跨 kind 合并
          {
            keep_key: 'auth-fact',
            drop_keys: ['log-new'],
            title: '混在一起',
            body: '不应通过',
            extra: { kind: 'fact', wrong: 'a', right: 'b' },
            reason: '跨 kind',
          },
        ],
        obsolete: [
          // 合法淘汰旧条
          { drop_key: 'log-old', newer_key: 'log-new', reason: '被更新规则覆盖' },
          // 非法淘汰 project-position
          { drop_key: PROJECT_POSITION_ENTRY_KEY, newer_key: 'auth-fact', reason: '不应允许' },
        ],
        off_scope: [
          // 非法用 off_scope 删 project-position
          { drop_key: PROJECT_POSITION_ENTRY_KEY, reason: '试图误删定位' },
        ],
      }),
    )
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    const res = translateCompactToOps({
      bucket: 'project-memory',
      activeEntries: entries,
      payload: parsed.payload,
    })

    // 应产出：merge zh-1 + invalidate zh-2 + invalidate log-old
    expect(res.ops.map((o) => `${o.op}:${o.entry_key}`)).toEqual([
      'merge:zh-1',
      'invalidate:zh-2',
      'invalidate:log-old',
    ])
    const mergeOp = res.ops[0]!
    if (mergeOp.op === 'merge') {
      expect(mergeOp.extra?.severity).toBe('hard')
    }
    expect(res.dropped.some((d) => d.key === 'auth-fact')).toBe(true)
    expect(res.dropped.some((d) => d.key === PROJECT_POSITION_ENTRY_KEY)).toBe(true)
  })

  it('compact_bucket off_scope 清理误入库的踩坑与易过期 API 状态断言，但保留合法条目', () => {
    const entries: MemoryEntry[] = [
      makeEntry({
        bucket: 'project-memory',
        entryKey: 'tsx-fix-pitfall',
        title: 'tsx 报错修复',
        body: '跑测试报错 tsx 没安装，在 devDependencies 加上 tsx 即可解决。',
        extra: { kind: 'fact', wrong: '未明确', right: '加 tsx 依赖' },
      }),
      makeEntry({
        bucket: 'project-memory',
        entryKey: 'legacy-api-works',
        title: 'v1 接口可用',
        body: '第三方支付 v1/charge 接口目前实测可用，可以直接调用。',
        extra: { kind: 'fact', wrong: '未明确', right: 'v1/charge 可用' },
      }),
      makeEntry({
        bucket: 'project-memory',
        entryKey: 'zh-comments',
        title: '注释一律中文',
        body: '所有代码注释必须使用简体中文。',
        extra: { kind: 'habit', severity: 'hard' },
      }),
    ]

    const parsed = parseCompactBucket(
      JSON.stringify({
        merges: [],
        obsolete: [],
        off_scope: [
          { drop_key: 'tsx-fix-pitfall', reason: '报错踩坑/依赖安装修复，不应入长期记忆' },
          { drop_key: 'legacy-api-works', reason: '易过期外部 API 可用性断言，不应入长期记忆' },
        ],
      }),
    )
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return

    const res = translateCompactToOps({
      bucket: 'project-memory',
      activeEntries: entries,
      payload: parsed.payload,
    })
    expect(res.dropped).toHaveLength(0)
    expect(res.ops.map((o) => `${o.op}:${o.entry_key}`)).toEqual([
      'invalidate:tsx-fix-pitfall',
      'invalidate:legacy-api-works',
    ])
  })
})
