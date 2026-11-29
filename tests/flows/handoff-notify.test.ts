/**
 * ORC-HANDOFF-* 与合并播报格式（docs/orchestration.md §3.2 / §5 / §5.2）。
 */

import { describe, expect, it } from 'vitest'

import type { TaskDecision } from '../../src/agents/decision.js'
import {
  HANDOFF_LIMITS,
  buildHandoffPrompt,
  truncateMiddle,
} from '../../src/flows/handoff.js'
import { formatHandoffMessage, formatWorkerLine, formatAuditLine } from '../../src/flows/notify.js'

const decision = (over: Partial<TaskDecision> = {}): TaskDecision => ({
  verdict: 'PASS',
  action: '正常流转',
  to_agent: 'checker',
  cited_fact_ids: ['F1', 'F3'],
  reason: '满足 F1/F3',
  ...over,
})

describe('ORC-HANDOFF 交接包', () => {
  it('HANDOFF-01 五段顺序固定，角色块恒在末尾', () => {
    const prompt = buildHandoffPrompt({
      action: 'normal',
      fromAgent: 'writer',
      toAgent: 'checker',
      charterText: '任务：x',
      memoryText: '记忆：y',
      expectedOutput: '本棒产出',
      workerOutput: '我完成了',
      roleBlock: '【角色块】我是 checker',
    })
    const order = [
      '[交接上下文 · 代码拼装]',
      '[任务章程 <task_charter>]',
      '[记忆注入]',
      '[本棒输入 <worker_output>]',
    ]
    let last = -1
    for (const marker of order) {
      const index = prompt.indexOf(marker)
      expect(index).toBeGreaterThan(last)
      last = index
    }
    expect(prompt.trimEnd().endsWith('我是 checker')).toBe(true)
  })

  it('HANDOFF-02 工人原文零改写进入 <worker_output>', () => {
    const raw = '我改了 a.ts，跑了 npm test，12/12 绿。\n\n原话第二段：不要改我的措辞。'
    const prompt = buildHandoffPrompt({
      action: 'normal',
      toAgent: 'checker',
      charterText: '',
      memoryText: '',
      expectedOutput: 'x',
      workerOutput: raw,
    })
    expect(prompt).toContain(raw)
  })

  it('HANDOFF-04 用户原文超长时保留头尾并标注', () => {
    const long = 'A'.repeat(HANDOFF_LIMITS.userMessage + 500)
    const prompt = buildHandoffPrompt({
      action: 'user',
      toAgent: 'writer',
      charterText: '',
      memoryText: '',
      expectedOutput: 'x',
      userMessage: long,
    })
    expect(prompt).toContain('已截断')
    expect([...prompt].length).toBeLessThan([...long].length + 600)
  })

  it('HANDOFF-05 RESTART 包只含偏离模式，不含旧历史', () => {
    const prompt = buildHandoffPrompt({
      action: 'restart',
      toAgent: 'writer',
      charterText: '任务：x',
      memoryText: '记忆：y',
      expectedOutput: '复述',
      restartContext: '上次偏离：把优化理解成重写',
    })
    expect(prompt).toContain('上次偏离：把优化理解成重写')
    expect(prompt).not.toContain('<worker_output>')
  })

  it('truncateMiddle 头尾保留', () => {
    const text = `${'H'.repeat(100)}${'M'.repeat(100)}${'T'.repeat(100)}`
    const out = truncateMiddle(text, 20, 10)
    expect(out.startsWith('H'.repeat(20))).toBe(true)
    expect(out.endsWith('T'.repeat(10))).toBe(true)
    expect(out).toContain('已截断')
  })
})

describe('合并播报（§5）', () => {
  it('工人行与审计行合成一条，--- 分隔', () => {
    const text = formatHandoffMessage({
      workerLine: formatWorkerLine({
        agent: 'writer',
        nextAgent: 'checker',
        summary: '改完 outbox 重连后重排，单测 12/12 绿',
      }),
      decision: decision(),
      gate: { status: 'pass', passedKinds: ['command_pass'] },
    })
    expect(text.split('\n---\n').length).toBe(2)
    expect(text.startsWith('[writer] 我完成了：')).toBe(true)
    expect(text).toContain('[planner] 判定 PASS · 依据 F1,F3 · 交给 checker')
  })

  it('REJECT / UNCERTAIN / RESTART 三套模板', () => {
    expect(
      formatAuditLine({
        decision: decision({ verdict: 'REJECT', to_agent: 'writer', cited_fact_ids: ['NG2'], reason: '越界' }),
      }),
    ).toBe('[planner] 判定 REJECT · 违背 NG2 · 打回 writer · 越界')

    expect(
      formatAuditLine({ decision: decision({ verdict: 'UNCERTAIN', to_agent: null, reason: '冲突' }) }),
    ).toBe('[planner] 判定 UNCERTAIN · 需你确认：冲突')

    expect(
      formatAuditLine({
        decision: decision({
          verdict: 'RESTART',
          to_agent: 'writer',
          deviation_pattern: '理解偏了',
        }),
        entryAgent: 'writer',
      }),
    ).toContain('重开回 writer')
  })

  it('工人行 summary 超 60 字被截断', () => {
    const line = formatWorkerLine({
      agent: 'writer',
      nextAgent: 'checker',
      summary: '完'.repeat(100),
    })
    expect([...line].length).toBeLessThan(90)
    expect(line).toContain('…')
  })
})
