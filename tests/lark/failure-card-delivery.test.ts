/**
 * 失败卡片投递：`OutboundHandler.sendFailureCard`（notify 层发卡 → 通信层投递）。
 *
 * 卡片结构本身由 `tests/lark/failure-card.test.ts` 覆盖；这里只验「接上了」：
 * 发出去的是 `format: 'card'`、红色 header、带重试/放弃按钮、投到任务话题。
 */

import { describe, expect, it, vi } from 'vitest'

import { OutboundHandler } from '../../src/lark/outbound.js'
import type { OutboundMessage } from '../../src/domain/message.js'

function setup() {
  const enqueued: OutboundMessage[] = []
  const outbox = {
    enqueue: vi.fn(async (message: OutboundMessage) => {
      enqueued.push(message)
    }),
  }
  const bindings = {
    getBindingByTask: vi.fn(async () => ({
      projectId: 'p1',
      taskId: 't1',
      chatId: 'oc_1',
      rootMessageId: 'om_root',
      topicId: 'omt_1',
    })),
  }
  const handler = new OutboundHandler(
    (() => outbox) as never,
    bindings as never,
  )
  return { handler, enqueued }
}

describe('失败卡片投递', () => {
  it('FAILCARD-DELIVER-01 投递红色卡片到任务话题，带重试/放弃按钮', async () => {
    const { handler, enqueued } = setup()

    await handler.sendFailureCard({
      projectId: 'p1',
      taskId: 't1',
      title: '任务 t1',
      kind: 'provider',
      reason: '模型服务连不上',
      attemptNo: 1,
      at: 1_732_000_000_000,
    })

    expect(enqueued).toHaveLength(1)
    const message = enqueued[0]!
    expect(message.format).toBe('card')
    expect(message.chatId).toBe('oc_1')
    expect(message.topicId).toBe('omt_1')
    expect(message.replyToMessageId).toBe('om_root')

    const card = message.content as Record<string, unknown>
    const header = card.header as { template?: string; title?: { content?: string } }
    expect(header.template).toBe('red')
    expect(header.title?.content).toContain('任务 t1')

    // 按钮动作：重试 / 放弃（卡片构造细节在 failure-card.test.ts）
    const serialized = JSON.stringify(card)
    expect(serialized).toContain('"action":"retry"')
    expect(serialized).toContain('"action":"abandon"')
    expect(serialized).toContain(`"retryKey":"t1:1:`)
  })
})
