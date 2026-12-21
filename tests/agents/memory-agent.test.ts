/**
 * `createMemoryAgent` v2 四模式输入投影与无状态会话测试。
 */

import { describe, expect, it, vi } from 'vitest'
import {
  buildCompactBucketPrompt,
  buildConsolidateL1Prompt,
  buildConsolidateWorkflowPrompt,
  buildReconcileL1Prompt,
  buildRollupL2Prompt,
  createMemoryAgent,
} from '../../src/agents/memory-agent.js'
import type { AgentRunRequest, AgentRuntimePort } from '../../src/agents/runtime.js'
import type { CandidateFact, MemoryEntry } from '../../src/memory/index.js'

const BASE_REF = {
  kind: 'task_turn' as const,
  project_id: 'p1',
  task_id: 't1',
  turn_seq: 1,
  ts: '2026-12-03T10:00:00.000Z',
}

function entry(
  bucket: MemoryEntry['bucket'],
  entryKey: string,
  title: string,
  body: string,
  extra: Record<string, unknown>,
): MemoryEntry {
  return {
    id: `mem_${entryKey}`,
    bucket,
    entryKey,
    title,
    body,
    extra,
    status: 'active',
    supersededByKey: null,
    invalidatedReason: null,
    proofCount: 2,
    sourceRefs: [BASE_REF],
    createdAt: BASE_REF.ts,
    updatedAt: BASE_REF.ts,
  }
}

describe('memory-agent v2 提示词投影与调用契约', () => {
  it('consolidateL1 第 1 步纯提取不注入旧库正文，仅输出 project-position 状态与候选', () => {
    const candidates: CandidateFact[] = [
      {
        factId: 'F1',
        text: '工人总结的项目定位',
        ts: '2026-12-03T10:00:00.000Z',
        role: 'context',
        sourceRef: BASE_REF,
      },
      {
        factId: 'F2',
        text: '对，以后注释一律中文',
        ts: '2026-12-03T10:01:00.000Z',
        role: 'user',
        sourceRef: { ...BASE_REF, turn_seq: 2, ts: '2026-12-03T10:01:00.000Z' },
      },
    ]

    const prompt = buildConsolidateL1Prompt({
      activeProjectMemory: [
        entry('project-memory', 'project-position', '项目定位', '自动化工厂', {
          kind: 'fact',
          wrong: '项目定位尚未成文',
          right: '自动化工厂',
        }),
      ],
      activeAuditorIdentity: [
        entry('auditor-identity', 'no-nitpick', '文案微调不打回', '纯文案不打回', {
          kind: 'calibration',
        }),
      ],
      candidates,
      maxAdds: 5,
      projectMemorySoftLimit: 50,
    })

    expect(prompt).toContain('mode=consolidate_l1')
    expect(prompt).toContain('[project-position 状态] 已存在')
    expect(prompt).not.toContain('<active_project_memory>')
    expect(prompt).not.toContain('<active_auditor_identity>')
    expect(prompt).not.toContain('no-nitpick | 文案微调不打回')
    expect(prompt).toContain('[worker·仅作上下文参照]')
    expect(prompt).toContain('fact_id=F2')
  })

  it('reconcileL1 第 2 步对账注入活跃条目与第 1 步草案', () => {
    const prompt = buildReconcileL1Prompt({
      activeProjectMemory: [
        entry('project-memory', 'reply-lang', '回复语言', '默认中文回复', {
          kind: 'habit',
          severity: 'hard',
        }),
      ],
      activeAuditorIdentity: [
        entry('auditor-identity', 'no-nitpick', '文案微调不打回', '纯文案不打回', {
          kind: 'calibration',
        }),
      ],
      candidates: [
        {
          factId: 'F2',
          text: '以后所有回复一律简体中文短句',
          ts: '2026-12-03T10:01:00.000Z',
          role: 'user',
          sourceRef: { ...BASE_REF, turn_seq: 2, ts: '2026-12-03T10:01:00.000Z' },
        },
      ],
      draftFacts: [
        {
          fact_id: 'F2',
          about: '回复语言',
          kind: 'lasting',
          ops: [
            {
              bucket: 'project-memory',
              action: 'add',
              entry_key: 'reply-style',
              title: '简体中文短句',
              body: '所有回复使用简体中文短句',
              extra: { kind: 'habit', severity: 'hard' },
            },
          ],
        },
      ],
      maxAdds: 5,
      projectMemorySoftLimit: 50,
    })

    expect(prompt).toContain('mode=reconcile_l1')
    expect(prompt).toContain('<active_project_memory>')
    expect(prompt).toContain('reply-lang | 回复语言')
    expect(prompt).toContain('<active_auditor_identity>')
    expect(prompt).toContain('no-nitpick | 文案微调不打回')
    expect(prompt).toContain('<draft_facts>')
    expect(prompt).toContain('fact_id=F2')
  })

  it('consolidateWorkflow 投影完整工作流字段', () => {
    const prompt = buildConsolidateWorkflowPrompt({
      activeWorkflow: [
        entry('workflow', 'worker', '初始化占位', '占位', {
          role: 'worker',
          is_entry: true,
          expected_output: '按剧本推进',
          hands_off_to: ['worker'],
          max_reject_rounds: 0,
          bootstrap: true,
        }),
      ],
      candidates: [
        {
          factId: 'F1',
          text: '改成 writer 交接给 reviewer',
          ts: BASE_REF.ts,
          role: 'user',
          sourceRef: BASE_REF,
        },
      ],
    })

    expect(prompt).toContain('mode=consolidate_workflow')
    expect(prompt).toContain('is_entry=true')
    expect(prompt).toContain('hands_off_to=[worker]')
    expect(prompt).toContain('bootstrap=true')
  })

  it('rollupL2 透传 L1 extraSummary 与 L2 user-preferences 活跃条', () => {
    const prompt = buildRollupL2Prompt({
      activeUserPreferences: [
        entry('user-preferences', 'zh-reply', '中文回复', '全程简体中文', {
          kind: 'rule',
          severity: 'hard',
        }),
      ],
      candidates: [
        {
          factId: 'L1_1',
          text: '注释一律中文：代码注释必须使用中文',
          ts: BASE_REF.ts,
          role: 'user',
          extraSummary: 'kind=habit, severity=hard',
          sourceRef: { kind: 'l1_entry', project_id: 'p1', entry_id: 'mem_1' },
        },
      ],
      maxAdds: 5,
      userPreferencesSoftLimit: 40,
    })

    expect(prompt).toContain('mode=rollup_l2')
    expect(prompt).toContain('kind=rule, severity=hard')
    expect(prompt).toContain('kind=habit, severity=hard')
  })

  it('compactBucket 投影目标水位与全部活跃条，且所有调用走 ephemeral 无状态会话', async () => {
    const requests: AgentRunRequest[] = []
    const runtime: AgentRuntimePort = {
      run: vi.fn(async (req: AgentRunRequest) => {
        requests.push(req)
        return { text: '{"merges":[],"obsolete":[]}', sessionId: 's1', toolCalls: 0, elapsedMs: 1, timedOut: false }
      }),
      abort: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
      listRewindPoints: vi.fn(async () => ({ fileChangeTrackingEnabled: false, points: [] })),
      rewind: vi.fn(async () => ({ outcome: 'success' as const, restoredFiles: [], skippedFiles: [] })),
      restart: vi.fn(async () => undefined),
      progress: () => undefined,
    }

    const agent = createMemoryAgent({ runtime, projectId: 'p1', promptMarkdown: '# memory' })
    await agent.compactBucket({
      scope: 'L2',
      bucket: 'user-preferences',
      activeEntries: [
        entry('user-preferences', 'k1', '标题1', '正文1', { kind: 'rule', severity: 'hard' }),
      ],
      targetCount: 32,
    })

    expect(requests).toHaveLength(1)
    expect(requests[0]!.ephemeral).toBe(true)
    expect(requests[0]!.role).toBe('memory')
    expect(requests[0]!.prompt).toContain('mode=compact_bucket')
    expect(requests[0]!.prompt).toContain('<= 32')

    const standalone = buildCompactBucketPrompt({
      scope: 'L1',
      bucket: 'project-memory',
      activeEntries: [],
      targetCount: 40,
    })
    expect(standalone).toContain('L1 / project-memory')
  })
})
