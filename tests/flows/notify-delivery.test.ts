/**
 * ③ 播报投递语义 = at-least-once；⑨ 失败播报必须可见。
 *
 * ③ 原实现「先 `recordEffect` 再 `send`」是 at-most-once：`send` 一抛错账已记下，
 * 重试被当 `duplicate` 跳过 —— 消息**永久丢失**，用户看到「机器人没反应」。
 * 现在顺序是 `getEffect` 查账 → 发送 → `recordEffect` 记账。
 *
 * ⑨ 失败播报刻意**不走** `recordEffect`：它描述「这一次尝试的结果」，不是
 * 「只应发生一次的副作用」。记账会让重放时的失败通知被 `duplicate` 吞掉，
 * 失败重新变成不可见。抑制改按「任务 + 场景 + 类别 + 消息」指纹在内存里做。
 */

import { describe, expect, it, vi } from 'vitest'

import { Notifier, type FailureReport, type NotifyDeps } from '../../src/flows/notify.js'
import { HarnessRuntimeError, HarnessTimeoutError } from '../../src/harness/failures.js'

interface EffectRecord {
  effectKey: string
  kind: string
  payload: Record<string, unknown>
}

/** 极简 transcript fake：`getEffect` 查已记的 key，`recordEffect` 可配置抛错 */
function fakeTranscript(options: { recordThrows?: boolean } = {}) {
  const recorded = new Map<string, EffectRecord>()
  const recordEffect = vi.fn((_p: string, _t: string, input: EffectRecord) => {
    if (options.recordThrows) throw new Error('record failed')
    if (recorded.has(input.effectKey)) return 'duplicate' as const
    recorded.set(input.effectKey, input)
    return 'applied' as const
  })
  const getEffect = vi.fn((_p: string, _t: string, effectKey: string) =>
    recorded.has(effectKey) ? { kind: 'send', payload: recorded.get(effectKey)!.payload, createdAt: '' } : undefined,
  )
  return { recorded, recordEffect, getEffect }
}

function fakeLark(options: { sendThrows?: Error | number } = {}) {
  let remaining = typeof options.sendThrows === 'number' ? options.sendThrows : options.sendThrows ? Infinity : 0
  const maybeThrow = () => {
    if (remaining > 0) {
      remaining -= 1
      const err = options.sendThrows
      throw err instanceof Error ? err : new Error('send failed')
    }
  }
  return {
    sendToTask: vi.fn(async () => maybeThrow()),
    askUser: vi.fn(async () => {}),
    sendMergeCard: vi.fn(async () => maybeThrow()),
    sendServiceCard: vi.fn(async () => {}),
  }
}

function makeNotifier(options: { sendThrows?: Error | number; recordThrows?: boolean } = {}) {
  const transcript = fakeTranscript(options)
  const lark = fakeLark(options)
  const deps: NotifyDeps = {
    lark,
    transcript: { getEffect: transcript.getEffect, recordEffect: transcript.recordEffect },
  }
  return { notifier: new Notifier(deps), transcript, lark }
}

const failure = (message = '进程崩了') => new HarnessRuntimeError(message)

const report = (over: Partial<FailureReport> = {}): FailureReport => ({
  projectId: 'p1',
  taskId: 't1',
  scene: '工人执行',
  failure: failure(),
  ...over,
})

describe('③ 播报 at-least-once', () => {
  it('NOTIFY-01 send 抛错时不记账，下一轮会重发', async () => {
    const { notifier, transcript, lark } = makeNotifier({ sendThrows: new Error('网络抖动') })

    await expect(
      notifier.sendHandoff({ projectId: 'p1', taskId: 't1', handoffSeq: 3, text: '第一棒' }),
    ).rejects.toThrow('网络抖动')

    expect(transcript.recordEffect).not.toHaveBeenCalled()
    expect(transcript.recorded.size).toBe(0)

    // 重试：账上没有记录 ⇒ 不是 duplicate ⇒ 真的再发一次
    await expect(
      notifier.sendHandoff({ projectId: 'p1', taskId: 't1', handoffSeq: 3, text: '第一棒' }),
    ).rejects.toThrow('网络抖动')
    expect(lark.sendMergeCard).toHaveBeenCalledTimes(2)
  })

  it('NOTIFY-02 已成功记账的同一 handoffSeq 不再重发', async () => {
    const { notifier, transcript, lark } = makeNotifier()

    await expect(
      notifier.sendHandoff({ projectId: 'p1', taskId: 't1', handoffSeq: 3, text: '第一棒' }),
    ).resolves.toBe('sent')
    await expect(
      notifier.sendHandoff({ projectId: 'p1', taskId: 't1', handoffSeq: 3, text: '第一棒' }),
    ).resolves.toBe('duplicate')

    expect(lark.sendMergeCard).toHaveBeenCalledTimes(1)
    expect(transcript.recordEffect).toHaveBeenCalledTimes(1)
  })

  it('NOTIFY-03 记账本身抛错不算发送失败', async () => {
    const { notifier, transcript } = makeNotifier({ recordThrows: true })

    await expect(
      notifier.sendHandoff({ projectId: 'p1', taskId: 't1', handoffSeq: 1, text: '第一棒' }),
    ).resolves.toBe('sent')
    expect(transcript.recordEffect).toHaveBeenCalledTimes(1)
  })

  it('NOTIFY-04 mention 同样先发后记账，@ 合进同一张卡', async () => {
    const { notifier, transcript, lark } = makeNotifier()

    await expect(
      notifier.sendHandoff({
        projectId: 'p1',
        taskId: 't1',
        handoffSeq: 2,
        text: '需你确认',
        mention: { userId: 'u1' },
      }),
    ).resolves.toBe('sent')

    expect(lark.sendMergeCard).toHaveBeenCalledTimes(1)
    expect(lark.askUser).not.toHaveBeenCalled()
    expect(lark.sendToTask).not.toHaveBeenCalled()
    expect(transcript.recorded.size).toBe(1)
  })

  it('NOTIFY-05 发附件后交接卡只显示本地文件名，保留网络链接和表格', async () => {
    const { notifier, lark } = makeNotifier()
    const task = { projectId: 'p1', taskId: 't1' }
    const filePath = './dist/evidence/RuaCat.mp4'
    await notifier.sendArtifact({ ...task, sourceId: '3', kind: 'file', filePath, fileName: 'RuaCat.mp4' })
    await notifier.sendHandoff({
      ...task,
      handoffSeq: 3,
      text: `![实测](./dist/evidence/RuaCat.gif)\n\n[回放](${filePath})\n\n[详情](https://example.org/video)\n\n|项目|结果|\n|---|---|\n|通关|通过|`,
    })
    expect(lark.sendToTask).toHaveBeenCalledWith(expect.objectContaining({ format: 'file' }))
    expect(lark.sendMergeCard).toHaveBeenCalledTimes(1)
    const card = JSON.stringify(lark.sendMergeCard.mock.calls[0])
    expect(card).toContain('`RuaCat.gif`')
    expect(card).toContain('`RuaCat.mp4`')
    expect(card).not.toContain('./dist/')
    expect(card).toContain('[详情](https://example.org/video)')
    expect(card).toContain('|通关|通过|')
  })
})

describe('⑨ 失败播报可见', () => {
  it('FAILVIS-01 同一指纹在 TTL 内只发一次', async () => {
    const { notifier, lark } = makeNotifier()

    await notifier.sendFailure(report())
    await notifier.sendFailure(report())

    expect(lark.sendToTask).toHaveBeenCalledTimes(1)
  })

  it('FAILVIS-02 场景 / 类别不同则各自播报', async () => {
    const { notifier, lark } = makeNotifier()

    await notifier.sendFailure(report())
    await notifier.sendFailure(report({ scene: '/undo 中止工人' }))
    await notifier.sendFailure(
      report({ failure: new HarnessTimeoutError('进程崩了', { elapsedMs: 1, timeoutMs: 1 }) }),
    )

    expect(lark.sendToTask).toHaveBeenCalledTimes(3)
  })

  it('FAILVIS-03 刻意不记账：重放时不会被 duplicate 吞掉', async () => {
    const { notifier, transcript } = makeNotifier()

    await notifier.sendFailure(report())

    expect(transcript.getEffect).not.toHaveBeenCalled()
    expect(transcript.recordEffect).not.toHaveBeenCalled()
  })

  it('FAILVIS-04 播报内容含场景、建议操作与原因，且原因超长截断', async () => {
    const { notifier, lark } = makeNotifier()

    await notifier.sendFailure(report({ scene: '工人执行', failure: failure('x'.repeat(1000)) }))

    const content = lark.sendToTask.mock.calls[0]![0].content as string
    const lines = content.split('\n')
    expect(lines[1]).toContain('t1')
    expect(lines[1]).toContain('p1')
    expect(content).toContain('工人执行')
    expect(lines[2]).toContain('建议操作')
    expect(lines[3]!.length).toBeLessThan(400)
    expect(lines[3]!.endsWith('…')).toBe(true)
  })

  it('FAILVIS-05 投递失败不再抛错（失败的通知不能二次失败）', async () => {
    const { notifier } = makeNotifier({ sendThrows: new Error('飞书挂了') })

    await expect(notifier.sendFailure(report())).resolves.toBeUndefined()
  })

  it('FAILVIS-06 TTL 过期后同一指纹重新播报', async () => {
    vi.useFakeTimers()
    try {
      const { notifier, lark } = makeNotifier()

      await notifier.sendFailure(report())
      expect(lark.sendToTask).toHaveBeenCalledTimes(1)

      vi.advanceTimersByTime(61_000)
      await notifier.sendFailure(report())
      expect(lark.sendToTask).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('NOTIFY-ASK-01 askUser 透传显式 target（无 taskId 时不丢投递目标）', async () => {
    const { notifier, lark } = makeNotifier()
    const target = { chatId: 'oc_1', messageId: 'om_1', threadId: 'omt_1' }

    await notifier.askUser({
      projectId: 'p1',
      target,
      userId: 'u1',
      text: '提示文案',
    })

    expect(lark.askUser).toHaveBeenCalledWith({
      projectId: 'p1',
      target,
      userId: 'u1',
      text: '提示文案',
    })
  })

  /**
   * `/undo` 撤回本轮消息时按 `sourceId` 排除自己的回执：来源键必须在
   * Notifier → Lark 这一段就带上，否则台账里看不出来源，回执会被自己撤掉。
   */
  it('NOTIFY-SRC-01 sendText 无 mention 时把 sourceId 透传给 sendToTask', async () => {
    const { notifier, lark } = makeNotifier()

    await notifier.sendText({
      projectId: 'p1',
      taskId: 't1',
      sourceId: 'undo-ack:om_9',
      text: '收到 /undo',
    })

    expect(lark.sendToTask).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'p1',
        taskId: 't1',
        sourceId: 'undo-ack:om_9',
      }),
    )
  })

  it('NOTIFY-SRC-02 sendText 带 mention 时把 sourceId 透传给 askUser', async () => {
    const { notifier, lark } = makeNotifier()

    await notifier.sendText({
      projectId: 'p1',
      taskId: 't1',
      sourceId: 'stop:om_9',
      text: '已回退本轮',
      mention: { userId: 'u1' },
    })

    expect(lark.askUser).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'p1',
        taskId: 't1',
        sourceId: 'stop:om_9',
        format: 'markdown',
      }),
    )
  })

  it('NOTIFY-SRC-03 服务启动卡带 service-card 来源键（撤回时据此停进程）', async () => {
    const { notifier, lark } = makeNotifier()

    await notifier.sendServiceCard({
      projectId: 'p1',
      taskId: 't1',
      handoffSeq: 7,
      label: '网页预览',
      command: 'node',
      args: ['server.js'],
      port: 4400,
    })

    expect(lark.sendServiceCard).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: 'p1',
        taskId: 't1',
        port: 4400,
        sourceId: 'service-card:7',
      }),
    )
  })

  it('NOTIFY-HALT-01 熔断卡不再带重开 / 驳回按钮，去向只靠文字指令', async () => {
    const { notifier, lark } = makeNotifier()

    await notifier.sendHaltCard({
      projectId: 'p1',
      taskId: 't1',
      body: '想重开发 /reset；想放弃发 /reject。',
    })

    const card = lark.sendMergeCard.mock.calls[0]![0] as {
      buttons?: unknown[]
      body?: string
      title?: string
    }
    expect(card.buttons).toEqual([])
    expect(card.title).toContain('等你定去向')
    expect(card.body).toContain('/reset')
    expect(card.body).toContain('/reject')
  })

  it('NOTIFY-WT-01 目录卡与建单开场同规格：标题栏写开场句 + 单个「打开工作目录」按钮', async () => {
    const { notifier, lark } = makeNotifier()

    await notifier.sendWorktreeCard({
      projectId: 'p1',
      taskId: 't1',
      title: '已重开（plain）。新会话已建立。',
      body: '目录说明',
    })

    const card = lark.sendMergeCard.mock.calls[0]![0] as {
      buttons?: unknown[]
      body?: string
      title?: string
    }
    expect(card.title).toBe('已重开（plain）。新会话已建立。')
    expect(card.body).toContain('目录说明')
    expect(card.buttons).toEqual([{ action: 'open-worktree', label: '📂 打开工作目录', type: 'default' }])
  })

  it('NOTIFY-STATUS-01 状态卡：markdown 正文 + @ 发送者 + 单个「打开工作目录」按钮，同一 sourceId 去重', async () => {
    const { notifier, lark } = makeNotifier()
    const input = {
      projectId: 'p1',
      taskId: 't1',
      sourceId: 'status:om_1',
      text: '**当前角色**：worker\n\n- 运行状态：空闲',
      mention: { userId: 'u1' },
    }

    await expect(notifier.sendStatusCard(input)).resolves.toBe('sent')
    await expect(notifier.sendStatusCard(input)).resolves.toBe('duplicate')

    expect(lark.sendMergeCard).toHaveBeenCalledTimes(1)
    const card = lark.sendMergeCard.mock.calls[0]![0] as {
      title?: string
      body?: string
      buttons?: unknown[]
      sourceId?: string
    }
    expect(card.title).toBe('任务状态')
    expect(card.body).toContain('<at id=u1></at>')
    expect(card.body).toContain('**当前角色**：worker')
    expect(card.buttons).toEqual([{ action: 'open-worktree', label: '📂 打开工作目录', type: 'default' }])
    expect(card.sourceId).toBe('status:om_1')
  })
})
