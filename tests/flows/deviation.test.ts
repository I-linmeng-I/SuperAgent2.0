/**
 * ORC-DEV-01..03：偏离处置三情况与复述短轮
 * （docs/orchestration.md §7.2）。
 */

import { describe, expect, it } from 'vitest'

import type { RewindPoint, RewindPoints } from '../../src/harness/types.js'
import {
  buildRestartPrompt,
  resolveCaseOneRewind,
  resolveRestateVerdict,
} from '../../src/flows/deviation.js'
import { compileSessionSpec, RESTATE_READONLY_TOOLS } from '../../src/flows/spec.js'

function point(eventId: string): RewindPoint {
  return {
    eventId,
    userMessage: `u-${eventId}`,
    timestamp: '2026-11-28T00:00:00.000Z',
    canRestoreFiles: false,
    fileCount: 0,
    turnChangedFiles: false,
    linesAdded: 0,
    linesRemoved: 0,
    isAutopilotContinuation: false,
  }
}

function points(...ids: string[]): RewindPoints {
  return { fileChangeTrackingEnabled: true, points: ids.map(point) }
}

describe('ORC-DEV-01 情况 1 的回退点选择', () => {
  it('审计给的 id 在可回退列表内 → 直接用', () => {
    expect(
      resolveCaseOneRewind({
        plannerEventId: 'e2',
        fallbackEventId: 'e1',
        points: points('e1', 'e2'),
      }),
    ).toEqual({ kind: 'rewind', eventId: 'e2' })
  })

  it('审计给的 id 不在列表内 → 退到上一棒 entryEventId', () => {
    expect(
      resolveCaseOneRewind({
        plannerEventId: 'ghost',
        fallbackEventId: 'e1',
        points: points('e1', 'e2'),
      }),
    ).toEqual({ kind: 'rewind', eventId: 'e1' })
  })

  it('两个候选都不可用 → 转人工，不自造事件 id', () => {
    const result = resolveCaseOneRewind({
      plannerEventId: 'ghost-1',
      fallbackEventId: 'ghost-2',
      points: points('e1'),
    })
    expect(result.kind).toBe('ask_user')
  })

  it('回退点整体不可用 → 转人工并带上原因', () => {
    const result = resolveCaseOneRewind({
      plannerEventId: 'e1',
      fallbackEventId: 'e1',
      points: { fileChangeTrackingEnabled: false, unavailableReason: 'session-busy', points: [] },
    })
    expect(result).toEqual({
      kind: 'ask_user',
      reason: '回退点不可用（session-busy），无法自动回退',
    })
  })
})

describe('ORC-DEV-02 RESTART 首轮包只含偏离模式', () => {
  it('含偏离模式与入口角色，不带旧历史与旧产出', () => {
    const prompt = buildRestartPrompt({
      deviationPattern: '把「优化导出」理解成重写整个模块',
      entryAgent: 'writer',
    })

    expect(prompt).toContain('把「优化导出」理解成重写整个模块')
    expect(prompt).toContain('writer')
    expect(prompt).toContain('3–5 行')
    // 只由这三段拼成，没有任何历史正文的位置
    expect(prompt).not.toContain('<worker_output>')
    expect(prompt).not.toContain('<user_message>')
  })

  it('偏离模式为空时仍产出可识别的首轮包（不吞掉空串）', () => {
    const prompt = buildRestartPrompt({ deviationPattern: '   ', entryAgent: 'writer' })
    expect(prompt).toContain('上次偏离：')
    expect(prompt).toContain('writer')
  })
})

describe('ORC-DEV-03 复述短轮', () => {
  it('复述轮的工人工具面收窄为只读', () => {
    const spec = compileSessionSpec({
      role: 'worker',
      cwd: { projectRoot: 'p', worktreeRoot: 'w' },
      tools: ['*'],
      restate: true,
    })
    expect(spec.availableTools).toEqual([...RESTATE_READONLY_TOOLS])
  })

  it('只有 PASS 才进执行轮，其余直接转人工', () => {
    expect(resolveRestateVerdict('PASS')).toEqual({ kind: 'proceed' })
    for (const verdict of ['REJECT', 'UNCERTAIN', 'RESTART'] as const) {
      const outcome = resolveRestateVerdict(verdict)
      expect(outcome.kind).toBe('ask_user')
    }
  })
})
