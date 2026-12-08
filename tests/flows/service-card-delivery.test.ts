/**
 * `Notifier.sendServiceCard` 投递语义：同一 handoffSeq 只发一次（at-least-once）。
 */

import { describe, expect, it, vi } from 'vitest'

import { Notifier } from '../../src/flows/notify.js'

function makeNotifier(): {
  notifier: Notifier
  sendServiceCard: ReturnType<typeof vi.fn>
} {
  const sendServiceCard = vi.fn(async () => undefined)
  const recorded = new Set<string>()
  const notifier = new Notifier({
    lark: {
      sendToTask: vi.fn(async () => undefined),
      askUser: vi.fn(async () => undefined),
      sendMergeCard: vi.fn(async () => undefined),
      sendFailureCard: vi.fn(async () => undefined),
      sendServiceCard,
    },
    transcript: {
      recordEffect: (_p: string, _t: string, e: { effectKey: string }) => {
        if (recorded.has(e.effectKey)) return 'duplicate' as const
        recorded.add(e.effectKey)
        return 'applied' as const
      },
      getEffect: (_p: string, _t: string, key: string) =>
        recorded.has(key) ? { kind: 'send', payload: {}, createdAt: '' } : undefined,
    },
  })
  return { notifier, sendServiceCard }
}

const input = {
  projectId: 'p1',
  taskId: 't1',
  handoffSeq: 3,
  label: '网页预览',
  command: 'npm',
  args: ['run', 'dev'],
  port: 4402,
}

describe('SVC-NOTIFY sendServiceCard', () => {
  it('SVC-NOTIFY-01 首次发送把原料交给通信层', async () => {
    const { notifier, sendServiceCard } = makeNotifier()

    expect(await notifier.sendServiceCard(input)).toBe('sent')
    expect(sendServiceCard).toHaveBeenCalledWith({
      projectId: 'p1',
      taskId: 't1',
      label: '网页预览',
      command: 'npm',
      args: ['run', 'dev'],
      port: 4402,
      // 撤回时据此识别「本轮发过服务卡」，并把任务端口上的进程停掉
      sourceId: 'service-card:3',
    })
  })

  it('SVC-NOTIFY-02 同一 handoffSeq 第二次不再发', async () => {
    const { notifier, sendServiceCard } = makeNotifier()

    await notifier.sendServiceCard(input)
    expect(await notifier.sendServiceCard(input)).toBe('duplicate')
    expect(sendServiceCard).toHaveBeenCalledTimes(1)
  })

  it('SVC-NOTIFY-03 投递失败上抛（由 auditRound 吞掉并记 warn）', async () => {
    const { notifier, sendServiceCard } = makeNotifier()
    sendServiceCard.mockRejectedValueOnce(new Error('lark down'))

    await expect(notifier.sendServiceCard(input)).rejects.toThrow('lark down')
  })
})
