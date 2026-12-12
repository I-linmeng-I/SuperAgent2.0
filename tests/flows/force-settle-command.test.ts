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
    // 先回执再干活：abort / 门禁 / 基线对齐都可能耗时，不能让用户只看到「没反应」
    expect(h.notify.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT,
        taskId: TASK,
        sourceId: 'force-settle-ack:om_force_1',
        text: expect.stringContaining('收到 /force-settle'),
      }),
    )
  })

  it('发卡出口补一条「已发卡片」回执：用户要知道该去点哪张卡', async () => {
    const h = makeInboundHarness({ decisions: [] })
    h.deps.settleTask = vi.fn(async (): Promise<SettleTaskResult> => ({
      status: 'card',
      message: '已重新发送合并卡片，请再次决定。',
    }))
    await handleInbound(h.deps, msg())
    expect(h.notify.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceId: 'force-settle-card:om_force_1',
        text: expect.stringContaining('合并卡片已发出'),
      }),
    )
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

  it('失败建议按原因分流：网络不通不再说「文件冲突」', async () => {
    const send = async (message: string) => {
      const h = makeInboundHarness({ decisions: [] })
      h.deps.settleTask = vi.fn(async (): Promise<SettleTaskResult> => ({ status: 'failed', message }))
      await handleInbound(h.deps, msg())
      const failure = h.notify.sendText.mock.calls
        .map((c) => c[0] as { sourceId: string; text: string })
        .find((p) => p.sourceId.startsWith('force-settle:'))
      return failure?.text ?? ''
    }

    const network = await send(
      "git fetch origin main failed: fatal: unable to access 'https://github.com/': Could not resolve host: github.com",
    )
    expect(network).toContain('网络不通')
    expect(network).not.toContain('文件冲突')

    const conflict = await send('最终合并检查仍有冲突（src/a.ts）')
    expect(conflict).toContain('文件冲突')
  })

  it('发卡回执不谎称门禁通过：门禁说明只在卡片提醒区里', async () => {
    const h = makeInboundHarness({ decisions: [] })
    h.deps.settleTask = vi.fn(async (): Promise<SettleTaskResult> => ({
      status: 'card',
      message: '已发送合并卡片',
    }))

    await handleInbound(h.deps, msg())

    const ack = h.notify.sendText.mock.calls
      .map((c) => c[0] as { sourceId: string; text: string })
      .find((p) => p.sourceId === 'force-settle-card:om_force_1')
    expect(ack?.text).toContain('提醒区')
    expect(ack?.text).not.toContain('门禁与基线检查已通过')
  })

  it('结算失败时把真实原因发回当前任务', async () => {
    const h = makeInboundHarness({ decisions: [] })
    h.deps.settleTask = vi.fn(async (): Promise<SettleTaskResult> => ({
      status: 'failed',
      message: '冲突修复轮停滞，未提交、未发卡。',
    }))
    await handleInbound(h.deps, msg())
    expect(h.notify.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT,
        taskId: TASK,
        sourceId: 'force-settle:om_force_1',
        text: expect.stringContaining('强制结算失败：冲突修复轮停滞'),
        // 失败是要人处理的事，必须叫到发指令的人
        mention: expect.objectContaining({ userId: 'u_force' }),
      }),
    )
  })
})
