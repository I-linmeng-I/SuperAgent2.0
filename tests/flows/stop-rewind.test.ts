/**
 * ORC-STOP-01..05：`/stop` 的会话回退（docs/orchestration.md §4.1 步骤 2）。
 *
 * 两条链：
 * - `runWorkerRound` 必须把本棒起点（`entryEventId`）按 `turn_seq` 落进 `flow_effects`；
 * - `rewindWorkerToTurnStart` 用同一个键取回事件 id 并只回退工人会话，失败如实提示。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { computeEffectKey } from '../../src/flows/effect-key.js'
import { rewindWorkerToTurnStart } from '../../src/flows/inbound.js'
import { runWorkerRound } from '../../src/flows/worker-report.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'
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
  it('用 conversation-and-files 回退工人会话，提示「已回退」', async () => {
    const calls: Array<{ sessionKey: string; eventId: string; mode: string }> = []
    const runtime = makeFakeRuntime()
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
    }

    const result = await rewindWorkerToTurnStart(
      deps as unknown as Parameters<typeof rewindWorkerToTurnStart>[0],
      'p1',
      't-stop-001',
      3,
    )

    expect(result.rewound).toBe(true)
    expect(result.note).toContain('已中止并回退到本轮开始前')
    expect(calls).toEqual([
      { sessionKey: 'worker:p1/t-stop-001', eventId: 'evt-7', mode: 'conversation-and-files' },
    ])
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
