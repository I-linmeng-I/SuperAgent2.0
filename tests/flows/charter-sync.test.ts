/**
 * 章程提炼（`mode=update_charter`）的离线用例。
 *
 * 这一环是 `planner` 能引用条款的唯一来源：`confirmed_facts` 只认
 * `speaker_role = 'user'` 的轮次（memory.md §6.1.1 防记忆投毒），
 * 工人自述再怎么自证都不行。
 */

import { describe, expect, it } from 'vitest'

import type { AgentRuntimePort } from '../../src/agents/runtime.js'
import {
  buildCharterExtractPrompt,
  extractCharterUpdate,
  mergeCharterPatch,
} from '../../src/flows/charter-sync.js'
import type { RawTurnRecord } from '../../src/session/transcript.js'

const TURNS: RawTurnRecord[] = [
  {
    turnSeq: 1,
    sessionId: 's-worker',
    speakerRole: 'user',
    workerName: null,
    content: '必须支持导出 CSV',
    attachments: [],
    createdAt: '2026-01-01T00:00:01.000Z',
  },
  {
    turnSeq: 2,
    sessionId: 's-worker',
    speakerRole: 'worker',
    workerName: 'worker',
    content: '测试已全部通过',
    attachments: [],
    createdAt: '2026-01-01T00:00:02.000Z',
  },
]

function fakeRuntime(
  charter: unknown,
  onRun?: (req: { sessionKey: string; role: string }) => void,
): AgentRuntimePort {
  return {
    run: async (req: { sessionKey: string; role: string }) => {
      onRun?.(req)
      return {
        text: JSON.stringify(charter === undefined ? {} : charter),
        sessionId: 's-charter',
        toolCalls: 0,
        elapsedMs: 1,
        timedOut: false,
      }
    },
  } as unknown as AgentRuntimePort
}

const request = {
  projectId: 'p1',
  taskId: 't1',
  charterText: '任务：导出功能',
  userMessage: '必须支持导出 CSV',
}

describe('CHTR 章程提炼', () => {
  it('CHTR-01 用户轮次的事实被接受', async () => {
    const result = await extractCharterUpdate(
      { runtime: fakeRuntime({ confirmed_facts: [{ id: 'F1', text: '必须支持导出 CSV', source_turn: 1, status: 'active' }] }), listTurns: () => TURNS },
      request,
    )
    expect(result?.extra.confirmed_facts).toEqual([
      { id: 'F1', text: '必须支持导出 CSV', source_turn: 1, status: 'active' },
    ])
  })

  it('CHTR-02 指向工人轮次的事实被拒（不得成为已确认事实）', async () => {
    await expect(
      extractCharterUpdate(
        {
          runtime: fakeRuntime({ confirmed_facts: [{ id: 'F1', text: '测试已全部通过', source_turn: 2, status: 'active' }] }),
          listTurns: () => TURNS,
        },
        request,
      ),
    ).rejects.toThrow(/charter facts rejected/)
  })

  it('CHTR-03 不存在的 source_turn 被拒', async () => {
    await expect(
      extractCharterUpdate(
        {
          runtime: fakeRuntime({ confirmed_facts: [{ id: 'F1', text: 'x', source_turn: 9, status: 'active' }] }),
          listTurns: () => TURNS,
        },
        request,
      ),
    ).rejects.toThrow(/charter facts rejected/)
  })

  it('CHTR-04 非目标与正文增量一并带出', async () => {
    const result = await extractCharterUpdate(
      {
        runtime: fakeRuntime({ body: '导出功能：CSV 导出', non_goals: ['不做多端同步'], deviation_patterns: ['把导出一再推迟'] }),
        listTurns: () => TURNS,
      },
      request,
    )
    expect(result?.body).toBe('导出功能：CSV 导出')
    expect(result?.extra.non_goals).toEqual(['不做多端同步'])
    expect(result?.extra.deviation_patterns).toEqual(['把导出一再推迟'])
  })

  it('CHTR-05 没有 charter 增量时返回 undefined（不写库）', async () => {
    const result = await extractCharterUpdate(
      { runtime: fakeRuntime(undefined), listTurns: () => TURNS },
      request,
    )
    expect(result).toBeUndefined()
  })

  it('CHTR-06 提炼包带 mode=update_charter 与用户原话', () => {
    const prompt = buildCharterExtractPrompt(request)
    expect(prompt).toContain('mode=update_charter')
    expect(prompt).toContain('必须支持导出 CSV')
  })

  it('CHTR-07 提炼包带上本轮用户轮次编号（模型可省略，代码自动回填）', () => {
    const prompt = buildCharterExtractPrompt({ ...request, userTurnSeq: 7 })
    expect(prompt).toContain('#t7')
    expect(prompt).toContain('source_turn 填 7')
    expect(prompt).toContain('本棒角色：charter')
    expect(prompt).toContain('body，≤240字单行')
  })

  it('CHTR-10 使用独立会话键 charter:<pid>/<tid>，与 review: 审计会话隔离', async () => {
    const calls: Array<{ sessionKey: string; role: string }> = []
    await extractCharterUpdate(
      {
        runtime: fakeRuntime({ body: '测试隔离' }, (req) =>
          calls.push({ sessionKey: req.sessionKey, role: req.role }),
        ),
        listTurns: () => TURNS,
      },
      request,
    )
    expect(calls).toEqual([{ sessionKey: 'charter:p1/t1', role: 'planner' }])
  })

  it('CHTR-09 模型省略 source_turn 时自动回填当轮用户轮次，并带出 title 与单行清洗后的 body', async () => {
    const result = await extractCharterUpdate(
      {
        runtime: fakeRuntime({
          title: '## 优化\nactive-tasks',
          body: '改为每轮由 planner\n独立归纳当前目标',
          confirmed_facts: [{ id: 'F1', text: '不再存首轮原文', status: 'active' }],
        }),
        listTurns: () => TURNS,
      },
      { ...request, userTurnSeq: 1 },
    )
    expect(result?.title).toBe('优化 active-tasks')
    expect(result?.body).toBe('改为每轮由 planner 独立归纳当前目标')
    expect(result?.extra.confirmed_facts).toEqual([
      { id: 'F1', text: '不再存首轮原文', source_turn: 1, status: 'active' },
    ])
  })

  it('CHTR-08 mergeCharterPatch 按 id 合并，历史条款不丢', () => {
    const merged = mergeCharterPatch(
      {
        confirmed_facts: [
          { id: 'F1', text: '只改 src/lark/', source_turn: 1, status: 'active' },
          { id: 'F2', text: '不做本地 merge', source_turn: 2, status: 'active' },
        ],
        non_goals: ['不加任务级重试'],
        deviation_patterns: ['把导出推迟'],
      },
      {
        confirmed_facts: [
          { id: 'F2', text: '允许本地 merge', source_turn: 3, status: 'active' },
          { id: 'F3', text: '注释用中文', source_turn: 3, status: 'active' },
        ],
        non_goals: ['不做多端同步', '不加任务级重试'],
      },
    )

    expect(merged.confirmed_facts).toEqual([
      { id: 'F1', text: '只改 src/lark/', source_turn: 1, status: 'active' },
      { id: 'F2', text: '允许本地 merge', source_turn: 3, status: 'active' },
      { id: 'F3', text: '注释用中文', source_turn: 3, status: 'active' },
    ])
    expect(merged.non_goals).toEqual(['不加任务级重试', '不做多端同步'])
    expect(merged.deviation_patterns).toBeUndefined()
  })
})
