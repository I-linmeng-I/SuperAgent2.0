import { describe, it, expect, vi } from 'vitest'
import { InboundHandler } from '../../src/lark/inbound.js'
import { Dedup } from '../../src/lark/dedup.js'
import type { NormalizedMessage, CardActionEvent } from '@larksuite/channel'
import { FakeLarkBotClient } from './fake-client.js'

describe('inbound-formats', () => {
  it('parses basic messages and card actions', async () => {
    const dedup = new Dedup(1000)
    const attachments = { processAttachments: vi.fn().mockResolvedValue({ files: [] }) } as any
    const burstBuffer = { push: vi.fn(), drain: vi.fn().mockReturnValue([]), peekCount: vi.fn().mockReturnValue(0) } as any
    const dispatcher = { isBusy: vi.fn().mockResolvedValue(false) }
    const router = { route: vi.fn().mockResolvedValue({ projectId: 'proj1', isDefaultRoute: false }) } as any
    
    const handler = new InboundHandler({
      projectId: 'proj1',
      router,
      dedup,
      attachments,
      burstBuffer,
      dispatcher
    })
    
    handler.setBotOpenId('bot1')

    const client = new FakeLarkBotClient({ appId: 'app1', botOpenId: 'bot1' })

    const msg = {
      messageId: 'm1',
      senderId: 'u1',
      chatId: 'c1',
      chatMode: 'p2p',
      content: 'hello',
      createTime: 123
    } as unknown as NormalizedMessage

    const res = await handler.handleMessage(msg, client)
    expect(res?.text).toBe('hello')
    expect(res?.projectId).toBe('proj1')

    // 收到即占位：同一条消息再送一次直接被挡掉，不会再驱动一遍业务层
    const again = await handler.handleMessage(msg, client)
    expect(again).toBeNull()

    const cardEvt = {
      messageId: 'm2',
      chatId: 'c1',
      operator: { openId: 'u1', name: 'User1' },
      action: { value: { action: 'approve' } }
    } as unknown as CardActionEvent
    
    const resCard = await handler.handleCardAction(cardEvt, client)
    expect(resCard?.kind).toBe('card_action')
    expect(resCard?.cardAction?.value).toEqual({ action: 'approve' })
  })
})
