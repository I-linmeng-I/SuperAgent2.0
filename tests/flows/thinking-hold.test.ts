/**
 * 「已收到」占位卡：用户消息一到就先挂一张「🧠 思考中…」，顶着执行层冷启动
 * （起会话、拉起 MCP 子进程要几十秒，这期间原先一片空白）。
 *
 * 三条必须成立的性质：
 * 1. 工人那一棒第一次开口时**接管同一张卡**，用户看到的是一条卡从头长到尾，不是两张；
 * 2. 本轮没走到工人就结束（秒回 / 抛错）时就地折叠成「已思考」，不留悬空的「思考中」；
 * 3. 计时接续：接管后秒数从占位卡起算，不倒退。
 *
 * 时序约束另有一条：建单提示（含 worktree 路径）必须先发，占位卡排在它之后。
 */

import { describe, expect, it, vi } from 'vitest'

import type { InboundMessage } from '../../src/domain/message.js'
import type { ThinkingSegmentHandle, ThinkingStreamHandle } from '../../src/domain/ports.js'
import { continueTask, handleInbound } from '../../src/flows/inbound.js'
import { Notifier, type NotifyDeps } from '../../src/flows/notify.js'
import { createThinkingStreamController } from '../../src/flows/thinking-stream.js'
import { decisionFixture, makeInboundHarness, memEntry } from './inbound-harness.js'

const PROJECT = 'p1'
const TASK = 't1'

function fakeHandle(): { handle: ThinkingStreamHandle; retitles: string[]; summaries: string[] } {
  const retitles: string[] = []
  const summaries: string[] = []
  const handle: ThinkingStreamHandle = {
    async appendSegment(): Promise<ThinkingSegmentHandle | undefined> {
      return undefined
    },
    async retitle(title: string): Promise<void> {
      retitles.push(title)
    },
    async finish(summary: string): Promise<void> {
      summaries.push(summary)
    },
  }
  return { handle, retitles, summaries }
}

function makeNotifier(openThinkingStream: NotifyDeps['lark']['openThinkingStream']): Notifier {
  const deps = {
    lark: {
      sendToTask: vi.fn(async () => 'sent'),
      askUser: vi.fn(async () => undefined),
      sendMergeCard: vi.fn(async () => undefined),
      sendServiceCard: vi.fn(async () => undefined),
      ...(openThinkingStream ? { openThinkingStream } : {}),
    },
    transcript: {
      getEffect: vi.fn(() => undefined),
      recordEffect: vi.fn(() => 'applied' as const),
    },
  }
  return new Notifier(deps as unknown as NotifyDeps)
}

describe('THINKING-HOLD 占位卡', () => {
  it('工人接管同一张卡：只发过一张，接管后不再折叠', async () => {
    const { handle, summaries } = fakeHandle()
    const openThinkingStream = vi.fn(async () => handle)
    const notifier = makeNotifier(openThinkingStream)

    await notifier.holdThinking({ projectId: PROJECT, taskId: TASK, agent: 'worker' })
    expect(openThinkingStream).toHaveBeenCalledTimes(1)

    const taken = await notifier.openThinkingStream({ projectId: PROJECT, taskId: TASK })
    expect(taken).toBe(handle)
    // 只发过一张卡：接管没有再开新卡
    expect(openThinkingStream).toHaveBeenCalledTimes(1)
    expect(notifier.thinkingHoldElapsedMs(PROJECT, TASK)).toBeUndefined()

    // 已交接：收口归工人的思考流控制器，这里不碰这张卡
    await notifier.dropThinkingHold({ projectId: PROJECT, taskId: TASK })
    expect(summaries).toEqual([])
  })

  it('没走到工人就结束：折叠成「已思考」，且只折叠一次', async () => {
    const { handle, summaries } = fakeHandle()
    const notifier = makeNotifier(vi.fn(async () => handle))

    await notifier.holdThinking({ projectId: PROJECT, taskId: TASK })
    expect(notifier.thinkingHoldElapsedMs(PROJECT, TASK)).toBeTypeOf('number')

    await notifier.dropThinkingHold({ projectId: PROJECT, taskId: TASK })
    expect(summaries).toHaveLength(1)
    expect(summaries[0]).toContain('已思考')
    expect(notifier.thinkingHoldElapsedMs(PROJECT, TASK)).toBeUndefined()

    // 幂等：`continueTask` 的 finally 与后续路径重复调用都不会再收口
    await notifier.dropThinkingHold({ projectId: PROJECT, taskId: TASK })
    expect(summaries).toHaveLength(1)
  })

  it('重复挂卡不挂两张：旧卡先就地折叠，再开新卡', async () => {
    const { handle, summaries } = fakeHandle()
    const openThinkingStream = vi.fn(async () => handle)
    const notifier = makeNotifier(openThinkingStream)

    await notifier.holdThinking({ projectId: PROJECT, taskId: TASK })
    await notifier.holdThinking({ projectId: PROJECT, taskId: TASK })

    expect(summaries).toHaveLength(1)
    expect(openThinkingStream).toHaveBeenCalledTimes(2)
  })

  it('不同任务的占位卡互不干扰', async () => {
    const a = fakeHandle()
    const b = fakeHandle()
    const handles = [a.handle, b.handle]
    const notifier = makeNotifier(vi.fn(async () => handles.shift()))

    await notifier.holdThinking({ projectId: PROJECT, taskId: 't1' })
    await notifier.holdThinking({ projectId: PROJECT, taskId: 't2' })
    expect(a.summaries).toEqual([])

    expect(await notifier.openThinkingStream({ projectId: PROJECT, taskId: 't2' })).toBe(b.handle)
    await notifier.dropThinkingHold({ projectId: PROJECT, taskId: 't1' })
    expect(a.summaries).toHaveLength(1)
    expect(b.summaries).toEqual([])
  })

  it('心跳每 5 s 刷一次秒数，接管后停手', async () => {
    const { handle, retitles } = fakeHandle()
    const notifier = makeNotifier(vi.fn(async () => handle))
    vi.useFakeTimers()
    try {
      await notifier.holdThinking({ projectId: PROJECT, taskId: TASK, agent: 'worker' })
      await vi.advanceTimersByTimeAsync(5_000)
      expect(retitles.at(-1)).toContain('思考中')

      await notifier.openThinkingStream({ projectId: PROJECT, taskId: TASK })
      const stopped = retitles.length
      await vi.advanceTimersByTimeAsync(20_000)
      expect(retitles).toHaveLength(stopped)
    } finally {
      vi.useRealTimers()
    }
  })

  it('开卡失败不影响主流程：取不到卡就不挂，收口也不抛', async () => {
    const notifier = makeNotifier(
      vi.fn(async () => {
        throw new Error('network blip')
      }),
    )

    await expect(
      notifier.holdThinking({ projectId: PROJECT, taskId: TASK }),
    ).resolves.toBeUndefined()
    expect(notifier.thinkingHoldElapsedMs(PROJECT, TASK)).toBeUndefined()
    await expect(
      notifier.dropThinkingHold({ projectId: PROJECT, taskId: TASK }),
    ).resolves.toBeUndefined()
  })

  it('通信层没实现流式卡时静默跳过', async () => {
    const notifier = makeNotifier(undefined)

    await expect(
      notifier.holdThinking({ projectId: PROJECT, taskId: TASK }),
    ).resolves.toBeUndefined()
    expect(notifier.thinkingHoldElapsedMs(PROJECT, TASK)).toBeUndefined()
  })

  it('计时接续：控制器带上已顶过的毫秒数，秒数不倒退', async () => {
    const { handle, summaries } = fakeHandle()
    const ctrl = createThinkingStreamController({
      agent: 'worker',
      open: async () => handle,
      throttleMs: 0,
      elapsedMs: 42_000,
      now: () => 1_000,
    })

    ctrl.onActivity({ kind: 'reasoning', text: '开始干活' })
    await ctrl.finish()

    expect(summaries[0]).toBe('🧠 **[worker] 已思考（42s）**')
  })
})

describe('THINKING-HOLD 与编排的接线', () => {
  const MSG: InboundMessage = {
    kind: 'message',
    projectId: PROJECT,
    taskId: TASK,
    isDefaultRoute: false,
    text: '帮我加个按钮',
    attachments: [],
    userId: 'u1',
    at: 0,
    chatId: 'oc_1',
    messageId: 'om_1',
    chatMode: 'group',
    mentionedBot: true,
    deliveryMode: 'normal',
  }

  it('continueTask 先挂占位卡，跑完再折叠，中间才轮到工人的播报', async () => {
    const h = makeInboundHarness({
      decisions: [
        decisionFixture({ to_agent: 'worker', action: '正常流转', reason: '开始干' }),
        decisionFixture({ to_agent: null, action: '结单', reason: '做完' }),
      ],
    })

    await continueTask(h.deps, MSG, TASK, MSG.text)

    expect(h.notify.holdThinking).toHaveBeenCalledTimes(1)
    expect(h.notify.dropThinkingHold).toHaveBeenCalledTimes(1)
    const hold = h.notify.holdThinking.mock.invocationCallOrder[0]!
    const drop = h.notify.dropThinkingHold.mock.invocationCallOrder[0]!
    const firstHandoff = h.notify.sendHandoff.mock.invocationCallOrder[0]!
    expect(hold).toBeLessThan(firstHandoff)
    expect(drop).toBeGreaterThan(firstHandoff)
  })

  it('本轮抛错也折叠占位卡，不把卡挂在「思考中」', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单', reason: '做完' })],
    })
    h.deps.transcript.appendTurn = () => {
      throw new Error('raw_turn 写不进去')
    }

    await expect(continueTask(h.deps, MSG, TASK, MSG.text)).rejects.toThrow('raw_turn 写不进去')
    expect(h.notify.dropThinkingHold).toHaveBeenCalledTimes(1)
  })

  it('建单提示先发，占位卡排在它之后（用户先看到「收到」，再看到「思考中」）', async () => {
    const h = makeInboundHarness({
      routerDecision: { decision: 'create', title: '加按钮' },
      entries: {
        'project-memory': [memEntry('project-memory', 'project-position', { right: '自动化工厂' })],
      },
      decisions: [decisionFixture({ to_agent: null, action: '结单', reason: '做完' })],
    })
    const openedWhenHeld: number[] = []
    h.notify.holdThinking.mockImplementation(async () => {
      openedWhenHeld.push(h.openedTopics.length)
    })

    await handleInbound(h.deps, { ...MSG, taskId: undefined })

    expect(h.openedTopics).toHaveLength(1)
    expect(h.openedTopics[0]?.initialText).toContain('[planner] 收到，开始拆解这条任务。')
    expect(openedWhenHeld).toEqual([1])
  })
})
