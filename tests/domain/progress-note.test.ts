/**
 * PROGRESS-NOTE-01..04：长轮进度播报文案（docs/orchestration.md §9.2）。
 *
 * 纯函数，覆盖四条真实约束：只有耗时也要能出一行、思考链取**末尾**、
 * 压平换行与代码块、无思考链时降级用工人文本。
 */

import { describe, expect, it } from 'vitest'

import { formatElapsed, renderProgressNote } from '../../src/domain/progress-note.js'

describe('PROGRESS-NOTE-01 最小信息也能播报', () => {
  it('只有耗时与工具数 → 一行', () => {
    const text = renderProgressNote({ elapsedMs: 8 * 60 * 1000 + 9_000, toolCalls: 15 })
    expect(text).toBe('⏳ 工人还在跑（已 8m9s，工具 15 次）')
  })

  it('毫秒格式化与 /status 同口径', () => {
    expect(formatElapsed(45_000)).toBe('45s')
    expect(formatElapsed(12 * 60 * 1000)).toBe('12m')
    expect(formatElapsed(12 * 60 * 1000 + 40_000)).toBe('12m40s')
    expect(formatElapsed(-1)).toBe('0s')
  })
})

describe('PROGRESS-NOTE-02 最近在做什么', () => {
  it('带工具摘要与工具名', () => {
    const text = renderProgressNote({
      elapsedMs: 60_000,
      toolCalls: 3,
      lastTool: 'edit src/flows/inbound.ts',
    })
    expect(text).toContain('最近在做：edit src/flows/inbound.ts')
  })
})

describe('PROGRESS-NOTE-03 思考链取末尾并压平', () => {
  it('超过字数上限时保留末尾，前加省略号', () => {
    const reasoning = `${'前置推理'.repeat(60)}最后一句结论`
    const text = renderProgressNote({
      elapsedMs: 60_000,
      toolCalls: 1,
      reasoningTail: reasoning,
      reasoningChars: 20,
    })
    expect(text).toContain('思考链（末尾）：…')
    expect(text).toContain('最后一句结论')
    expect(text).not.toContain('前置推理前置推理前置推理前置推理前置推理前置推理前置推理')
  })

  it('折叠换行与代码块围栏', () => {
    const text = renderProgressNote({
      elapsedMs: 60_000,
      toolCalls: 1,
      reasoningTail: '第一步\n```ts\nconst a = 1\n```\n第二步',
      reasoningChars: 300,
    })
    expect(text).not.toContain('\n```')
    expect(text).toContain('第一步 const a = 1 第二步')
  })

  it('reasoningChars = 0 → 不附思考链（工人自己的文本仍可兜底）', () => {
    const text = renderProgressNote({
      elapsedMs: 60_000,
      toolCalls: 1,
      reasoningTail: '不该出现',
      textTail: '公开产出可以出现',
      reasoningChars: 0,
    })
    expect(text).not.toContain('不该出现')
    expect(text).toContain('最近产出（末尾）：公开产出可以出现')
  })
})

describe('PROGRESS-NOTE-04 无思考链时降级', () => {
  it('用工人已产出文本的末尾', () => {
    const text = renderProgressNote({
      elapsedMs: 60_000,
      toolCalls: 1,
      textTail: '已经改完两个文件，接着跑测试',
      reasoningChars: 300,
    })
    expect(text).toContain('最近产出（末尾）：已经改完两个文件，接着跑测试')
  })
})
