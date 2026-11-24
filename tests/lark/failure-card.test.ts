/**
 * 失败卡片构造器 —— 离线单元测试。
 * 覆盖 docs/test/harness-boundaries.md §二 的卡片结构与 §三 的回调载荷。
 */

import { describe, expect, it } from 'vitest'

import {
  buildFailureCard,
  buildRetrySuccessCard,
  makeRetryKey,
  redactUrl,
} from '../../src/lark/failure-card.js'

/** 从卡片里取出 body.elements。 */
function elementsOf(card: Record<string, unknown>): Record<string, unknown>[] {
  const body = card.body as { elements: Record<string, unknown>[] }
  return body.elements
}

/** 把整张卡片序列化成字符串，用于「不得泄漏」断言。 */
function serialize(card: Record<string, unknown>): string {
  return JSON.stringify(card)
}

const baseInput = {
  kind: 'timeout' as const,
  title: '把 HTML 表格转成 CSV',
  taskId: 'T-2026-0001',
  projectId: 'html-tools',
  role: '工人',
  reason: '单轮执行超过 30 秒未返回。',
  attemptNo: 1,
  at: Date.UTC(2026, 0, 2, 3, 4, 5),
}

describe('buildFailureCard 结构', () => {
  it('header.template 为 red，标题为「类别中文名 · 任务标题」', () => {
    const card = buildFailureCard(baseInput)
    const header = card.header as { template: string; title: { content: string } }
    expect(header.template).toBe('red')
    expect(header.title.content).toBe('执行超时 · 把 HTML 表格转成 CSV')
  })

  it('标题超过 20 字时截断并补省略号', () => {
    const long = '一二三四五六七八九十一二三四五六七八九十十一十二'
    const card = buildFailureCard({ ...baseInput, title: long })
    const header = card.header as { title: { content: string } }
    expect(header.title.content).toBe(`执行超时 · ${long.slice(0, 20)}…`)
  })

  it('正文块 1 渲染 taskId / projectId / 触发角色', () => {
    const card = buildFailureCard(baseInput)
    const first = elementsOf(card)[0] as { content: string }
    expect(first.content).toContain('T-2026-0001')
    expect(first.content).toContain('html-tools')
    expect(first.content).toContain('工人')
  })

  it('未给 role 时不渲染触发角色行', () => {
    const card = buildFailureCard({ ...baseInput, role: undefined })
    const first = elementsOf(card)[0] as { content: string }
    expect(first.content).not.toContain('触发角色')
  })

  it('正文块 2 渲染原因', () => {
    const card = buildFailureCard(baseInput)
    const second = elementsOf(card)[1] as { content: string }
    expect(second.content).toContain('单轮执行超过 30 秒未返回。')
  })

  it('技术细节渲染为可折叠面板，默认收起', () => {
    const card = buildFailureCard({
      ...baseInput,
      details: { errorType: 'timeout', elapsedMs: 30000, timeoutMs: 30000 },
    })
    const panel = elementsOf(card).find((e) => e.tag === 'collapsible_panel') as
      | { expanded: boolean; elements: { content: string }[] }
      | undefined
    expect(panel).toBeDefined()
    expect(panel?.expanded).toBe(false)
    const text = panel?.elements[0]?.content ?? ''
    expect(text).toContain('timeout')
    expect(text).toContain('30000 ms')
  })

  it('无技术细节时不渲染折叠面板', () => {
    const card = buildFailureCard(baseInput)
    expect(elementsOf(card).some((e) => e.tag === 'collapsible_panel')).toBe(false)
  })

  it('正文块 4 渲染 ISO 时间与尝试次数', () => {
    const card = buildFailureCard({ ...baseInput, attemptNo: 3 })
    const text = elementsOf(card)
      .map((e) => (typeof e.content === 'string' ? e.content : ''))
      .join('\n')
    expect(text).toContain('2026-01-02T03:04:05.000Z')
    expect(text).toContain('第 3 次')
  })

  it('两个按钮：重试 primary / 放弃 default', () => {
    const card = buildFailureCard(baseInput)
    const columns = elementsOf(card).find((e) => e.tag === 'column_set') as {
      columns: { elements: { type: string; text: { content: string } }[] }[]
    }
    expect(columns.columns).toHaveLength(2)
    expect(columns.columns[0]?.elements[0]?.type).toBe('primary')
    expect(columns.columns[0]?.elements[0]?.text.content).toBe('重试')
    expect(columns.columns[1]?.elements[0]?.type).toBe('default')
    expect(columns.columns[1]?.elements[0]?.text.content).toBe('放弃')
  })

  it('按钮回调载荷含 action / taskId / projectId / retryKey', () => {
    const card = buildFailureCard(baseInput)
    const columns = elementsOf(card).find((e) => e.tag === 'column_set') as {
      columns: { elements: { behaviors: { value: Record<string, unknown> }[] }[] }[]
    }
    const retry = columns.columns[0]?.elements[0]?.behaviors[0]?.value
    expect(retry).toEqual({
      action: 'retry',
      taskId: 'T-2026-0001',
      projectId: 'html-tools',
      retryKey: 'T-2026-0001:1:1767323045',
    })
    const abandon = columns.columns[1]?.elements[0]?.behaviors[0]?.value
    expect(abandon?.action).toBe('abandon')
    expect(abandon?.retryKey).toBe(retry?.retryKey)
  })

  it('显式给 retryKey 时优先使用', () => {
    const card = buildFailureCard({ ...baseInput, retryKey: 'custom-key' })
    const columns = elementsOf(card).find((e) => e.tag === 'column_set') as {
      columns: { elements: { behaviors: { value: Record<string, unknown> }[] }[] }[]
    }
    expect(columns.columns[0]?.elements[0]?.behaviors[0]?.value.retryKey).toBe('custom-key')
  })

  it('7 个类别都能渲染，标题取对应中文名', () => {
    const kinds = [
      'timeout',
      'aborted',
      'runtime',
      'provider',
      'permission-denied',
      'construction',
      'lifecycle',
    ] as const
    for (const kind of kinds) {
      const card = buildFailureCard({ ...baseInput, kind })
      const header = card.header as { title: { content: string } }
      expect(header.title.content.startsWith('执行超时')).toBe(kind === 'timeout')
      expect(header.title.content).toContain('·')
    }
  })

  it('schema 2.0 且 config.summary 与标题一致', () => {
    const card = buildFailureCard(baseInput)
    expect(card.schema).toBe('2.0')
    const config = card.config as { summary: { content: string } }
    const header = card.header as { title: { content: string } }
    expect(config.summary.content).toBe(header.title.content)
  })
})

describe('凭据不泄漏', () => {
  it('details.url 含 userinfo 时输出里不出现用户名与密码', () => {
    const card = buildFailureCard({
      ...baseInput,
      details: { url: 'https://alice:s3cret@api.example.com/v1?key=abc' },
    })
    const text = serialize(card)
    expect(text).not.toContain('alice')
    expect(text).not.toContain('s3cret')
    expect(text).not.toContain('key=abc')
    expect(text).toContain('api.example.com')
  })

  it('redactUrl 抹掉 userinfo 与查询串', () => {
    expect(redactUrl('https://user:pass@host/v1?k=v')).toBe('https://host/v1')
  })

  it('redactUrl 对非法 URL 返回 undefined（宁可不展示）', () => {
    expect(redactUrl('not a url')).toBeUndefined()
  })

  it('reason 里的堆栈不被卡片自动引入（卡片不含 stack 字段）', () => {
    const card = buildFailureCard(baseInput)
    expect(serialize(card)).not.toContain('at ')
  })
})

describe('makeRetryKey', () => {
  it('格式为 <taskId>:<attemptNo>:<epochSeconds>', () => {
    expect(makeRetryKey('T-1', 2, 1_767_323_045_000)).toBe('T-1:2:1767323045')
  })
})

describe('buildRetrySuccessCard', () => {
  it('绿色 + 标题「已重试成功 · …」+ 无按钮', () => {
    const card = buildRetrySuccessCard({
      title: '把 HTML 表格转成 CSV',
      taskId: 'T-2026-0001',
      projectId: 'html-tools',
      at: Date.UTC(2026, 0, 2, 3, 4, 5),
      attemptNo: 2,
    })
    const header = card.header as { template: string; title: { content: string } }
    expect(header.template).toBe('green')
    expect(header.title.content).toBe('已重试成功 · 把 HTML 表格转成 CSV')
    expect(elementsOf(card).some((e) => e.tag === 'column_set')).toBe(false)
    expect(serialize(card)).toContain('第 2 次')
  })
})
