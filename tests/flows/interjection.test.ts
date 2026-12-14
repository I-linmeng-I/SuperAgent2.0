/**
 * ORC-STEER-01..07：工人轮在跑时「插话」= 回退重发，不是排队。
 *
 * 真实 harness（Copilot / codex / zcode）里用户在一轮中途补话，得到的都是
 * 「撤回上一句 + 并成一句重新提交」。只有 copilot 有 `mode:'immediate'` 的 steering，
 * 三家体验必须统一，所以统一走 `/stop` 那套完整回退再自动重发。
 *
 * 边界（都是「照常排队」）：审计在跑、空闲、带附件、末尾不是用户轮次。
 */

import { describe, expect, it, vi } from 'vitest'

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

/** 工人轮在飞：`runtime.progress` 认 `worker:` 前缀，回退点里有一个在飞轮次 */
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

describe('ORC-STEER-01 工人轮在跑：先回执，再中止 + 回退 + 合并重发', () => {
  it('落盘的仍是同一条用户轮次，重发的 prompt 里两句都在', async () => {
    const h = harness()

    const outcome = await handleInbound(h.deps, msg(INTERJECTION))

    expect(outcome).toEqual({ kind: 'attached', taskId: TASK })
    // 回执在 abort 之前 —— 中止与回退要几秒，用户不该只看到自己的消息
    expect(sentIds(h)[0]).toBe('steer-ack:om_9')
    expect(sentIds(h)).toContain('steer:om_9')
    expect(h.deps.runtime.abort).toHaveBeenCalledWith(`worker:${PROJECT}/${TASK}`)
    expect(h.deps.runtime.rewind).toHaveBeenCalledWith(
      PROJECT,
      `worker:${PROJECT}/${TASK}`,
      'ev_in_flight',
      'conversation',
    )
    // 合成的这一句同时带着原话与插话
    expect(h.workerPrompts[0]).toContain('把 outbox 的重排做完')
    expect(h.workerPrompts[0]).toContain(INTERJECTION)
    // 合并进原话 = 不新增用户轮次（`raw_turns` 与真实流程对得上）
    expect(h.turns.filter((turn) => turn.speakerRole === 'user')).toEqual([])
    // 成功回执只发这一句：回退细节与任务目录提示都不发给用户
    const result = h.notify.sendText.mock.calls.find(
      (call) => (call[0] as { sourceId: string }).sourceId === 'steer:om_9',
    )
    expect(result?.[0]).toMatchObject({ text: '已把这句话并进原需求，重新发送。' })
  })

  it('插话不留痕为一轮新交接：只追加一行「插话回退重发」', async () => {
    const h = harness()
    const handoffs: Array<Record<string, unknown>> = []
    h.deps.transcript.appendHandoff = (_p, _t, entry) => {
      handoffs.push(entry as Record<string, unknown>)
      return { handoffSeq: handoffs.length, ...entry }
    }

    await handleInbound(h.deps, msg(INTERJECTION))

    expect(handoffs.some((entry) => entry['action'] === '插话回退重发')).toBe(true)
  })
})

describe('ORC-STEER-02 不按插话处理的情形一律照常排队', () => {
  it('审计在跑（工人已输出）→ 排队，不回退', async () => {
    const h = harness({
      runtimeProgress: (sessionKey) =>
        sessionKey.startsWith('review:') ? { elapsedMs: 500, toolCalls: 0 } : undefined,
    })

    await handleInbound(h.deps, msg(INTERJECTION))

    expect(h.deps.runtime.abort).not.toHaveBeenCalled()
    expect(h.deps.runtime.rewind).not.toHaveBeenCalled()
    expect(sentIds(h)).not.toContain('steer-ack:om_9')
    // 排队 = 新增一条用户轮次
    expect(h.turns.some((turn) => turn.speakerRole === 'user')).toBe(true)
  })

  it('空闲 → 排队（空闲就是等用户输入，属于普通交互）', async () => {
    const h = harness({ runtimeProgress: () => undefined })

    await handleInbound(h.deps, msg(INTERJECTION))

    expect(h.deps.runtime.abort).not.toHaveBeenCalled()
    expect(h.turns.some((turn) => turn.speakerRole === 'user')).toBe(true)
  })

  it('带附件 → 排队（附件已迁进任务目录，回退后路径可能失效）', async () => {
    const h = harness()

    await handleInbound(
      h.deps,
      msg(INTERJECTION, {
        attachments: [{ originalName: 'a.png' }] as unknown as InboundMessage['attachments'],
      }),
    )

    expect(h.deps.runtime.abort).not.toHaveBeenCalled()
    expect(h.deps.runtime.rewind).not.toHaveBeenCalled()
  })

  it('末尾不是用户轮次（已成链的第 k>1 棒）→ 排队', async () => {
    const h = harness({
      lastTurn: {
        turnSeq: 2,
        createdAt: '2026-01-01T00:00:02.000Z',
        content: '第 1 棒完成',
        speakerRole: 'worker',
      },
    })

    await handleInbound(h.deps, msg(INTERJECTION))

    expect(h.deps.runtime.abort).not.toHaveBeenCalled()
    expect(h.deps.runtime.rewind).not.toHaveBeenCalled()
  })
})

describe('ORC-STEER-03 回退没做成就不自动重发', () => {
  it('拿不到在飞轮次的起点 → 只中止，说明没重发，也不退上一棒', async () => {
    const h = harness({ rewindPoints: [] })

    await handleInbound(h.deps, msg(INTERJECTION))

    expect(h.deps.runtime.abort).toHaveBeenCalledWith(`worker:${PROJECT}/${TASK}`)
    expect(h.deps.runtime.rewind).not.toHaveBeenCalled()
    expect(sentTexts(h)).toContainEqual(expect.stringContaining('没能确认它的起点'))
    expect(h.workerPrompts).toEqual([])
  })

  it('会话回退失败 → 如实报原因，不重发', async () => {
    const h = harness()
    vi.mocked(h.deps.runtime.rewind).mockResolvedValue({
      outcome: 'unsupported',
      restoredFiles: [],
      skippedFiles: [],
    })

    await handleInbound(h.deps, msg(INTERJECTION))

    expect(sentTexts(h)).toContainEqual(expect.stringContaining('回退失败（unsupported）'))
    expect(sentTexts(h)).toContainEqual(expect.stringContaining('这句话没有自动重发'))
    expect(h.workerPrompts).toEqual([])
  })
})
