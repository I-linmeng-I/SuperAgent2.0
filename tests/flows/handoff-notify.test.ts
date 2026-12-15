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
import {
  formatHandoffMessage,
  formatWorkerBlock,
  formatWorkerLine,
  formatAuditLine,
  Notifier,
} from '../../src/flows/notify.js'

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
      '[任务要求 <task_charter>]',
      '[记忆注入]',
      '[交回来的内容 <worker_output>]',
    ]
    let last = -1
    for (const marker of order) {
      const index = prompt.indexOf(marker)
      expect(index).toBeGreaterThan(last)
      last = index
    }
    // 角色块仍在末尾；nonce 包裹后以闭合标签收尾
    expect(prompt).toContain('我是 checker')
    expect(prompt.trimEnd().endsWith('</role_block>')).toBe(true)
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
  it('工人行与判定行合成一条，--- 分隔，任务进度 / 风险夹在中间', () => {
    const text = formatHandoffMessage({
      workerLine: formatWorkerLine({
        agent: 'writer',
        nextAgent: 'checker',
        summary: '改完 outbox 重连后重排，单测 12/12 绿',
      }),
      decision: decision(),
      gate: { status: 'pass', passedKinds: ['command_pass'] },
    })
    // 一条消息：以工人行开头、以判定行收尾，中间用 `---` 分段
    expect(text.startsWith('[writer] 我完成了：')).toBe(true)
    expect(text.endsWith("**planner 判定：<font color='green'>通过</font>** —— 交给 checker · 满足 F1/F3")).toBe(true)
    expect(text).toContain('\n\n---\n\n## 任务进度')
    // 两节恒定出现（没填就是「无」），且都在判定之前
    expect(text).toContain('## 任务进度\n\n- ⬜ 无')
    expect(text).toContain('## 风险\n\n- ⚠️ 无')
    expect(text.indexOf('## 风险')).toBeLessThan(text.indexOf('**planner 判定'))
  })

  it('done 渲染成 - ✅ 并排在 - ⬜ 之前', () => {
    const text = formatHandoffMessage({
      workerLine: formatWorkerLine({
        agent: 'writer',
        nextAgent: 'checker',
        summary: '收口了',
      }),
      decision: decision(),
      done: ['接了报错分支'],
      todos: ['映射表没建'],
    })
    expect(text).toContain('- ✅ 接了报错分支')
    expect(text).toContain('- ⬜ 映射表没建')
    expect(text.indexOf('- ✅ 接了报错分支')).toBeLessThan(text.indexOf('- ⬜ 映射表没建'))
  })

  it('REJECT / UNCERTAIN / RESTART 三套模板', () => {
    expect(
      formatAuditLine({
        decision: decision({ verdict: 'REJECT', to_agent: 'writer', cited_fact_ids: ['NG2'], reason: '越界' }),
      }),
    ).toBe('[planner] 判定 驳回 · 违背 NG2 · 打回 writer · 越界')

    expect(
      formatAuditLine({ decision: decision({ verdict: 'UNCERTAIN', to_agent: null, reason: '冲突' }) }),
    ).toBe('[planner] 判定 待你确认 · 需你确认：冲突')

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

describe('转人工播报：@ 合并进同一条消息', () => {
  it('formatHandoffMessage 用工人原文替代 60 字摘要', () => {
    const text = formatHandoffMessage({
      workerLine: '[worker] 我完成了：摘要，交给 用户。',
      workerBlock: formatWorkerBlock({
        agent: 'worker',
        text: '这个项目是什么、给谁用，请确认',
      }),
      decision: decision({ verdict: 'UNCERTAIN', to_agent: null, reason: '待确认' }),
    })

    expect(text.startsWith('# [worker]')).toBe(true)
    expect(text).toContain('这个项目是什么、给谁用，请确认')
    expect(text).not.toContain('我完成了')
    expect(text).toContain("**planner 判定：<font color='orange'>待你确认</font>**")
    expect(text).toContain('待确认')
  })

  it('sendHandoff 带 mention 时走卡片，@ 作为首个元素，同一 handoffSeq 不重发', async () => {
    const cards: Record<string, unknown>[] = []
    const applied = new Set<string>()
    const notifier = new Notifier({
      lark: {
        sendToTask: async () => {
          throw new Error('播报不该再走 sendToTask')
        },
        askUser: async () => {
          throw new Error('播报不该再走 askUser')
        },
        sendMergeCard: async (input) => {
          cards.push(input as Record<string, unknown>)
        },
      },
      transcript: {
        recordEffect: (_projectId: string, _taskId: string, e: { effectKey: string }) => {
          if (applied.has(e.effectKey)) return 'duplicate' as const
          applied.add(e.effectKey)
          return 'applied' as const
        },
        getEffect: (_projectId: string, _taskId: string, key: string) =>
          applied.has(key) ? { kind: 'send', payload: {}, createdAt: '' } : undefined,
      },
    })

    const input = {
      projectId: 'p1',
      taskId: 't1',
      handoffSeq: 1,
      text: '正文\n---\n[planner] 判定 UNCERTAIN · 需你确认：x',
      mention: { userId: 'u1' },
    }

    expect(await notifier.sendHandoff(input)).toBe('sent')
    expect(await notifier.sendHandoff(input)).toBe('duplicate')

    // 只投递一次；@ 与正文在同一张卡里，@ 是首个元素
    expect(cards).toHaveLength(1)
    const elements = cards[0]!.elements as { tag: string; content?: string }[]
    expect(elements[0]).toEqual({ tag: 'markdown', content: '<at id=u1></at>' })
    expect(elements.some((element) => element.content?.includes('正文'))).toBe(true)
  })

  it('播报一律走卡片通道（只有卡片能把本轮修改折起来）', async () => {
    const sent: string[] = []
    const notifier = new Notifier({
      lark: {
        sendToTask: async () => {
          throw new Error('播报不该再走 sendToTask')
        },
        askUser: async () => {
          throw new Error('播报不该再走 askUser')
        },
        sendMergeCard: async () => {
          sent.push('sendMergeCard')
        },
      },
      transcript: {
        recordEffect: () => 'applied' as const,
        getEffect: () => undefined,
      },
    })

    await notifier.sendHandoff({ projectId: 'p1', taskId: 't1', handoffSeq: 1, text: 'x' })
    await notifier.sendHandoff({
      projectId: 'p1',
      taskId: 't1',
      handoffSeq: 2,
      text: 'y',
      mention: { userId: 'u1' },
    })

    expect(sent).toEqual(['sendMergeCard', 'sendMergeCard'])
  })

  it('播报卡底部末尾自带红色「撤回输出」按钮（有服务时与启动服务并排）', async () => {
    const cards: Record<string, unknown>[] = []
    const notifier = new Notifier({
      lark: {
        sendToTask: async () => undefined,
        askUser: async () => undefined,
        sendMergeCard: async (input) => {
          cards.push(input as unknown as Record<string, unknown>)
        },
        sendServiceCard: async () => undefined,
        sendFailureCard: async () => undefined,
      },
      transcript: {
        recordEffect: () => 'applied' as const,
        getEffect: () => undefined,
      },
    })

    await notifier.sendHandoff({ projectId: 'p1', taskId: 't1', handoffSeq: 1, text: '正文' })
    await notifier.sendHandoff({
      projectId: 'p1',
      taskId: 't1',
      handoffSeq: 2,
      text: '正文',
      service: { label: '预览', command: 'npm', args: ['run', 'dev'], port: 4402 },
    })

    const lastOf = (idx: number) => {
      const els = cards[idx]!.elements as Record<string, any>[]
      return els[els.length - 1]
    }
    const plainButtons = lastOf(0)!.columns.map((c: any) => c.elements[0])
    expect(plainButtons.map((b: any) => b.text.content)).toEqual(['撤回输出'])
    expect(plainButtons[0].type).toBe('danger')
    expect(plainButtons[0].behaviors[0].value).toEqual({
      action: 'undo-round',
      projectId: 'p1',
      taskId: 't1',
    })

    const serviceButtons = lastOf(1)!.columns.map((c: any) => c.elements[0])
    expect(serviceButtons.map((b: any) => b.text.content)).toEqual(['启动服务', '撤回输出'])
  })

  it('工人原文块：保留换行与 Markdown，空值不炸', () => {
    const block = formatWorkerBlock({
      agent: 'worker',
      text: '还差 **三项** 没确认：\n\n1. 项目定位\n2. 工作流\n3. 协作约定',
    })

    expect(block.startsWith('# [worker]')).toBe(true)
    expect(block).toContain('**三项**')
    expect(block).toContain('1. 项目定位')
  })
})
