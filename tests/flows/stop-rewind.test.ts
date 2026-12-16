/**
 * ORC-STOP-01..05：`/undo` 的会话回退（docs/orchestration.md §4.1 步骤 2）。
 *
 * 两条链：
 * - `runWorkerRound` 必须把本棒起点（`entryEventId`）按 `turn_seq` 落进 `flow_effects`；
 * - `rewindWorkerToTurnStart` 用同一个键取回事件 id 并只回退工人会话，失败如实提示。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it, vi } from 'vitest'

import { computeEffectKey } from '../../src/flows/effect-key.js'
import { handleInbound, interruptedWorkerRoundRewindPoint, rewindWorkerToTurnStart } from '../../src/flows/inbound.js'
import { runWorkerRound } from '../../src/flows/worker-report.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'
import type { InboundMessage } from '../../src/domain/message.js'
import {
  PROJECT,
  TASK,
  charterFixture,
  fakeSnapshot,
  makeInboundHarness,
  memEntry,
} from './inbound-harness.js'
import { makeFakeRuntime } from './fakes.js'

const tempRoots: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa2-stop-'))
  tempRoots.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempRoots) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // Windows 上 SQLite 句柄可能仍占用；清理失败不影响结论
    }
  }
})

const roundInput = {
  projectId: 'p1',
  taskId: 't-stop-001',
  worktreePath: 'unused',
  toAgent: 'assistant',
  userMessage: '新建 hello.txt',
  charterText: '任务：新建 hello.txt',
  memoryText: '(无)',
  expectedOutput: '说明改了哪些文件',
}

function keyFor(turnSeq: number): string {
  return computeEffectKey({
    projectId: 'p1',
    taskId: 't-stop-001',
    step: 'rewind-point',
    sourceId: String(turnSeq),
    ordinal: 0,
  })
}

describe('ORC-STOP-01 本棒起点落 flow_effects', () => {
  it('entryEventId 有值 → 可按 turn_seq 取回，且 kind = rewind-point', async () => {
    const transcript = new TaskTranscriptStore(makeTempRoot())
    const runtime = makeFakeRuntime([{ text: '改好了', entryEventId: 'evt-42' }])

    const run = await runWorkerRound({ runtime, transcript }, roundInput)

    const effect = transcript.getEffect('p1', 't-stop-001', keyFor(run.turnSeq))
    expect(effect?.kind).toBe('rewind-point')
    expect(effect?.payload['eventId']).toBe('evt-42')
    expect(effect?.payload['sessionKey']).toBe('worker:p1/t-stop-001')
  })

  it('拿不到 entryEventId 时不登记（不伪造 id）', async () => {
    const transcript = new TaskTranscriptStore(makeTempRoot())
    const runtime = makeFakeRuntime([{ text: '改好了' }])

    const run = await runWorkerRound({ runtime, transcript }, roundInput)

    expect(transcript.getEffect('p1', 't-stop-001', keyFor(run.turnSeq))).toBeUndefined()
  })
})

describe('ORC-STOP-02 回退成功', () => {
  it('会话用 conversation 回退、文件用 git 快照还原，提示「已回退」', async () => {
    const calls: Array<{ sessionKey: string; eventId: string; mode: string }> = []
    const runtime = makeFakeRuntime()
    const restored: string[] = []
    const deps = {
      runtime: {
        ...runtime,
        async rewind(
          _projectId: string,
          sessionKey: string,
          eventId: string,
          mode: string,
        ): Promise<{ outcome: 'success'; restoredFiles: string[]; skippedFiles: string[] }> {
          calls.push({ sessionKey, eventId, mode })
          return { outcome: 'success', restoredFiles: [], skippedFiles: [] }
        },
      },
      transcript: {
        getEffect: () => ({
          kind: 'rewind-point',
          payload: { eventId: 'evt-7' },
          createdAt: '2026-11-28T00:00:00.000Z',
        }),
      },
      git: {
        async restoreRoundSnapshot(projectId: string, taskId: string) {
          restored.push(`${projectId}/${taskId}`)
          return { status: 'restored' as const, snapshot: fakeSnapshot(), removedFiles: [] }
        },
      },
    }

    const result = await rewindWorkerToTurnStart(
      deps as unknown as Parameters<typeof rewindWorkerToTurnStart>[0],
      'p1',
      't-stop-001',
      3,
    )

    expect(result.rewound).toBe(true)
    expect(result.note).toContain('文件已还原到这一轮开始前')
    expect(restored).toEqual(['p1/t-stop-001'])
    // 文件还原交给 git 快照：会话回退必须是 conversation，不能再次触发 harness 的文件还原
    expect(calls).toEqual([
      { sessionKey: 'worker:p1/t-stop-001', eventId: 'evt-7', mode: 'conversation' },
    ])
  })

  it('会话回退点缺失但快照在 → 仍还原文件并算回退成功', async () => {
    const deps = {
      runtime: makeFakeRuntime(),
      transcript: { getEffect: () => undefined },
      git: {
        async restoreRoundSnapshot() {
          return { status: 'restored' as const, snapshot: fakeSnapshot(), removedFiles: [] }
        },
      },
    }

    const result = await rewindWorkerToTurnStart(
      deps as unknown as Parameters<typeof rewindWorkerToTurnStart>[0],
      'p1',
      't-stop-001',
      3,
    )

    expect(result.rewound).toBe(true)
    expect(result.note).toContain('文件已还原到这一轮开始前')
  })
})

describe('ORC-STOP-06 回退目标只认「在飞的那一轮」', () => {
  type ResolverDeps = Parameters<typeof interruptedWorkerRoundRewindPoint>[0]

  function resolverDeps(input: {
    recorded?: string
    latest?: string
    hasWorkerTurn?: boolean
    throws?: boolean
  }): ResolverDeps {
    return {
      runtime: {
        listRewindPoints: async () => {
          if (input.throws) throw new Error('no session slot')
          return {
            fileChangeTrackingEnabled: true,
            points:
              input.latest === undefined
                ? []
                : [
                    {
                      eventId: input.latest,
                      userMessage: '',
                      timestamp: '2026-12-02T00:00:00.000Z',
                      canRestoreFiles: true,
                      fileCount: 0,
                      turnChangedFiles: false,
                      linesAdded: 0,
                      linesRemoved: 0,
                      isAutopilotContinuation: false,
                    },
                  ],
          }
        },
      },
      transcript: {
        lastWorkerTurn:
          input.hasWorkerTurn === false
            ? () => undefined
            : () => ({ turnSeq: 6, createdAt: '2026-12-02T00:00:00.000Z' }),
        getEffect: () =>
          input.recorded === undefined
            ? undefined
            : {
                kind: 'rewind-point',
                payload: { eventId: input.recorded },
                createdAt: '2026-12-02T00:00:00.000Z',
              },
      },
    } as unknown as ResolverDeps
  }

  it('会话里最新的点比上一棒记录的点新 → 退在飞的那一轮（不是上一棒）', async () => {
    const target = await interruptedWorkerRoundRewindPoint(
      resolverDeps({ recorded: 'evt_turn6', latest: 'evt_in_flight' }),
      'p1',
      't-stop-001',
    )
    expect(target).toBe('evt_in_flight')
  })

  it('最新点就是上一棒记录的点（空闲）→ 不退，保住已完成轮的产出', async () => {
    const target = await interruptedWorkerRoundRewindPoint(
      resolverDeps({ recorded: 'evt_turn6', latest: 'evt_turn6' }),
      'p1',
      't-stop-001',
    )
    expect(target).toBeUndefined()
  })

  it('已完成轮没有回退点记录 → 无法确认新旧，不退', async () => {
    const target = await interruptedWorkerRoundRewindPoint(
      resolverDeps({ latest: 'evt_somewhere' }),
      'p1',
      't-stop-001',
    )
    expect(target).toBeUndefined()
  })

  it('还没有任何工人轮次 → 最新的点就是在飞那一轮', async () => {
    const target = await interruptedWorkerRoundRewindPoint(
      resolverDeps({ hasWorkerTurn: false, latest: 'evt_first' }),
      'p1',
      't-stop-001',
    )
    expect(target).toBe('evt_first')
  })

  it('会话拿不到（进程重启 / 无 slot）→ 不退，不抛错', async () => {
    const target = await interruptedWorkerRoundRewindPoint(
      resolverDeps({ recorded: 'evt_turn6', latest: 'evt_in_flight', throws: true }),
      'p1',
      't-stop-001',
    )
    expect(target).toBeUndefined()
  })
})

describe('ORC-STOP-03 回退失败不静默', () => {
  it('outcome 非 success → 提示失败原因并建议 /reset', async () => {
    const runtime = makeFakeRuntime()
    const deps = {
      runtime: {
        ...runtime,
        async rewind(): Promise<{ outcome: 'unsupported'; restoredFiles: string[]; skippedFiles: string[] }> {
          return { outcome: 'unsupported', restoredFiles: [], skippedFiles: [] }
        },
      },
      transcript: {
        getEffect: () => ({
          kind: 'rewind-point',
          payload: { eventId: 'evt-7' },
          createdAt: '2026-11-28T00:00:00.000Z',
        }),
      },
    }

    const result = await rewindWorkerToTurnStart(
      deps as unknown as Parameters<typeof rewindWorkerToTurnStart>[0],
      'p1',
      't-stop-001',
      3,
    )

    expect(result.rewound).toBe(false)
    expect(result.note).toContain('回退失败（unsupported）')
    expect(result.note).toContain('/reset')
  })

  it('起点不可用 → 明确说「未回退文件」', async () => {
    const runtime = makeFakeRuntime()
    const deps = {
      runtime,
      transcript: { getEffect: () => undefined },
    }

    const result = await rewindWorkerToTurnStart(
      deps as unknown as Parameters<typeof rewindWorkerToTurnStart>[0],
      'p1',
      't-stop-001',
      3,
    )

    expect(result.rewound).toBe(false)
    expect(result.note).toContain('未回退文件')
  })

  it('没有轮次 → 只中止', async () => {
    const runtime = makeFakeRuntime()
    const deps = { runtime, transcript: { getEffect: () => undefined } }

    const result = await rewindWorkerToTurnStart(
      deps as unknown as Parameters<typeof rewindWorkerToTurnStart>[0],
      'p1',
      't-stop-001',
      undefined,
    )

    expect(result.rewound).toBe(false)
    expect(result.note).toContain('还没有可回退的轮次')
  })
})

describe('ORC-STOP-07 `/undo` 先回执再干活', () => {
  function msg(text: string): InboundMessage {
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
    }
  }

  function harness() {
    return makeInboundHarness({
      entries: {
        'active-tasks': [
          { ...memEntry('active-tasks', TASK, charterFixture()), body: '把 outbox 的重排做完' },
        ],
      },
      lastWorkerTurn: { turnSeq: 3, createdAt: '2026-01-01T00:00:03.000Z' },
    })
  }

  function sentIds(h: ReturnType<typeof harness>): string[] {
    return h.notify.sendText.mock.calls.map(
      (call) => (call[0] as { sourceId: string }).sourceId,
    )
  }

  it('回执排在最前：abort / 排队 / 回退再慢，用户也不会看不到反应', async () => {
    const h = harness()

    await handleInbound(h.deps, msg('/undo'))

    const ids = sentIds(h)
    expect(ids[0]).toBe('undo-ack:om_9')
    expect(ids).toContain('undo:om_9')
  })

  it('回执本身发不出去（话题绑定已摘）也不吞掉这次 /undo：回退结果照发', async () => {
    const h = harness()
    h.notify.sendText.mockRejectedValueOnce(new Error('topic binding with chatId not found'))

    await handleInbound(h.deps, msg('/undo'))

    expect(h.notify.sendFailure).toHaveBeenCalled()
    expect(sentIds(h)).toContain('undo:om_9')
  })
})

/**
 * 指令结果与失败都是「要人看一眼」的播报：发指令的那个人必须被叫到，
 * 否则 /undo 回退完、/status 出结果，用户只会在群里翻半天。
 */
describe('ORC-STOP-08 指令回执 @ 发指令的人', () => {
  function msg(text: string): InboundMessage {
    return {
      kind: 'message',
      projectId: PROJECT,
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
      taskId: TASK,
    }
  }

  function harness() {
    return makeInboundHarness({
      entries: {
        'active-tasks': [
          { ...memEntry('active-tasks', TASK, charterFixture()), body: '把 outbox 的重排做完' },
        ],
      },
      lastWorkerTurn: { turnSeq: 3, createdAt: '2026-01-01T00:00:03.000Z' },
    })
  }

  it('/undo 的回执与回退结果都 @ 发送者', async () => {
    const h = harness()

    await handleInbound(h.deps, msg('/undo'))

    for (const call of h.notify.sendText.mock.calls) {
      expect(call[0]).toMatchObject({
        mention: { userId: 'u1', userName: '张三' },
      })
    }
  })

  it('/status 状态卡 @ 发送者', async () => {
    const h = harness()

    await handleInbound(h.deps, msg('/status'))

    expect(h.notify.sendStatusCard.mock.calls[0]?.[0]).toMatchObject({
      sourceId: 'status:om_9',
      mention: { userId: 'u1' },
    })
  })

  it('/help 也 @ 发送者', async () => {
    const h = harness()

    await handleInbound(h.deps, msg('/help'))

    expect(h.notify.askUser.mock.calls[0]?.[0]).toMatchObject({ userId: 'u1' })
  })

  it('失败播报同样 @ 发送者', async () => {
    const h = harness()
    h.notify.sendText.mockRejectedValueOnce(new Error('topic binding not found'))

    await handleInbound(h.deps, msg('/undo'))

    expect(h.notify.sendFailure.mock.calls[0]?.[0]).toMatchObject({
      mention: { userId: 'u1' },
    })
  })
})

describe('ORC-STOP-09 `/undo` 顺带回退审计会话', () => {
  function msg(text: string): InboundMessage {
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
    }
  }

  function stopHarness(reviewBusy: boolean) {
    return makeInboundHarness({
      decisions: [],
      entries: {
        'active-tasks': [{ ...memEntry('active-tasks', TASK, charterFixture()), body: '把 outbox 的重排做完' }],
      },
      lastWorkerTurn: { turnSeq: 3, createdAt: '2026-01-01T00:00:03.000Z' },
      runtimeProgress: (sessionKey) =>
        reviewBusy && sessionKey.startsWith('review:')
          ? { elapsedMs: 1_000, toolCalls: 0 }
          : undefined,
      rewindPoints: ['ev_turn3'],
    })
  }

  // 工人本棒起点已在 `flow_effects` 里，回退点才唯一确定（否则宁可不退）
  function seedTurn3RewindPoint(h: ReturnType<typeof stopHarness>): void {
    h.deps.transcript.recordEffect(PROJECT, TASK, {
      effectKey: computeEffectKey({
        projectId: PROJECT,
        taskId: TASK,
        step: 'rewind-point',
        sourceId: '3',
        ordinal: 0,
      }),
      kind: 'rewind-point',
      payload: { eventId: 'ev_turn3' },
    })
  }

  it('审计在飞时连 review 会话一起中止并回退', async () => {
    const h = stopHarness(true)
    seedTurn3RewindPoint(h)

    await handleInbound(h.deps, msg('/undo'))

    const aborted = vi.mocked(h.deps.runtime.abort).mock.calls.map((c) => c[0])
    expect(aborted).toContain('worker:p1/t1')
    expect(aborted).toContain('review:p1/t1')
    expect(h.deps.runtime.rewind).toHaveBeenCalledWith('p1', 'review:p1/t1', 'ev_turn3', 'conversation')

    const text = h.notify.sendText.mock.calls.at(-1)?.[0]?.text ?? ''
    expect(text).toBe('已撤回本轮输出，文件已还原到这一轮开始前。\n👉 请把要重做的需求重新发送一遍。')
  })

  it('审计空闲时不动 review 会话', async () => {
    const h = stopHarness(false)
    seedTurn3RewindPoint(h)

    await handleInbound(h.deps, msg('/undo'))

    const aborted = vi.mocked(h.deps.runtime.abort).mock.calls.map((c) => c[0])
    expect(aborted).not.toContain('review:p1/t1')
    const rewound = vi.mocked(h.deps.runtime.rewind).mock.calls.map((c) => c[1])
    expect(rewound).not.toContain('review:p1/t1')

    const text = h.notify.sendText.mock.calls.at(-1)?.[0]?.text ?? ''
    expect(text).not.toContain('审计会话')
  })

  it('审计会话回退失败只在播报里说明，不改结论', async () => {
    const h = stopHarness(true)
    seedTurn3RewindPoint(h)
    vi.mocked(h.deps.runtime.listRewindPoints).mockImplementation(async (_p, sessionKey) => {
      if (sessionKey.startsWith('review:')) throw new Error('no slot for review')
      return { fileChangeTrackingEnabled: true, points: [] }
    })

    await handleInbound(h.deps, msg('/undo'))

    const text = h.notify.sendText.mock.calls.at(-1)?.[0]?.text ?? ''
    expect(text).toContain('判定会话没能回退')
    expect(h.notify.sendFailure).not.toHaveBeenCalled()
  })
})
