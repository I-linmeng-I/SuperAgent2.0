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
    text: '/submit',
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

describe('/submit（旧 /force-settle 兼容）', () => {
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
        text: '收到 /submit，正在中止当前聊天、重跑检查项并准备发送合并卡片…',
      }),
    )
  })

  it('旧 /force-settle 仍落到同一合并指令', async () => {
    const h = makeInboundHarness({ decisions: [] })
    const settleTask = vi.fn(async (): Promise<SettleTaskResult> => ({
      status: 'card',
      message: '已发送合并卡片',
    }))
    h.deps.settleTask = settleTask

    await handleInbound(h.deps, msg({ text: '/force-settle' }))

    expect(settleTask).toHaveBeenCalledTimes(1)
    expect(h.notify.sendText).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceId: 'force-settle-ack:om_force_1',
        text: '收到 /force-settle，正在中止当前聊天、重跑检查项并准备发送合并卡片…',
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
        text: '✅ 基线检查已通过，合并卡片发送中，请等待卡片并选择「批准合并」或「打回返工」（删除任务请手打 /delete，也可在面板点「删除」）。',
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

  it('失败建议统一：任务产出没丢，可重发或去面板跳过结算', async () => {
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
    expect(network).toContain('⚠️ 合并失败：')
    expect(network).toContain('任务产出没有丢')
    expect(network).toContain('网页面板')

    const conflict = await send('最终合并检查仍有冲突（src/a.ts）')
    expect(conflict).toContain('⚠️ 合并失败：最终合并检查仍有冲突（src/a.ts）')
    expect(conflict).not.toContain('覆盖')
  })

  it('基线脏只由基线处理卡说明，不再补文本', async () => {
    const h = makeInboundHarness({ decisions: [] })
    h.deps.settleTask = vi.fn(
      async (): Promise<SettleTaskResult> => ({
        status: 'blocked',
        message:
          '基线工作区有未提交改动（AGENTS.md），git 拒绝合并；已发「基线处理」卡，请在上面选择提交或丢弃后合并。',
      }),
    )

    await handleInbound(h.deps, msg())

    const texts = h.notify.sendText.mock.calls.map((c) => c[0] as { sourceId: string; text: string })
    expect(texts.some((p) => p.sourceId.startsWith('force-settle-blocked:'))).toBe(false)
    // 不再走失败播报
    expect(texts.some((p) => p.sourceId.startsWith('force-settle:'))).toBe(false)
  })

  it('发卡回执一句话：基线已过，等卡片再选', async () => {
    const h = makeInboundHarness({ decisions: [] })
    h.deps.settleTask = vi.fn(async (): Promise<SettleTaskResult> => ({
      status: 'card',
      message: '已发送合并卡片',
    }))

    await handleInbound(h.deps, msg())

    const ack = h.notify.sendText.mock.calls
      .map((c) => c[0] as { sourceId: string; text: string })
      .find((p) => p.sourceId === 'force-settle-card:om_force_1')
    expect(ack?.text).toBe(
      '✅ 基线检查已通过，合并卡片发送中，请等待卡片并选择「批准合并」或「打回返工」（删除任务请手打 /delete，也可在面板点「删除」）。',
    )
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
        text: expect.stringContaining('合并失败：冲突修复轮停滞'),
        // 失败是要人处理的事，必须叫到发指令的人
        mention: expect.objectContaining({ userId: 'u_force' }),
      }),
    )
  })
})
