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

  it('start-service / open-worktree 按钮允许同一张卡反复点，合并审批仍只处理一次', async () => {
    const dedup = new Dedup(1000)
    const attachments = { processAttachments: vi.fn().mockResolvedValue({ files: [] }) } as any
    const burstBuffer = {
      push: vi.fn(),
      drain: vi.fn().mockReturnValue([]),
      peekCount: vi.fn().mockReturnValue(0),
    } as any
    const dispatcher = { isBusy: vi.fn().mockResolvedValue(false) }
    const router = {
      route: vi.fn().mockResolvedValue({ projectId: 'proj1', isDefaultRoute: false }),
    } as any
    const handler = new InboundHandler({ projectId: 'proj1', router, dedup, attachments, burstBuffer, dispatcher })
    handler.setBotOpenId('bot1')
    const client = new FakeLarkBotClient({ appId: 'app1', botOpenId: 'bot1' })

    const startEvt = {
      messageId: 'm3',
      chatId: 'c1',
      operator: { openId: 'u1', name: 'User1' },
      action: {
        value: { action: 'start-service', taskId: 't1', projectId: 'proj1', command: 'npm', args: [] },
      },
    } as unknown as CardActionEvent

    const first = await handler.handleCardAction(startEvt, client)
    expect(first?.kind).toBe('card_action')
    handler.markProcessed(first!)

    // 记账后仍然放行：启动服务 = 重开，点多少次都要能用
    const second = await handler.handleCardAction(startEvt, client)
    expect(second?.kind).toBe('card_action')

    // 「打开工作目录」同理：不改任何状态，随时想再开一次
    const openEvt = {
      messageId: 'm5',
      chatId: 'c1',
      operator: { openId: 'u1', name: 'User1' },
      action: { value: { action: 'open-worktree', taskId: 't1', projectId: 'proj1' } },
    } as unknown as CardActionEvent
    const openedFirst = await handler.handleCardAction(openEvt, client)
    expect(openedFirst?.kind).toBe('card_action')
    handler.markProcessed(openedFirst!)
    expect((await handler.handleCardAction(openEvt, client))?.kind).toBe('card_action')

    const approveEvt = {
      messageId: 'm4',
      chatId: 'c1',
      operator: { openId: 'u1', name: 'User1' },
      action: { value: { action: 'approve', taskId: 't1' } },
    } as unknown as CardActionEvent
    const approved = await handler.handleCardAction(approveEvt, client)
    expect(approved?.kind).toBe('card_action')
    handler.markProcessed(approved!)

    // 普通卡片仍按「同一次点击」去重：第二次返回 null
    expect(await handler.handleCardAction(approveEvt, client)).toBeNull()
  })
})
