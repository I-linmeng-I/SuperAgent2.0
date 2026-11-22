import { describe, it, expect, vi } from 'vitest'
import { InboundHandler } from '../../src/lark/inbound.js'
import { Router } from '../../src/lark/routing.js'
import { Dedup } from '../../src/lark/dedup.js'
import { AttachmentService, BurstAttachmentBuffer } from '../../src/lark/attachments.js'
import type { SessionDispatchPort } from '../../src/domain/ports.js'
import type { NormalizedMessage, CardActionEvent } from '@larksuite/channel'

describe('busy-steer', () => {
  it('flags deliveryMode as steer when target task is busy', async () => {
    const router = new Router('default-proj', new Map(), { getBinding: vi.fn().mockResolvedValue(undefined) } as any)
    vi.spyOn(router, 'route').mockResolvedValue({ projectId: 'proj1', taskId: 'task1', isDefaultRoute: false })

    const dispatcher: SessionDispatchPort = { isBusy: vi.fn().mockResolvedValue(true) }
    const dedup = new Dedup(1000)
    const attachments = new AttachmentService('/tmp')
    const burstBuffer = new BurstAttachmentBuffer()
    
    const handler = new InboundHandler({
      projectId: 'proj1',
      botOpenId: 'bot1',
      router,
      dedup,
      attachments,
      burstBuffer,
      dispatcher
    })

    const msg = {
      messageId: 'msg1',
      chatId: 'chat1',
      senderId: 'user1',
      chatType: 'p2p',
      content: 'hello',
      mentions: [],
      mentionedBot: false,
      createTime: Date.now(),
    } as unknown as NormalizedMessage

    const inbound = await handler.handleMessage(msg, { downloadResource: vi.fn() } as any)
    expect(inbound?.deliveryMode).toBe('steer')
  })
})
