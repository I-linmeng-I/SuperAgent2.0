/**
 * `memory-agent` 的输入投影（docs/memory.md §6.6）。
 *
 * 判据字段（`extra`）与 `updated_at` 必须出现在模型输入里：提示词的多条硬规则
 * （dedup 的 severity / intervention 红线、workflow 对账、旧事实防倒灌）都依赖它们。
 * 不投影的话模型只看得到正文，规则形同虚设。
 */

import { describe, expect, it } from 'vitest'

import {
  buildConsolidatePrompt,
  createMemoryAgent,
} from '../../src/agents/memory-agent.js'
import type { AgentRuntimePort } from '../../src/agents/runtime.js'
import type { MemoryEntry } from '../../src/memory/index.js'
import { BUCKET_MISSIONS } from '../../src/memory/index.js'

const TS = '2026-11-25T01:00:00.000Z'

function entry(over: Partial<MemoryEntry>): MemoryEntry {
  return {
    id: 'mem_1',
    bucket: 'collaboration-habits',
    entryKey: 'comment-language',
    title: '注释用中文',
    body: '所有代码注释一律用中文',
    extra: { severity: 'hard', applies_to: ['worker'] },
    status: 'active',
    supersededByKey: null,
    invalidatedReason: null,
    proofCount: 1,
    sourceRefs: [{ kind: 'l1_entry', project_id: 'p1', entry_id: 'l1_1' }],
    origin: 'user',
    createdAt: TS,
    updatedAt: TS,
    ...over,
  }
}

function fakeRuntime(): { runtime: AgentRuntimePort; prompts: string[] } {
  const prompts: string[] = []
  const runtime = {
    run: async (req: { prompt: string }) => {
      prompts.push(req.prompt)
      return {
        text: '{"facts":[]}',
        sessionId: 's1',
        toolCalls: 0,
        elapsedMs: 1,
        timedOut: false,
      }
    },
  } as unknown as AgentRuntimePort
  return { runtime, prompts }
}

describe('MEM-AGT 输入投影', () => {
  it('active 条目带 severity / applies_to / updated_at', () => {
    const prompt = buildConsolidatePrompt({
      mode: 'consolidate',
      scope: 'L1',
      bucket: 'collaboration-preferences',
      mission: BUCKET_MISSIONS['collaboration-preferences'],
      activeEntries: [entry({ bucket: 'collaboration-preferences' })],
      candidates: [],
      capacityHint: '1/30',
    })

    expect(prompt).toContain('severity=hard')
    expect(prompt).toContain('applies_to=[worker]')
    expect(prompt).toContain(`updated_at=${TS}`)
  })

  it('workflow 条目带 is_entry / expected_output / hands_off_to / max_reject_rounds', () => {
    const prompt = buildConsolidatePrompt({
      mode: 'consolidate',
      scope: 'L1',
      bucket: 'workflow',
      mission: BUCKET_MISSIONS.workflow,
      activeEntries: [
        entry({
          bucket: 'workflow',
          entryKey: 'writer',
          extra: {
            role: 'writer',
            is_entry: true,
            expected_output: '代码+测试',
            hands_off_to: ['checker'],
            max_reject_rounds: 2,
          },
        }),
      ],
      candidates: [],
      capacityHint: '1/30',
    })

    expect(prompt).toContain('role=writer')
    expect(prompt).toContain('is_entry=true')
    expect(prompt).toContain('hands_off_to=[checker]')
    expect(prompt).toContain('max_reject_rounds=2')
  })

  it('user-profile 条目带 domain / intervention，calibration 带 wrong / right', () => {
    const prompt = buildConsolidatePrompt({
      mode: 'consolidate',
      scope: 'L2',
      bucket: 'user-profile',
      mission: BUCKET_MISSIONS['user-profile'],
      activeEntries: [
        entry({
          bucket: 'user-profile',
          extra: { domain: 'git', intervention: 'must_ask' },
        }),
        entry({
          id: 'mem_2',
          bucket: 'calibration',
          entryKey: 'term-a',
          extra: { wrong: '旧口径', right: '新口径' },
        }),
      ],
      candidates: [],
      capacityHint: '2/30',
    })

    expect(prompt).toContain('domain=git')
    expect(prompt).toContain('intervention=must_ask')
    expect(prompt).toContain('wrong=旧口径')
    expect(prompt).toContain('right=新口径')
  })

  it('dedup 仲裁同样带判据（比较 severity 与 applies_to 的前提）', async () => {
    const { runtime, prompts } = fakeRuntime()
    const agent = createMemoryAgent({ runtime, projectId: 'p1' })

    await agent.adjudicateDedup({
      mode: 'dedup_adjudicate',
      scope: 'L2',
      bucket: 'collaboration-habits',
      left: entry({ entryKey: 'a' }),
      right: entry({ entryKey: 'b', extra: { severity: 'soft', applies_to: ['planner'] } }),
    })

    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('severity=hard')
    expect(prompts[0]).toContain('severity=soft')
    expect(prompts[0]).toContain('applies_to=[planner]')
  })

  it('归纳调用走一次性会话（ephemeral），不累积历史', async () => {
    const seen: Array<{ ephemeral?: boolean; sessionKey: string }> = []
    const runtime = {
      run: async (req: { ephemeral?: boolean; sessionKey: string }) => {
        seen.push({ ...(req.ephemeral === undefined ? {} : { ephemeral: req.ephemeral }), sessionKey: req.sessionKey })
        return { text: '{"facts":[]}', sessionId: 's1', toolCalls: 0, elapsedMs: 1, timedOut: false }
      },
    } as unknown as AgentRuntimePort
    const agent = createMemoryAgent({ runtime, projectId: 'p1' })

    await agent.consolidate({
      mode: 'consolidate',
      scope: 'L1',
      bucket: 'calibration',
      mission: BUCKET_MISSIONS.calibration,
      activeEntries: [],
      candidates: [],
      capacityHint: '0/30',
    })

    expect(seen[0]?.ephemeral).toBe(true)
    expect(seen[0]?.sessionKey).toBe('memory:p1')
  })
})
