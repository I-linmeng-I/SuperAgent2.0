import { describe, expect, it } from 'vitest'
import { buildMergeCard } from '../../src/lark/outbound.js'
import type { MergeCardInput } from '../../src/domain/ports.js'

/**
 * 合并审批卡片渲染测试。
 *
 * 覆盖 `buildMergeCard` 的全部分支：标题 / 摘要 / 冲突文件清单 / 冲突说明 /
 * 三按钮 / header 模板色（有冲突 orange，无冲突 blue）。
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
    ...over,
  }
}

describe('buildMergeCard', () => {
  it('MERGE-CARD-01 干净合并：无冲突无说明 → header 蓝色，只渲染标题块', () => {
    const card = buildMergeCard(baseInput())

    expect(card.schema).toBe('2.0')
    expect(templateOf(card)).toBe('blue')

    const texts = markdownTexts(card)
    expect(texts).toHaveLength(1)
    expect(texts[0]).toContain('**任务完成审核**')
    expect(texts[0]).toContain('`task-1`')
    expect(texts[0]).toContain('**标题**：实现登录接口')
    expect(texts[0]).not.toContain('⚠️')
    expect(texts[0]).not.toContain('为了能提交')
  })

  it('MERGE-CARD-02 header 与 config 里的标题都用 taskId', () => {
    const card = buildMergeCard(baseInput({ taskId: 'task-xyz' }))

    const header = card.header as { title: { content: string } }
    expect(header.title.content).toBe('任务 task-xyz 待合并')

    const config = card.config as { summary: { content: string } }
    expect(config.summary.content).toBe('任务 task-xyz 待合并')
  })

  it('MERGE-CARD-03 有摘要 → 渲染摘要块，且位于标题块之后', () => {
    const card = buildMergeCard(baseInput({ summary: '完成了登录与刷新令牌' }))

    const texts = markdownTexts(card)
    expect(texts).toHaveLength(2)
    expect(texts[1]).toContain('**摘要**：')
    expect(texts[1]).toContain('完成了登录与刷新令牌')
  })

  it('MERGE-CARD-04 有冲突文件 → header 橙色，逐行列出文件清单', () => {
    const card = buildMergeCard(
      baseInput({ conflictFiles: ['src/auth/login.ts', 'src/auth/token.ts'] }),
    )

    expect(templateOf(card)).toBe('orange')

    const texts = markdownTexts(card)
    const conflictBlock = texts.find((t) => t.includes('⚠️'))
    expect(conflictBlock).toBeDefined()
    expect(conflictBlock).toContain('**⚠️ 存在冲突（需在 worktree 内解决）**')
    expect(conflictBlock).toContain('- `src/auth/login.ts`')
    expect(conflictBlock).toContain('- `src/auth/token.ts`')
  })

  it('MERGE-CARD-05 有冲突说明 → 渲染说明块，内容 trim 后原样保留', () => {
    const card = buildMergeCard(
      baseInput({ conflictNotes: '  把 token 刷新逻辑合并到同一个函数里  ' }),
    )

    const texts = markdownTexts(card)
    const notesBlock = texts.find((t) => t.includes('为了能提交'))
    expect(notesBlock).toBeDefined()
    expect(notesBlock).toContain('**为了能提交，做了这些修改**：')
    expect(notesBlock).toContain('把 token 刷新逻辑合并到同一个函数里')
    expect(notesBlock).not.toContain('  ')
  })

  it('MERGE-CARD-06 冲突文件 + 冲突说明同时存在 → 两块都渲染，且说明块在冲突块之后', () => {
    const card = buildMergeCard(
      baseInput({
        conflictFiles: ['src/a.ts'],
        conflictNotes: '合并了重复的 import',
      }),
    )

    expect(templateOf(card)).toBe('orange')

    const texts = markdownTexts(card)
    const conflictIndex = texts.findIndex((t) => t.includes('⚠️'))
    const notesIndex = texts.findIndex((t) => t.includes('为了能提交'))
    expect(conflictIndex).toBeGreaterThanOrEqual(0)
    expect(notesIndex).toBeGreaterThan(conflictIndex)
  })

  it('MERGE-CARD-07 conflictFiles 为空数组 → 不渲染冲突块，header 仍为蓝色', () => {
    const card = buildMergeCard(baseInput({ conflictFiles: [] }))

    expect(templateOf(card)).toBe('blue')
    expect(markdownTexts(card).some((t) => t.includes('⚠️'))).toBe(false)
  })

  it('MERGE-CARD-08 conflictNotes 为纯空白 → 不渲染说明块', () => {
    const card = buildMergeCard(baseInput({ conflictNotes: '   \n\t  ' }))

    expect(markdownTexts(card).some((t) => t.includes('为了能提交'))).toBe(false)
  })

  it('MERGE-CARD-09 三个按钮恒在：approve / rework / reject，且带 taskId 与 projectId', () => {
    const card = buildMergeCard(baseInput({ taskId: 'task-9', projectId: 'proj-9' }))

    expect(buttonActions(card)).toEqual(['approve', 'rework', 'reject'])

    const columnSet = elementsOf(card).find((el) => el.tag === 'column_set')
    expect(columnSet).toBeDefined()
    const callbacks = (columnSet?.columns ?? []).flatMap((column) =>
      (column.elements ?? []).map(
        (button) => (button as { behaviors: { value: Record<string, string> }[] }).behaviors[0]!
          .value,
      ),
    )
    for (const value of callbacks) {
      expect(value.taskId).toBe('task-9')
      expect(value.projectId).toBe('proj-9')
    }
  })

  it('MERGE-CARD-10 按钮与正文之间有一条分割线', () => {
    const card = buildMergeCard(baseInput())

    const tags = elementsOf(card).map((el) => el.tag)
    expect(tags).toContain('hr')
    expect(tags.indexOf('hr')).toBeLessThan(tags.indexOf('column_set'))
  })
})
