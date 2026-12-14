/**
 * 卡片被飞书拒收后的纯文本降级：卡面文字按上屏顺序取出，去掉全部 markdown 标记。
 */

import { describe, expect, it } from 'vitest'

import { cardToPlainText } from '../../src/lark/card-text.js'
import { buildFailureCard } from '../../src/lark/failure-card.js'
import { buildMergeCard } from '../../src/lark/outbound.js'

const MERGE_CARD = buildMergeCard({
  projectId: 'p1',
  taskId: 't1',
  title: '合并确认 · 修好登录',
  body: '### 本轮修改\n\n**已通过门禁**，改动见 `src/a.ts`。',
  payload: { action: 'approve' },
})

describe('cardToPlainText 卡片 → 纯文本', () => {
  it('标题 → 正文 → 按钮按上屏顺序取出；config.summary 不重复，hr 跳过', () => {
    const text = cardToPlainText(MERGE_CARD)
    expect(text).toBe('合并确认 · 修好登录\n本轮修改\n\n已通过门禁，改动见 src/a.ts。\n批准合并\n打回返工')
  })

  it('折叠面板标题与内容、失败卡按钮文字都在，且不残留任何 markdown 标记', () => {
    const text = cardToPlainText(
      buildFailureCard({
        kind: 'timeout',
        title: '修好登录',
        taskId: 't1',
        projectId: 'p1',
        role: 'coder',
        reason: '<font color="red">模型 30 秒没响应</font>，见 [文档](https://example.com/a)',
        details: { errorType: 'TimeoutError', elapsedMs: 30000 },
        attemptNo: 2,
        at: Date.UTC(2026, 0, 1),
      }),
    )
    expect(text).toContain('执行超时 · 修好登录')
    expect(text).toContain('原因：\n模型 30 秒没响应，见 文档（https://example.com/a）')
    expect(text).toContain('技术细节')
    expect(text).toContain('错误类型：TimeoutError')
    expect(text).not.toContain('错误码')
    expect(text).toContain('重试')
    expect(text).toContain('放弃')
    for (const marker of ['**', '`', '<font', '{', 'retryKey', 'action']) {
      expect(text).not.toContain(marker)
    }
  })

  it('列表前缀、围栏行、引用符、单独分割线都去掉，@人 标记保留', () => {
    const card = {
      body: {
        elements: [
          {
            tag: 'markdown',
            content:
              '<at id=all></at> 请处理：\n- 第一项\n> 引用\n```sh\nnpm test\n```\n---\n***',
          },
        ],
      },
    }
    expect(cardToPlainText(card)).toBe('<at id=all></at> 请处理：\n第一项\n引用\nnpm test')
  })

  it('空卡片 / 非对象 → 空串', () => {
    expect(cardToPlainText({})).toBe('')
    expect(cardToPlainText(null)).toBe('')
    expect(cardToPlainText('x')).toBe('')
  })
})
