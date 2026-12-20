/**
 * `/delete`：飞书里唯一的一键删除入口（docs/orchestration.md §4.2.1）。
 *
 * 卡片不再提供「删除」按钮 —— 删除会清理 worktree 与临时工作区、让任务彻底结束，
 * 不可反悔；用户手打指令本身即确认。这里覆盖指令落到共享结算流水线的行为，
 * 以及旧 `/reject` 别名、任务已删除 / 话题外 / 未装配三种边界。
 */

import { describe, expect, it, vi } from 'vitest'

import type { InboundMessage } from '../../src/domain/message.js'
import { handleInbound } from '../../src/flows/inbound.js'
import {
  PROJECT,
  TASK,
  charterFixture,
  makeInboundHarness,
  memEntry,
} from './inbound-harness.js'

function msg(over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    kind: 'message',
    projectId: PROJECT,
    taskId: TASK,
    isDefaultRoute: false,
    text: '/delete',
    attachments: [],
    userId: 'u1',
    senderName: '张三',
    at: 0,
    chatId: 'oc_1',
    messageId: 'om_delete',
    chatMode: 'group',
    mentionedBot: true,
    deliveryMode: 'normal',
    ...over,
  }
}

function harness(
  options: {
    active?: boolean
    settleTask?: ReturnType<typeof vi.fn>
  } = {},
) {
  const active = options.active ?? true
  const settleTask =
    options.settleTask ??
    vi.fn(async () => ({ status: 'deleted' as const, message: '已删除任务并清理工作区。' }))
  const h = makeInboundHarness({
    decisions: [],
    entries: {
      'active-tasks': active
        ? [{ ...memEntry('active-tasks', TASK, charterFixture()), body: '把功能做完' }]
        : [],
    },
    settleTask,
  })
  return { h, settleTask }
}

describe('ORC-CMD-12 /delete 指令（旧 /reject、/驳回 兼容）', () => {
  it.each(['/delete', '/删除', '/reject', '/驳回'])(
    '%s 落到共享结算流水线的 delete 分支：带发起人、中止在跑的棒、不再起工人轮',
    async (text) => {
      const { h, settleTask } = harness()

      await handleInbound(h.deps, msg({ text }))

      expect(settleTask).toHaveBeenCalledTimes(1)
      expect(settleTask.mock.calls[0]?.[0]).toMatchObject({
        projectId: PROJECT,
        taskId: TASK,
        mode: 'delete',
        sourceId: 'om_delete',
        operatorId: 'u1',
        abortWorker: true,
      })
      // 删除不是「再开一棒」，也不该换会话
      expect(h.workerPrompts).toHaveLength(0)
      expect(h.runtimeRestart).not.toHaveBeenCalled()

      const ack = h.notify.sendText.mock.calls.find(
        (call) => (call[0] as { sourceId?: string }).sourceId === 'delete-ack:om_delete',
      )
      expect(ack).toBeDefined()
      expect((ack?.[0] as { text?: string }).text).toContain('正在删除任务并清理临时工作区')
    },
  )

  it('任务已删除 / 不存在时只回一句，不调用结算', async () => {
    const { h, settleTask } = harness({ active: false })

    await handleInbound(h.deps, msg())

    expect(settleTask).not.toHaveBeenCalled()
    const text = h.notify.sendText.mock.calls
      .map((call) => (call[0] as { text?: string }).text ?? '')
      .join('\n')
    expect(text).toContain('已经删除或不存在')
  })

  it('话题外发 /delete 报作用域违规，不猜目标任务', async () => {
    const { h, settleTask } = harness()

    await handleInbound(h.deps, msg({ taskId: undefined }))

    expect(settleTask).not.toHaveBeenCalled()
    const asked = h.notify.askUser.mock.calls[0]?.[0] as { text?: string } | undefined
    expect(asked?.text).toContain('只能在任务话题内使用')
  })

  it('结算未装配时如实说「未接入」，不假装删除成功', async () => {
    const h = makeInboundHarness({
      decisions: [],
      entries: {
        'active-tasks': [{ ...memEntry('active-tasks', TASK, charterFixture()), body: '任务' }],
      },
    })

    await handleInbound(h.deps, msg())

    const asked = h.notify.askUser.mock.calls[0]?.[0] as { text?: string } | undefined
    expect(asked?.text).toContain('未接入')
  })

  it('结算没走到 deleted 时把失败原因如实发回话题', async () => {
    const settleTask = vi.fn(async () => ({
      status: 'failed' as const,
      message: '只有任务发起人可以执行此操作。',
    }))
    const { h } = harness({ settleTask })

    await handleInbound(h.deps, msg())

    const result = h.notify.sendText.mock.calls.find(
      (call) => (call[0] as { sourceId?: string }).sourceId === 'delete:om_delete',
    )
    expect((result?.[0] as { text?: string }).text).toContain('只有任务发起人')
  })
})
