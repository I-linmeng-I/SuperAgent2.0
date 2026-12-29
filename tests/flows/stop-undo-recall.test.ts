/**
 * ORC-UNDO-* / ORC-STOP-SEP-*：`/undo` 的撤回半场与 `/stop` 的停止本轮输出语义
 * （docs/orchestration.md §4.1）。
 *
 * 覆盖：
 * - `/回退`、`/撤回` 归一为 `/undo`（同一 Handler，回执里保留用户实际输入）；
 * - 回退后按「这一轮快照时间 → 当前」撤回本轮消息，并排除自己的回执；
 * - 撤回失败 / 未接入 / 拿不到本轮起点都如实播报，不推翻回退结论；
 * - `/stop` 只停止本轮输出：不撤回消息、不回退文件与会话。
 */

import { describe, expect, it, vi } from 'vitest'

import { helpText, resolveCommand } from '../../src/flows/commands.js'
import { computeEffectKey } from '../../src/flows/effect-key.js'
import { handleInbound, type InboundDeps } from '../../src/flows/inbound.js'
import type { InboundMessage } from '../../src/domain/message.js'
import type {
  RecallTaskMessagesInput,
  RecallTaskMessagesResult,
} from '../../src/domain/ports.js'
import {
  PROJECT,
  TASK,
  charterFixture,
  makeInboundHarness,
  memEntry,
} from './inbound-harness.js'

const ROUND_START = '2026-01-01T00:00:00.000Z'
const REWOUND = '已撤回本轮输出，文件已还原到这一轮开始前。\n👉 请把要重做的需求重新发送一遍。'

function msg(text: string): InboundMessage {
  return {
    kind: 'message',
    projectId: PROJECT,
    taskId: TASK,
    isDefaultRoute: false,
    text,
    attachments: [],
    userId: 'u1',
    senderName: '张三',
    at: 0,
    chatId: 'oc_1',
    messageId: 'om_9',
    chatMode: 'group',
    mentionedBot: true,
    deliveryMode: 'normal',
  }
}

function channelWith(
  recall?: (input: RecallTaskMessagesInput) => Promise<RecallTaskMessagesResult>,
): InboundDeps['channel'] {
  return {
    permissions: async (projectId: string) => ({
      projectId,
      appId: 'app',
      ok: true,
      checkedAt: 0,
      grantedScopes: [],
      missingRequired: [],
      missingOptional: [],
      scopes: [],
    }),
    status: () => undefined,
    ...(recall ? { recallTaskMessages: recall } : {}),
  } as unknown as InboundDeps['channel']
}

function recallResult(
  over: Partial<RecallTaskMessagesResult> = {},
): RecallTaskMessagesResult {
  return { recalled: 0, failed: 0, failures: [], serviceCards: 0, ...over }
}

function harness(
  recall?: (input: RecallTaskMessagesInput) => Promise<RecallTaskMessagesResult>,
  extra: {
    webPort?: number
    killServicePort?: InboundDeps['killServicePort']
    runtimeProgress?: (sessionKey: string) => { elapsedMs: number; toolCalls: number } | undefined
  } = {},
) {
  return makeInboundHarness({
    entries: {
      'active-tasks': [
        { ...memEntry('active-tasks', TASK, charterFixture()), body: '把出站撤回做完' },
      ],
    },
    lastWorkerTurn: { turnSeq: 3, createdAt: '2026-01-01T00:00:03.000Z' },
    ...(extra.webPort === undefined ? {} : { charter: { web_port: extra.webPort } }),
    ...(extra.killServicePort ? { killServicePort: extra.killServicePort } : {}),
    ...(extra.runtimeProgress ? { runtimeProgress: extra.runtimeProgress } : {}),
    ...(recall ? { channel: channelWith(recall) } : {}),
  })
}

/** 已完成的轮次：`runWorkerRound` 会把这棒的起点事件 id 落进 `flow_effects`。 */
function seedCompletedRound(
  h: ReturnType<typeof harness>,
  eventId = 'evt-turn-3',
  turnSeq = 3,
): void {
  h.deps.transcript.recordEffect(PROJECT, TASK, {
    effectKey: computeEffectKey({
      projectId: PROJECT,
      taskId: TASK,
      step: 'rewind-point',
      sourceId: String(turnSeq),
      ordinal: 0,
    }),
    kind: 'rewind-point',
    payload: { eventId, sessionKey: `worker:${PROJECT}/${TASK}` },
  })
}

function resultText(h: ReturnType<typeof harness>): string {
  const call = h.notify.sendText.mock.calls.find(
    (item) => (item[0] as { sourceId?: string }).sourceId === 'undo:om_9',
  )
  return (call?.[0] as { text?: string } | undefined)?.text ?? ''
}

describe('ORC-CMD-10 撤回指令别名', () => {
  it('/undo、/回退、/撤回 归一为 /undo', () => {
    for (const text of ['/undo', '/回退', '/撤回']) {
      const resolved = resolveCommand(text, { hasTask: true })
      expect(resolved?.kind).toBe('ok')
      if (resolved?.kind === 'ok') {
        expect(resolved.spec.name).toBe('undo')
        expect(resolved.cmd.name).toBe('undo')
      }
    }
  })

  it('/stop 与 /undo 是两条独立指令', () => {
    const stop = resolveCommand('/stop', { hasTask: true })
    const undo = resolveCommand('/undo', { hasTask: true })
    expect(stop?.kind === 'ok' ? stop.spec.name : '').toBe('stop')
    expect(undo?.kind === 'ok' ? undo.spec.name : '').toBe('undo')
  })

  it('别名在话题外仍报作用域违规', () => {
    expect(resolveCommand('/undo', { hasTask: false })?.kind).toBe('scope-violation')
    expect(resolveCommand('/回退', { hasTask: false })?.kind).toBe('scope-violation')
    expect(resolveCommand('/撤回', { hasTask: false })?.kind).toBe('scope-violation')
  })

  it('/help 带出别名（飞书与面板共用同一注册表）', () => {
    const text = helpText()
    expect(text).toContain('/undo')
    expect(text).toContain('/回退')
    expect(text).toContain('/撤回')
  })
})

describe('ORC-STOP-SEP /stop 只停止本轮输出，不撤回输出', () => {
  it('工人轮在飞：中止生成，但不回退文件/会话、不撤回消息、不停服务', async () => {
    const recall = vi.fn(async () => recallResult({ recalled: 2, serviceCards: 1 }))
    const killServicePort = vi.fn(async () => [1234])
    const h = harness(recall, {
      webPort: 4400,
      killServicePort,
      runtimeProgress: (key) =>
        key.startsWith('worker:') ? { elapsedMs: 1_000, toolCalls: 3 } : undefined,
    })

    await handleInbound(h.deps, msg('/stop'))

    expect(h.deps.runtime.abort).toHaveBeenCalledWith(`worker:${PROJECT}/${TASK}`)
    expect(h.deps.runtime.rewind).not.toHaveBeenCalled()
    expect(h.git.restoreRoundSnapshot).not.toHaveBeenCalled()
    expect(recall).not.toHaveBeenCalled()
    expect(killServicePort).not.toHaveBeenCalled()

    const ack = h.notify.sendText.mock.calls.find(
      (call) => (call[0] as { sourceId?: string }).sourceId === 'stop-ack:om_9',
    )?.[0] as { text?: string }
    expect(ack?.text).toContain('正在停止本轮输出')
    const result = h.notify.sendText.mock.calls.find(
      (call) => (call[0] as { sourceId?: string }).sourceId === 'stop:om_9',
    )?.[0] as { text?: string }
    expect(result?.text).toContain('已停止本轮输出')
    expect(result?.text).toContain('/undo')
  })

  it('审计轮在飞：连审计会话一起中止，仍不撤回', async () => {
    const recall = vi.fn(async () => recallResult({ recalled: 1 }))
    const h = harness(recall, {
      runtimeProgress: (key) =>
        key.startsWith('review:') ? { elapsedMs: 500, toolCalls: 0 } : undefined,
    })

    await handleInbound(h.deps, msg('/stop'))

    const aborted = vi.mocked(h.deps.runtime.abort).mock.calls.map((c) => c[0])
    expect(aborted).toContain(`worker:${PROJECT}/${TASK}`)
    expect(aborted).toContain(`review:${PROJECT}/${TASK}`)
    expect(h.deps.runtime.rewind).not.toHaveBeenCalled()
    expect(recall).not.toHaveBeenCalled()
  })

  it('空闲时发 /stop：如实说没有在输出的轮次，也不撤回', async () => {
    const recall = vi.fn(async () => recallResult({ recalled: 1 }))
    const h = harness(recall)

    await handleInbound(h.deps, msg('/stop'))

    expect(recall).not.toHaveBeenCalled()
    expect(h.deps.runtime.rewind).not.toHaveBeenCalled()
    const result = h.notify.sendText.mock.calls.find(
      (call) => (call[0] as { sourceId?: string }).sourceId === 'stop:om_9',
    )?.[0] as { text?: string }
    expect(result?.text).toContain('当前没有正在输出的轮次')
    expect(result?.text).toContain('/undo')
  })
})

describe('ORC-UNDO-01 回退后撤回本轮消息', () => {
  it('按这一轮快照时间撤回，并排除自己的回执', async () => {
    const recall = vi.fn(async () => recallResult({ recalled: 2 }))
    const h = harness(recall)

    await handleInbound(h.deps, msg('/undo'))

    expect(recall).toHaveBeenCalledTimes(1)
    expect(recall.mock.calls[0]?.[0]).toEqual({
      projectId: PROJECT,
      taskId: TASK,
      since: ROUND_START,
      excludeSourceIds: ['undo-ack:om_9', 'undo:om_9'],
    })
    // 撤回结果不播报（飞书自己会提示撤回了消息），只留结论与重发
    const text = resultText(h)
    expect(text).toBe(
      '已撤回本轮输出，文件已还原到这一轮开始前。\n👉 请把要重做的需求重新发送一遍。',
    )
    expect(text).not.toContain('条本轮消息')
  })

  it('/回退 走同一条 Handler，回执保留用户实际输入', async () => {
    const recall = vi.fn(async () => recallResult({ recalled: 1 }))
    const h = harness(recall)

    await handleInbound(h.deps, msg('/回退'))

    expect(recall).toHaveBeenCalledTimes(1)
    const ack = h.notify.sendText.mock.calls.find(
      (item) => (item[0] as { sourceId?: string }).sourceId === 'undo-ack:om_9',
    )
    expect((ack?.[0] as { text?: string } | undefined)?.text).toContain('/回退')
  })

  it('本轮没有消息可撤时也不播报撤回结果，只给结论', async () => {
    const recall = vi.fn(async () => recallResult())
    const h = harness(recall)

    await handleInbound(h.deps, msg('/undo'))

    expect(resultText(h)).toBe(
      '已撤回本轮输出，文件已还原到这一轮开始前。\n👉 请把要重做的需求重新发送一遍。',
    )
  })
})

describe('ORC-UNDO-02 撤回失败不推翻回退结论', () => {
  it('部分失败：报出撤回条数，不写成「已全部撤回」', async () => {
    const recall = vi.fn(async () =>
      recallResult({
        recalled: 1,
        failed: 2,
        failures: [
          { messageId: 'om_a', reason: 'Message has expired when recall message.' },
          { messageId: 'om_b', reason: 'Message has expired when recall message.' },
        ],
      }),
    )
    const h = harness(recall)

    await handleInbound(h.deps, msg('/undo'))

    expect(resultText(h)).toBe(REWOUND)
  })

  it('撤回抛错：回退结论照常播报，撤回失败单独说', async () => {
    const recall = vi.fn(async () => {
      throw new Error('feishu down')
    })
    const h = harness(recall)

    await handleInbound(h.deps, msg('/undo'))

    expect(resultText(h)).toBe(REWOUND)
  })

  it('撤回未接入：如实说未接入，仍提示重发', async () => {
    const h = makeInboundHarness({
      entries: {
        'active-tasks': [
          { ...memEntry('active-tasks', TASK, charterFixture()), body: '把出站撤回做完' },
        ],
      },
      lastWorkerTurn: { turnSeq: 3, createdAt: '2026-01-01T00:00:03.000Z' },
      channel: channelWith(),
    })

    await handleInbound(h.deps, msg('/undo'))

    expect(resultText(h)).toBe(REWOUND)
  })

  it('拿不到本轮起点：不猜时间窗口，撤回零条并如实说', async () => {
    const recall = vi.fn(async () => recallResult())
    const h = harness(recall)
    h.git.restoreRoundSnapshot.mockResolvedValueOnce({
      status: 'no-snapshot' as const,
    })

    await handleInbound(h.deps, msg('/undo'))

    expect(recall).not.toHaveBeenCalled()
    const text = resultText(h)
    expect(text).toContain('已中止，但本轮起点与工作区快照都不可用，未回退文件。')
    expect(text).toContain('👉 处理完上面的问题后，请把要重做的需求重新发送一遍。')
  })
})

describe('ORC-UNDO-03 已完成的轮次也能回退', () => {
  it('空闲时发 /undo：按已落库的起点回退会话与文件，并撤回本轮消息', async () => {
    const recall = vi.fn(async () => recallResult({ recalled: 1 }))
    const h = harness(recall)
    // 模拟 runWorkerRound 在轮次完成后落下的起点事件 id
    seedCompletedRound(h, 'evt-completed-3', 3)

    await handleInbound(h.deps, msg('/undo'))

    const rewind = (h.deps.runtime as unknown as { rewind: ReturnType<typeof vi.fn> }).rewind
    expect(rewind).toHaveBeenCalledWith(
      PROJECT,
      `worker:${PROJECT}/${TASK}`,
      'evt-completed-3',
      'conversation',
    )
    expect(h.git.restoreRoundSnapshot).toHaveBeenCalledTimes(1)
    expect(recall).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: PROJECT, taskId: TASK, since: ROUND_START }),
    )
    expect(resultText(h)).toBe(REWOUND)
  })
})

describe('ORC-UNDO-04 撤回服务启动卡时停掉已启动的进程', () => {
  it('本轮发过服务卡 → 按章程端口停进程并播报 PID', async () => {
    const recall = vi.fn(async () => recallResult({ recalled: 2, serviceCards: 1 }))
    const killServicePort = vi.fn(async () => [1234])
    const h = harness(recall, { webPort: 4400, killServicePort })

    await handleInbound(h.deps, msg('/undo'))

    expect(killServicePort).toHaveBeenCalledWith(4400, h.worktree)
    const text = resultText(h)
    expect(text).toContain('已停掉本轮启动的服务')
    expect(text).toContain('4400')
    expect(text).toContain('1234')
  })

  it('端口上没有进程 → 如实说本来就没有，不报成失败', async () => {
    const recall = vi.fn(async () => recallResult({ serviceCards: 1 }))
    const killServicePort = vi.fn(async () => [] as number[])
    const h = harness(recall, { webPort: 4400, killServicePort })

    await handleInbound(h.deps, msg('/undo'))

    expect(killServicePort).toHaveBeenCalledWith(4400, h.worktree)
    expect(resultText(h)).toContain('本来就没有正在运行的进程')
  })

  it('本轮没发服务卡 → 不动任务端口（不误杀上一轮的服务）', async () => {
    const recall = vi.fn(async () => recallResult({ recalled: 1, serviceCards: 0 }))
    const killServicePort = vi.fn(async () => [1234])
    const h = harness(recall, { webPort: 4400, killServicePort })

    await handleInbound(h.deps, msg('/undo'))

    expect(killServicePort).not.toHaveBeenCalled()
  })

  it('停服务抛错 → 回退与撤回结论照常，单独报停服务失败', async () => {
    const recall = vi.fn(async () => recallResult({ recalled: 1, serviceCards: 1 }))
    const killServicePort = vi.fn(async () => {
      throw new Error('taskkill failed')
    })
    const h = harness(recall, { webPort: 4400, killServicePort })

    await handleInbound(h.deps, msg('/undo'))

    const text = resultText(h)
    expect(text).toContain('文件已还原到这一轮开始前')
    expect(text).toContain('停止服务失败')
    expect(text).toContain('taskkill failed')
  })

  it('章程里没有端口记录 → 不猜端口，如实提示进程可能仍在运行', async () => {
    const recall = vi.fn(async () => recallResult({ serviceCards: 1 }))
    const killServicePort = vi.fn(async () => [1234])
    const h = harness(recall, { killServicePort })

    await handleInbound(h.deps, msg('/undo'))

    expect(killServicePort).not.toHaveBeenCalled()
    expect(resultText(h)).toContain('没有端口记录')
  })
})
