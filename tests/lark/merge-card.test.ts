import { describe, expect, it } from 'vitest'
import { buildMergeCard } from '../../src/lark/outbound.js'
import type { MergeCardInput } from '../../src/domain/ports.js'

/**
 * 合并审批卡片渲染测试。
 *
 * 覆盖 `buildMergeCard` 的全部分支：正文整块透传 / header 与 config 的标题 /
 * 三按钮 / 分割线位置 / tone 决定模板色。
 *
 * **职责边界**：`lark/` 不认识「本轮修改」「门禁」这类业务概念。正文由
 * `flows/render-card.ts` 的 `renderMergeCardBody` 渲染好再传进来，这里只把它
 * 塞进一个 markdown 元素。正文内容的断言在 `tests/flows/merge-card-body.test.ts`。
 */

type Card = Record<string, unknown>

interface CardElement {
  tag: string
  content?: string
  columns?: CardElement[]
  elements?: CardElement[]
}

/** 取 body.elements 数组（卡片正文元素列表） */
function elementsOf(card: Card): CardElement[] {
  const body = card.body as { elements?: CardElement[] } | undefined
  return body?.elements ?? []
}

/** 取所有 markdown 元素的 content 文本 */
function markdownTexts(card: Card): string[] {
  return elementsOf(card)
    .filter((el) => el.tag === 'markdown')
    .map((el) => el.content ?? '')
}

/** 取 header.template */
function templateOf(card: Card): string | undefined {
  const header = card.header as { template?: string } | undefined
  return header?.template
}

/** 取 header.title.content */
function headerTitleOf(card: Card): string | undefined {
  const header = card.header as { title?: { content?: string } } | undefined
  return header?.title?.content
}

/** 取所有按钮的 callback value（扁平化 column_set 里的 columns） */
function buttonActions(card: Card): string[] {
  const actions: string[] = []
  for (const el of elementsOf(card)) {
    if (el.tag !== 'column_set') continue
    for (const column of el.columns ?? []) {
      for (const button of column.elements ?? []) {
        const behaviors = (button as { behaviors?: { value?: { action?: string } }[] }).behaviors
        const action = behaviors?.[0]?.value?.action
        if (action) actions.push(action)
      }
    }
  }
  return actions
}

function baseInput(over: Partial<MergeCardInput> = {}): MergeCardInput {
  return {
    projectId: 'proj-1',
    taskId: 'task-1',
    title: '实现登录接口',
    body: '任务 `task-1` 已完成，请审核合并。',
    ...over,
  }
}

describe('buildMergeCard', () => {
  it('MERGE-CARD-01 正文整块透传：只有一个 markdown 元素，内容逐字等于 input.body', () => {
    const body = ['任务 `task-1` 已完成，请审核合并。', '', '---', '', '**摘要**：做完了'].join('\n')
    const card = buildMergeCard(baseInput({ body }))

    expect(card.schema).toBe('2.0')

    const texts = markdownTexts(card)
    expect(texts).toHaveLength(1)
    // 逐字透传：lark 层不解析、不改写、不拼标题
    expect(texts[0]).toBe(body)
  })

  it('MERGE-CARD-02 header 与 config 的标题都用 input.title（标题只出现一处）', () => {
    const card = buildMergeCard(baseInput({ title: '实现登录接口' }))

    expect(headerTitleOf(card)).toBe('实现登录接口')

    const config = card.config as { summary: { content: string } }
    expect(config.summary.content).toBe('实现登录接口')
  })

  it('MERGE-CARD-03 正文里不再重复标题（header 已经有）', () => {
    const card = buildMergeCard(baseInput({ title: '实现登录接口' }))

    const [text] = markdownTexts(card)
    expect(text).not.toContain('**任务完成审核**')
    expect(text).not.toContain('**标题**：')
    expect(text).not.toContain('实现登录接口')
  })

  it('MERGE-CARD-04 默认蓝色模板；tone:warning 才转橙色', () => {
    expect(templateOf(buildMergeCard(baseInput()))).toBe('blue')
    expect(templateOf(buildMergeCard(baseInput({ tone: 'warning' })))).toBe('orange')
    expect(templateOf(buildMergeCard(baseInput({ tone: 'info' })))).toBe('blue')
  })

  it('MERGE-CARD-05 三个按钮恒在：approve / rework / reject，且带 taskId 与 projectId', () => {
    const card = buildMergeCard(baseInput({ taskId: 'task-9', projectId: 'proj-9' }))

    expect(buttonActions(card)).toEqual(['approve', 'rework', 'reject'])

    const columnSet = elementsOf(card).find((el) => el.tag === 'column_set')
    expect(columnSet).toBeDefined()
    const callbacks = (columnSet?.columns ?? []).flatMap((column) =>
      (column.elements ?? []).map(
        (button) =>
          (button as { behaviors: { value: Record<string, string> }[] }).behaviors[0]!.value,
      ),
    )
    for (const value of callbacks) {
      expect(value.taskId).toBe('task-9')
      expect(value.projectId).toBe('proj-9')
    }
  })

  it('MERGE-CARD-06 按钮文案与类型：批准合并 primary / 打回返工 default / 直接驳回 danger', () => {
    const card = buildMergeCard(baseInput())
    const columnSet = elementsOf(card).find((el) => el.tag === 'column_set')
    const buttons = (columnSet?.columns ?? []).map(
      (column) => (column.elements ?? [])[0] as { text: { content: string }; type: string },
    )

    expect(buttons.map((b) => b.text.content)).toEqual(['批准合并', '打回返工', '直接驳回'])
    expect(buttons.map((b) => b.type)).toEqual(['primary', 'default', 'danger'])
  })

  it('MERGE-CARD-07 正文与按钮之间有一条分割线，顺序为 markdown → hr → column_set', () => {
    const card = buildMergeCard(baseInput())

    const tags = elementsOf(card).map((el) => el.tag)
    expect(tags).toEqual(['markdown', 'hr', 'column_set'])
  })

  it('MERGE-CARD-08 冲突块由 flows 层渲染，lark 层不重复拼一遍', () => {
    const body = ['**⚠️ 存在冲突（工人尚未处理冲突，需在 worktree 内解决）：**', '- `src/a.ts`'].join(
      '\n',
    )
    const card = buildMergeCard(baseInput({ body, tone: 'warning' }))

    const texts = markdownTexts(card)
    expect(texts).toHaveLength(1)
    expect(texts[0]).toBe(body)
    // 不再有旧的独立说明块标题
    expect(texts[0]).not.toContain('**为了能提交，做了这些修改**：')
  })

  it('MERGE-CARD-09 buttons 覆盖默认三按钮：基线自助卡按给定顺序与文案渲染', () => {
    const card = buildMergeCard(
      baseInput({
        tone: 'warning',
        buttons: [
          { action: 'commit-baseline', label: '提交基线改动并合并', type: 'primary' },
          { action: 'discard-baseline', label: '丢弃基线改动并合并', type: 'danger' },
        ],
      }),
    )

    expect(buttonActions(card)).toEqual(['commit-baseline', 'discard-baseline'])
    const columnSet = elementsOf(card).find((el) => el.tag === 'column_set')
    const buttons = (columnSet?.columns ?? []).map(
      (column) => (column.elements ?? [])[0] as { text: { content: string }; type: string },
    )
    expect(buttons.map((b) => b.text.content)).toEqual(['提交基线改动并合并', '丢弃基线改动并合并'])
    expect(buttons.map((b) => b.type)).toEqual(['primary', 'danger'])
  })

  it('MERGE-CARD-10 payload 合并进按钮 value（权限卡用它带 token）', () => {
    const card = buildMergeCard(
      baseInput({
        taskId: undefined,
        buttons: [{ action: 'retry-permission', label: '重试', type: 'primary' }],
        payload: { token: 'tok-1' },
      }),
    )

    const columnSet = elementsOf(card).find((el) => el.tag === 'column_set')
    const button = (columnSet?.columns ?? [])[0]?.elements?.[0] as {
      behaviors?: { value?: Record<string, unknown> }[]
    }
    expect(button.behaviors?.[0]?.value).toEqual({
      token: 'tok-1',
      action: 'retry-permission',
      projectId: 'proj-1',
    })
  })

  it('MERGE-CARD-11 没有任务也能渲染（权限卡还没建单）', () => {
    const card = buildMergeCard({
      projectId: 'proj-1',
      title: '飞书权限不足',
      body: '- [ ] `im:message`',
      buttons: [{ action: 'retry-permission', label: '重试', type: 'primary' }],
    })

    expect(headerTitleOf(card)).toBe('飞书权限不足')
    expect(buttonActions(card)).toEqual(['retry-permission'])
  })
})