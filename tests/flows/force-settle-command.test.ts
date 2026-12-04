import { describe, expect, it, vi } from 'vitest'

import type { InboundMessage } from '../../src/domain/message.js'
import { handleInbound } from '../../src/flows/inbound.js'
import type { SettleTaskResult } from '../../src/flows/settle.js'
import { makeInboundHarness, PROJECT, TASK } from './inbound-harness.js'

function msg(over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    kind: 'message',
    projectId: PROJECT,
    isDefaultRoute: false,
    text: '/force-settle',
    attachments: [],
    userId: 'u_force',
    at: 0,
    chatId: 'oc_1',
    messageId: 'om_force_1',
    chatMode: 'group',
    mentionedBot: true,
    deliveryMode: 'normal',
    taskId: TASK,
    ...over,
  }
}

describe('/force-settle', () => {
  it('把当前任务、操作者与强制回退标记完整交给共享结算服务', async () => {
    const h = makeInboundHarness({ decisions: [] })
    const settleTask = vi.fn(async (): Promise<SettleTaskResult> => ({
      status: 'card',
      message: '已发送合并卡片',
    }))
    h.deps.settleTask = settleTask

    await expect(handleInbound(h.deps, msg())).resolves.toEqual({ kind: 'command', taskId: TASK })
    expect(settleTask).toHaveBeenCalledWith({
      projectId: PROJECT,
      taskId: TASK,
      mode: 'card',
      sourceId: 'om_force_1',
      operatorId: 'u_force',
      abortWorker: true,
      rewindLatestWorker: true,
    })
    expect(h.notify.sendText).not.toHaveBeenCalled()
  })

  it('未接共享结算服务时明确告知，不走普通工人轮次', async () => {
    const h = makeInboundHarness({ decisions: [] })
    await handleInbound(h.deps, msg())
    expect(h.notify.askUser).toHaveBeenCalledWith({
      projectId: PROJECT,
      taskId: TASK,
      userId: 'u_force',
      text: '强制结算未接入，请检查服务装配。',
    })
    expect(h.workerPrompts).toHaveLength(0)
  })

  it('结算失败时把真实原因发回当前任务', async () => {
    const h = makeInboundHarness({ decisions: [] })
    h.deps.settleTask = vi.fn(async (): Promise<SettleTaskResult> => ({
      status: 'failed',
      message: 'lockedHash 校验失败',
    }))
    await handleInbound(h.deps, msg())
    expect(h.notify.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT,
        taskId: TASK,
        sourceId: 'force-settle:om_force_1',
        text: expect.stringContaining('强制结算失败：lockedHash 校验失败'),
        // 失败是要人处理的事，必须叫到发指令的人
        mention: expect.objectContaining({ userId: 'u_force' }),
      }),
    )
  })
})
