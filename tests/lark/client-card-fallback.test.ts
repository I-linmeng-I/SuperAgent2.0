/**
 * B4 回归：`RealLarkBotClient.sendMessage` 的卡片内容解析失败不得上抛。
 *
 * 原先 `JSON.parse(message.content)` 在 try 之外，非 JSON 字符串会抛 SyntaxError，
 * `createCard` / `raw-card` 两条兜底都不可达，整条消息直接丢失。
 * 现在解析失败降级为文本发送。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

import { CARD_RETRY_DELAY_MS, RealLarkBotClient } from '../../src/lark/client.js'
import type { OutboundMessage } from '../../src/domain/message.js'

interface SendCall {
  chatId: string
  payload: Record<string, unknown>
  opts?: unknown
}

/** 只实现 sendMessage 卡片路径用到的方法，其余不碰 */
class FakeChannel {
  readonly sends: SendCall[] = []
  readonly created: object[] = []
  readonly cardUpdates: Array<{ messageId: string; card: object }> = []
  readonly cardIdUpdates: Array<{ cardId: string; card: object; sequence: number }> = []

  private seq = 0

  async send(chatId: string, payload: Record<string, unknown>, opts?: unknown) {
    this.sends.push({ chatId, payload, opts })
    this.seq += 1
    return { messageId: `om_fake_${this.seq}` }
  }

  async createCard(card: object) {
    this.created.push(card)
    return { cardId: `card_fake_${this.created.length}` }
  }

  async updateCard(messageId: string, card: object) {
    this.cardUpdates.push({ messageId, card })
    return { messageId }
  }

  async updateCardById(cardId: string, card: object, sequence: number) {
    this.cardIdUpdates.push({ cardId, card, sequence })
    return { cardId }
  }
}

function makeClient(
  channel: FakeChannel = new FakeChannel(),
): { client: RealLarkBotClient; channel: FakeChannel } {
  const client = new RealLarkBotClient({ appId: 'cli_test', appSecret: 'sec_test' })
  // 构造器内部自建 channel（无网络动作）；测试直接替换成假实现。
  ;(client as unknown as { channel: FakeChannel }).channel = channel
  return { client, channel }
}

/** 卡片路径（createCard / cardId / raw card）全被拒收，纯文本照常走 */
class CardRejectingChannel extends FakeChannel {
  async createCard(): Promise<{ cardId: string }> {
    throw new Error('card rejected')
  }

  async send(chatId: string, payload: Record<string, unknown>, opts?: unknown) {
    if ('cardId' in payload || 'card' in payload) throw new Error('card rejected')
    return super.send(chatId, payload, opts)
  }
}

/** 连纯文本都被拒收 */
class RejectAllChannel extends FakeChannel {
  async createCard(): Promise<{ cardId: string }> {
    throw new Error('card rejected')
  }

  async send(): Promise<{ messageId: string }> {
    throw new Error('all rejected')
  }
}

/** 第一次建卡失败（模拟 DNS 瞬断），重试则成功 */
class FlakyCardChannel extends FakeChannel {
  cardAttempts = 0

  async createCard(card: object) {
    this.cardAttempts += 1
    if (this.cardAttempts === 1) throw new Error('getaddrinfo ENOTFOUND open.feishu.cn')
    return super.createCard(card)
  }
}

function cardMessage(content: string | object, extra: Partial<OutboundMessage> = {}): OutboundMessage {
  return {
    projectId: 'p1',
    chatId: 'oc_chat',
    format: 'card',
    content,
    ...extra,
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('lark/client sendMessage 卡片兜底（B4）', () => {
  it('B4-1: 非 JSON 字符串内容 → 降级为文本发送，不抛错', async () => {
    const { client, channel } = makeClient()

    const res = await client.sendMessage(cardMessage('这不是 JSON {{{'))

    expect(res.messageId).toBe('om_fake_1')
    expect(channel.created).toHaveLength(0)
    expect(channel.sends).toHaveLength(1)
    expect(channel.sends[0]?.payload).toEqual({ text: '这不是 JSON {{{' })
  })

  it('B4-2: 解析失败时仍透传 replyTo / replyInThread 选项', async () => {
    const { client, channel } = makeClient()

    await client.sendMessage(
      cardMessage('not json', { replyToMessageId: 'om_parent', replyInThread: true }),
    )

    expect(channel.sends[0]?.opts).toEqual({ replyTo: 'om_parent', replyInThread: true })
  })

  it('B4-3: 合法 JSON 字符串 → 走 createCard + cardId 发送', async () => {
    const { client, channel } = makeClient()
    const card = { elements: [{ tag: 'markdown', content: 'hi' }] }

    const res = await client.sendMessage(cardMessage(JSON.stringify(card)))

    expect(channel.created).toEqual([card])
    expect(channel.sends[0]?.payload).toEqual({ cardId: 'card_fake_1' })
    expect(res.messageId).toBe('om_fake_1')
  })

  it('B4-4: 对象内容 → 不解析，直接 createCard', async () => {
    const { client, channel } = makeClient()
    const card = { elements: [] }

    await client.sendMessage(cardMessage(card))

    expect(channel.created).toEqual([card])
    expect(channel.sends).toHaveLength(1)
  })

  it('B4-5: 非 JSON 内容 + updateMessageId → 降级新发文本，不抛错也不静默丢弃', async () => {
    const { client, channel } = makeClient()

    const res = await client.sendMessage(cardMessage('bad json', { updateMessageId: 'om_old' }))

    expect(res.messageId).toBe('om_fake_1')
    expect(channel.cardUpdates).toHaveLength(0)
    expect(channel.cardIdUpdates).toHaveLength(0)
    expect(channel.sends[0]?.payload).toEqual({ text: 'bad json' })
  })

  it('B4-6: 卡片连续两次都被拒收 → 降级纯文本，文字在且无 markdown 标记', async () => {
    vi.useFakeTimers()
    const channel = new CardRejectingChannel()
    const { client } = makeClient(channel)
    const card = {
      header: { title: { tag: 'plain_text', content: '合并确认' } },
      body: {
        elements: [
          { tag: 'markdown', content: '**已通过门禁**，见 `src/a.ts`' },
          { tag: 'hr' },
          {
            tag: 'column_set',
            columns: [
              {
                tag: 'column',
                elements: [{ tag: 'button', text: { tag: 'plain_text', content: '批准合并' } }],
              },
            ],
          },
        ],
      },
    }

    const pending = client.sendMessage(cardMessage(card))
    await vi.advanceTimersByTimeAsync(CARD_RETRY_DELAY_MS)
    const res = await pending

    expect(res.messageId).toBe('om_fake_1')
    expect(channel.created).toHaveLength(0)
    expect(channel.sends).toHaveLength(1)
    expect(channel.sends[0]?.payload).toEqual({ text: '合并确认\n已通过门禁，见 src/a.ts\n批准合并' })
  })

  it('B4-7: 纯文本也被拒收 → 上抛原错误，不静默丢弃', async () => {
    vi.useFakeTimers()
    const { client } = makeClient(new RejectAllChannel())

    const card = { body: { elements: [{ tag: 'markdown', content: '正文' }] } }
    const pending = client.sendMessage(cardMessage(card))
    const assertion = expect(pending).rejects.toThrow('all rejected')
    await vi.advanceTimersByTimeAsync(CARD_RETRY_DELAY_MS)
    await assertion
  })

  it('B4-8: 卡片里取不出文字 → 上抛卡片发送失败，不发空文本', async () => {
    vi.useFakeTimers()
    const channel = new CardRejectingChannel()
    const { client } = makeClient(channel)

    const pending = client.sendMessage(cardMessage({}))
    const assertion = expect(pending).rejects.toThrow('card rejected')
    await vi.advanceTimersByTimeAsync(CARD_RETRY_DELAY_MS)
    await assertion
    expect(channel.sends).toHaveLength(0)
  })

  it('B4-9: 卡片第一次发送失败、等待 1 秒后重试成功 → 不降级纯文本', async () => {
    vi.useFakeTimers()
    const channel = new FlakyCardChannel()
    const { client } = makeClient(channel)
    const card = { body: { elements: [{ tag: 'markdown', content: '正文' }] } }

    const pending = client.sendMessage(cardMessage(card))
    await vi.advanceTimersByTimeAsync(CARD_RETRY_DELAY_MS)
    const res = await pending

    expect(channel.cardAttempts).toBe(2)
    expect(channel.sends).toHaveLength(1)
    expect(channel.sends[0]?.payload).toEqual({ cardId: 'card_fake_1' })
    expect(res.messageId).toBe('om_fake_1')
  })

  it('B4-10: 未到 1 秒不发起第二次尝试', async () => {
    vi.useFakeTimers()
    const channel = new FlakyCardChannel()
    const { client } = makeClient(channel)

    const pending = client.sendMessage(cardMessage({}))
    await vi.advanceTimersByTimeAsync(CARD_RETRY_DELAY_MS - 1)
    expect(channel.cardAttempts).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(channel.cardAttempts).toBe(2)
  })

  it('B4-11: 流式卡片第一次建卡失败、重试成功', async () => {
    vi.useFakeTimers()
    const channel = new FlakyCardChannel()
    const { client } = makeClient(channel)

    const pending = client.createAndSendStreamingCard({
      chatId: 'oc_chat',
      card: { body: { elements: [] } },
    })
    await vi.advanceTimersByTimeAsync(CARD_RETRY_DELAY_MS)
    const res = await pending

    expect(channel.cardAttempts).toBe(2)
    expect(res.cardId).toBe('card_fake_1')
  })

  it('B4-12: 流式卡片连续两次失败 → 抛错', async () => {
    vi.useFakeTimers()
    const channel = new CardRejectingChannel()
    const { client } = makeClient(channel)

    const pending = client.createAndSendStreamingCard({
      chatId: 'oc_chat',
      card: { body: { elements: [] } },
    })
    const assertion = expect(pending).rejects.toThrow('card rejected')
    await vi.advanceTimersByTimeAsync(CARD_RETRY_DELAY_MS)
    await assertion
  })
})
