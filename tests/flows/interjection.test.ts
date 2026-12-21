/**
 * ORC-STEER：工人轮仍在思考时用户插话 —— 先 stop（与 `/stop` 同一动作），再直接发送新消息。
 *
 * 不存在「撤回 + 合并重发」：不回退会话 / 文件、不撤回消息、不改写已有的用户轮次。
 * 已 stop 的同一工人会话则直接正常发送，不再重复 stop；空闲 / 审计在跑仍排队（不触碰运行中的轮次）。
 */

import { describe, expect, it } from 'vitest'

import { handleInbound } from '../../src/flows/inbound.js'
import type { InboundMessage } from '../../src/domain/message.js'
import {
  PROJECT,
  TASK,
  charterFixture,
  decisionFixture,
  makeInboundHarness,
  memEntry,
  type HarnessOptions,
} from './inbound-harness.js'

const INTERJECTION = '顺便把 README 也补上'

function msg(text: string, over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    kind: 'message',
    projectId: PROJECT,
    isDefaultRoute: false,
    text,
    attachments: [],
    userId: 'u1',
    at: 0,
    chatId: 'oc_1',
    messageId: 'om_9',
    chatMode: 'group',
    mentionedBot: true,
    deliveryMode: 'normal',
    taskId: TASK,
    ...over,
  }
}

/** 工人轮在飞：`runtime.progress` 认 `worker:` 前缀 */
function harness(over: Partial<HarnessOptions> = {}) {
  return makeInboundHarness({
    decisions: [decisionFixture()],
    entries: {
      'active-tasks': [
        { ...memEntry('active-tasks', TASK, charterFixture()), body: '把 outbox 的重排做完' },
      ],
      'project-memory': [memEntry('project-memory', 'project-position', { text: '自动化工厂' })],
    },
    lastTurn: {
      turnSeq: 1,
      createdAt: '2026-01-01T00:00:01.000Z',
      content: '把 outbox 的重排做完',
    },
    runtimeProgress: (sessionKey) =>
      sessionKey.startsWith('worker:') ? { elapsedMs: 1000, toolCalls: 3 } : undefined,
    rewindPoints: ['ev_in_flight'],
    ...over,
  })
}

function sentIds(h: ReturnType<typeof harness>): string[] {
  return h.notify.sendText.mock.calls.map((call) => (call[0] as { sourceId: string }).sourceId)
}

function sentTexts(h: ReturnType<typeof harness>): string[] {
  return h.notify.sendText.mock.calls.map((call) => (call[0] as { text: string }).text)
}

describe('ORC-STEER-01 思考中插话：先 stop 再直接发送新消息，不撤回不合并', () => {
  it('停止在跑的工人轮，然后新增一条独立用户轮次直接发送', async () => {
    const h = harness()

    const outcome = await handleInbound(h.deps, msg(INTERJECTION))

    expect(outcome).toEqual({ kind: 'attached', taskId: TASK })
    // 与 `/stop` 同一动作：中止正在跑的工人会话
    expect(h.deps.runtime.abort).toHaveBeenCalledWith(`worker:${PROJECT}/${TASK}`)
    // 撤回合完全不存在：不回退会话、不还原文件、不撤回消息
    expect(h.deps.runtime.rewind).not.toHaveBeenCalled()
    expect(h.git.restoreRoundSnapshot).not.toHaveBeenCalled()
    expect(sentIds(h).some((id) => id.startsWith('steer'))).toBe(false)
    expect(sentTexts(h).some((text) => text.includes('并进原需求'))).toBe(false)
    // 新消息落成独立的新用户轮次，内容只有这一句
    const userTurns = h.turns.filter((turn) => turn.speakerRole === 'user')
    expect(userTurns).toHaveLength(1)
    expect(userTurns[0]?.content).toBe(INTERJECTION)
    expect(h.workerPrompts[0]).toContain(INTERJECTION)
  })
})

describe('ORC-STEER-02 不触碰运行中轮次的情形与附件', () => {
  it('空闲 → 不 stop，正常新增一条用户轮次', async () => {
    const h = harness({ runtimeProgress: () => undefined })

    await handleInbound(h.deps, msg(INTERJECTION))

    expect(h.deps.runtime.abort).not.toHaveBeenCalled()
    expect(h.turns.some((turn) => turn.speakerRole === 'user')).toBe(true)
  })

  it('审计在跑（工人已输出）→ 不 stop，照常排队', async () => {
    const h = harness({
      runtimeProgress: (sessionKey) =>
        sessionKey.startsWith('review:') ? { elapsedMs: 500, toolCalls: 0 } : undefined,
    })

    await handleInbound(h.deps, msg(INTERJECTION))

    expect(h.deps.runtime.abort).not.toHaveBeenCalled()
    expect(h.deps.runtime.rewind).not.toHaveBeenCalled()
    expect(h.turns.some((turn) => turn.speakerRole === 'user')).toBe(true)
  })

  it('带附件 → 仍先 stop，再按普通消息发送（附件随新消息正常落盘）', async () => {
    const h = harness()

    await handleInbound(
      h.deps,
      msg(INTERJECTION, {
        attachments: [{ originalName: 'a.png' }] as unknown as InboundMessage['attachments'],
      }),
    )

    expect(h.deps.runtime.abort).toHaveBeenCalledWith(`worker:${PROJECT}/${TASK}`)
    expect(h.deps.runtime.rewind).not.toHaveBeenCalled()
    expect(h.turns.some((turn) => turn.speakerRole === 'user')).toBe(true)
  })

  it('末尾是工人轮次（第 k>1 棒）→ 仍先 stop，再直接发送新消息', async () => {
    const h = harness({
      lastTurn: {
        turnSeq: 2,
        createdAt: '2026-01-01T00:00:02.000Z',
        content: '第 1 棒完成',
        speakerRole: 'worker',
      },
    })

    await handleInbound(h.deps, msg(INTERJECTION))

    expect(h.deps.runtime.abort).toHaveBeenCalledWith(`worker:${PROJECT}/${TASK}`)
    expect(h.deps.runtime.rewind).not.toHaveBeenCalled()
    expect(h.turns.some((turn) => turn.speakerRole === 'user')).toBe(true)
  })
})

describe('ORC-STEER-03 已 stop 后发消息：不再重复 stop，直接正常发送', () => {  it('/stop 后再发消息 → 不再次 abort，也不回退合并，直接新增用户轮次', async () => {
    const h = harness()
    await handleInbound(h.deps, msg('/stop', { messageId: 'om_stop' }))
    expect(h.deps.runtime.abort).toHaveBeenCalledWith(`worker:${PROJECT}/${TASK}`)
    h.deps.runtime.abort.mockClear()

    // progress 仍报告 worker 在跑（模拟 abort 收尾窗口），但状态已是「已 stop」
    await handleInbound(h.deps, msg(INTERJECTION, { messageId: 'om_msg' }))

    expect(h.deps.runtime.abort).not.toHaveBeenCalled()
    expect(h.deps.runtime.rewind).not.toHaveBeenCalled()
    expect(sentIds(h).some((id) => id.startsWith('steer'))).toBe(false)
    expect(sentTexts(h).some((text) => text.includes('并进原需求'))).toBe(false)
    const userTurns = h.turns.filter((turn) => turn.speakerRole === 'user')
    expect(userTurns).toHaveLength(1)
    expect(userTurns[0]?.content).toBe(INTERJECTION)
  })

  it('正常发送开启新一轮后，再在思考中插话仍先 stop 再发送', async () => {
    const h = harness()
    await handleInbound(h.deps, msg('/stop', { messageId: 'om_stop' }))
    await handleInbound(h.deps, msg(INTERJECTION, { messageId: 'om_msg1' }))
    h.deps.runtime.abort.mockClear()

    await handleInbound(h.deps, msg('再补一句', { messageId: 'om_msg2' }))

    expect(h.deps.runtime.abort).toHaveBeenCalledWith(`worker:${PROJECT}/${TASK}`)
    expect(h.deps.runtime.rewind).not.toHaveBeenCalled()
    const userTurns = h.turns.filter((turn) => turn.speakerRole === 'user')
    expect(userTurns.map((turn) => turn.content)).toEqual([INTERJECTION, '再补一句'])
  })
})

describe('ORC-STEER-04 stop 后的发送直接交给原角色块，不经过 planner 中转', () => {
  it('工作流原角色 writer：/stop 后新消息直接进入 writer 那一棒，planner 不在发送前被调用', async () => {
    let plannerCallsBeforeWorker = -1
    let h!: ReturnType<typeof harness>
    h = harness({
      workflow: [
        {
          role: 'writer',
          isEntry: true,
          expectedOutput: '写出初稿',
          handsOffTo: ['checker'],
          maxRejectRounds: 1,
        },
        {
          role: 'checker',
          isEntry: false,
          expectedOutput: '检查初稿',
          handsOffTo: [],
          maxRejectRounds: 1,
        },
      ],
      charter: { current_agent: 'writer' },
      onWorkerRound: () => {
        plannerCallsBeforeWorker = h.plannerPrompts.length
      },
    })

    await handleInbound(h.deps, msg('/stop', { messageId: 'om_stop' }))
    h.plannerPrompts.length = 0
    h.routerPrompts.length = 0

    await handleInbound(h.deps, msg(INTERJECTION, { messageId: 'om_msg2' }))

    // 发送阶段不经过 router / planner 判定，也不被改派到别的角色
    expect(h.routerPrompts).toEqual([])
    expect(plannerCallsBeforeWorker).toBe(0)
    expect(h.workerPrompts).toHaveLength(1)
    expect(h.workerPrompts[0]).toContain('写出初稿')
    expect(h.workerPrompts[0]).toContain(INTERJECTION)
    // 这一棒跑完后 planner 仅作为常规审计被调用一次（不参与发送 / 路由）
    expect(h.plannerPrompts).toHaveLength(1)
  })
})

describe('ORC-STEER-06 router 分配到已有任务：与话题内消息走同一插话逻辑', () => {
  it('工人轮仍在思考时先 stop 再发送（不排队等这一轮跑完），并原样并入目标任务', async () => {
    const h = harness({
      routerDecision: { decision: 'attach', task_id: TASK },
      charter: { current_agent: 'worker' },
    })

    const outcome = await handleInbound(
      h.deps,
      msg(INTERJECTION, { taskId: undefined, topicId: undefined }),
    )

    expect(outcome).toEqual({ kind: 'attached', taskId: TASK })
    expect(h.deps.runtime.abort).toHaveBeenCalledWith(`worker:${PROJECT}/${TASK}`)
    expect(h.relayed).toContain(INTERJECTION)
    const userTurns = h.turns.filter((turn) => turn.speakerRole === 'user')
    expect(userTurns).toHaveLength(1)
    expect(userTurns[0]?.content).toBe(INTERJECTION)
    expect(h.workerPrompts[0]).toContain(INTERJECTION)
  })
})

describe('ORC-STEER-05 /stop 后重发的消息合并进同一条投递（raw_turns 仍各落一条）', () => {
  it('前一条被 stop 打断的用户轮 + 本轮新消息一起给 worker 与 planner，raw_turns 各记一条', async () => {
    const h = harness()
    // 第一条用户消息已落盘、但那一棒被 `/stop` 打断（无 worker 轮次）
    h.deps.transcript.appendTurn(PROJECT, TASK, {
      sessionId: 's-worker',
      speakerRole: 'user',
      content: '你好',
    })
    await handleInbound(h.deps, msg('/stop', { messageId: 'om_stop' }))

    // /stop 后用户再发一句：raw_turn 落新的一条，投递文本合并「你好\n\n我很好。」
    await handleInbound(h.deps, msg('我很好。', { messageId: 'om_2' }))

    // raw_turns：两条 user 轮次各自追加，不改写历史
    const userTurns = h.turns.filter((turn) => turn.speakerRole === 'user')
    expect(userTurns.map((turn) => turn.content)).toEqual(['你好', '我很好。'])
    // worker 与 planner 都看到完整的两句
    expect(h.workerPrompts[0]).toContain('你好')
    expect(h.workerPrompts[0]).toContain('我很好。')
    expect(h.plannerPrompts[0]).toContain('你好')
    expect(h.plannerPrompts[0]).toContain('我很好。')
  })

  it('/undo 之后重发：被撤回那条不并入下一次投递（分界靠 handoff_logs 的用户撤回）', async () => {
    const h = harness({
      lastWorkerTurn: { turnSeq: 3, createdAt: '2026-01-01T00:00:03.000Z' },
    })
    h.deps.transcript.appendTurn(PROJECT, TASK, {
      sessionId: 's-worker',
      speakerRole: 'user',
      content: '你好',
    })
    await handleInbound(h.deps, msg('/undo', { messageId: 'om_undo' }))
    h.workerPrompts.length = 0
    h.plannerPrompts.length = 0

    await handleInbound(h.deps, msg('我很好。', { messageId: 'om_2' }))

    // 被撤回的「你好」不并入本次投递
    expect(h.workerPrompts[0]).not.toContain('你好')
    expect(h.workerPrompts[0]).toContain('我很好。')
  })
})