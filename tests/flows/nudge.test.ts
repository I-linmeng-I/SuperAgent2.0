/**
 * ORC-NUDGE-01..06：长轮次 / 疑似死循环 → 静默 nudge（docs/orchestration.md §9.2）。
 *
 * 覆盖三层：
 * - `agents/worker.ts`：一棒 = 若干轮的循环、续跑 prompt、上限与 stalled；
 * - 看门狗阈值是否真的传到了 runtime；
 * - `flows/worker-report.ts`：续跑必须落 `handoff_logs`（`action = '自动续跑'`）。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import {
  runWorker,
  WORKER_NUDGE_LIMIT,
  WORKER_WATCHDOG_MAX_ELAPSED_MS,
  WORKER_WATCHDOG_MAX_IDENTICAL_TOOL_CALLS,
  WORKER_WATCHDOG_MAX_TOOL_CALLS,
  type WorkerNudgeEvent,
} from '../../src/agents/worker.js'
import { HarnessError } from '../../src/domain/errors.js'
import { runWorkerRound } from '../../src/flows/worker-report.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'
import { makeFakeRuntime } from './fakes.js'

const tempRoots: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa2-nudge-'))
  tempRoots.push(dir)
  return dir
}

afterAll(() => {
  // Windows 上 SQLite 的 -wal/-shm 句柄可能还没释放，rm 会偶发 EPERM。
  // 清理失败不该把通过的用例判成失败 → 忽略（系统临时目录会自行回收）。
  for (const dir of tempRoots) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // 忽略：句柄释放由操作系统负责
    }
  }
})

const baseInput = {
  projectId: 'p1',
  taskId: 't-abc-def',
  prompt: '交接包全文',
}

describe('ORC-NUDGE-01 未被看门狗中止时只跑一轮', () => {
  it('不续跑、不 stalled、prompt 原样', async () => {
    const runtime = makeFakeRuntime([{ text: '我改好了 hello.txt' }])
    const nudges: WorkerNudgeEvent[] = []

    const result = await runWorker(runtime, { ...baseInput, onNudge: (e) => nudges.push(e) })

    expect(runtime.requests).toHaveLength(1)
    expect(runtime.requests[0]?.prompt).toBe('交接包全文')
    expect(nudges).toHaveLength(0)
    expect(result.nudgeCount).toBe(0)
    expect(result.stalled).toBe(false)
    expect(result.text).toBe('我改好了 hello.txt')
  })
})

describe('ORC-NUDGE-02 被中止 → 向同一会话发「继续」', () => {
  it('第二轮的 prompt 是「继续」，sessionKey 不变', async () => {
    const runtime = makeFakeRuntime([
      { text: '正在读文件…', nudged: true, elapsedMs: 600_000, toolCalls: 12 },
      { text: '改完了' },
    ])
    const nudges: WorkerNudgeEvent[] = []

    const result = await runWorker(runtime, { ...baseInput, onNudge: (e) => nudges.push(e) })

    expect(runtime.requests).toHaveLength(2)
    expect(runtime.requests[0]?.prompt).toBe('交接包全文')
    expect(runtime.requests[1]?.prompt).toContain('继续')
    // 必须要求「先汇报」：否则被掐轮文本为空 → 只能判 stalled 把用户叫回来
    expect(runtime.requests[1]?.prompt).toContain('已经完成')
    expect(runtime.requests[1]?.sessionKey).toBe(runtime.requests[0]?.sessionKey)
    expect(runtime.requests[1]?.sessionKey).toBe('worker:p1/t-abc-def')

    expect(nudges).toHaveLength(1)
    expect(nudges[0]).toMatchObject({ attempt: 1, elapsedMs: 600_000, toolCalls: 12 })

    expect(result.nudgeCount).toBe(1)
    expect(result.stalled).toBe(false)
    // 两轮产出都保留，不丢第一轮已生成的部分
    expect(result.textSegments).toEqual(['正在读文件…', '改完了'])
    expect(result.text).toBe('正在读文件…\n\n改完了')
  })
})

describe('ORC-NUDGE-03 续跑到上限仍不收敛 → stalled', () => {
  it(`最多跑 1 + ${WORKER_NUDGE_LIMIT} 轮，且 stalled = true`, async () => {
    const runtime = makeFakeRuntime([{ text: '', nudged: true, elapsedMs: 900_000 }])
    const nudges: WorkerNudgeEvent[] = []

    const result = await runWorker(runtime, { ...baseInput, onNudge: (e) => nudges.push(e) })

    expect(runtime.requests).toHaveLength(1 + WORKER_NUDGE_LIMIT)
    expect(nudges.map((n) => n.attempt)).toEqual(
      Array.from({ length: WORKER_NUDGE_LIMIT }, (_, i) => i + 1),
    )
    expect(result.nudgeCount).toBe(WORKER_NUDGE_LIMIT)
    expect(result.stalled).toBe(true)
  })
})

describe('ORC-NUDGE-07 续跑用尽但有文本 → 不算停滞（交给审计）', () => {
  it('每轮都被掐但都产出了汇报 → stalled = false', async () => {
    const runtime = makeFakeRuntime([
      { text: '已完成 A', nudged: true, elapsedMs: 900_000 },
      { text: '已完成 B', nudged: true, elapsedMs: 900_000 },
      { text: '已完成 C', nudged: true, elapsedMs: 900_000 },
      { text: '已完成 D', nudged: true, elapsedMs: 900_000 },
    ])

    const result = await runWorker(runtime, baseInput)

    expect(result.nudgeCount).toBe(WORKER_NUDGE_LIMIT)
    expect(result.stalled).toBe(false)
    expect(result.textSegments.length).toBe(1 + WORKER_NUDGE_LIMIT)
  })
})

describe('ORC-NUDGE-04 看门狗阈值确实传到 runtime', () => {
  it('每轮都带 §9.2 的三个阈值', async () => {
    const runtime = makeFakeRuntime([{ text: 'ok' }])
    await runWorker(runtime, baseInput)

    expect(runtime.requests[0]?.watchdog).toEqual({
      maxElapsedMs: WORKER_WATCHDOG_MAX_ELAPSED_MS,
      maxToolCalls: WORKER_WATCHDOG_MAX_TOOL_CALLS,
      maxIdenticalToolCalls: WORKER_WATCHDOG_MAX_IDENTICAL_TOOL_CALLS,
    })
  })

  it('同工具同参数阈值是 5（连读/连改不同文件不该被误判）', () => {
    expect(WORKER_WATCHDOG_MAX_IDENTICAL_TOOL_CALLS).toBe(5)
  })
})

describe('ORC-NUDGE-05 真超时且无产出仍抛 timeout', () => {
  it('timedOut + 空文本 → HarnessError(timeout)，不当成空交付', async () => {
    const runtime = makeFakeRuntime([{ text: '', timedOut: true }])

    await expect(runWorker(runtime, baseInput)).rejects.toBeInstanceOf(HarnessError)
    await expect(runWorker(runtime, baseInput)).rejects.toMatchObject({ code: 'timeout' })
  })
})

describe('ORC-NUDGE-08 零文本但工作区推进 → 不算停滞', () => {
  it('probeWorkspace 前后不同 → stalled=false、workspaceChanged=true', async () => {
    const runtime = makeFakeRuntime([{ text: '', nudged: true, elapsedMs: 900_000 }])
    let calls = 0
    const result = await runWorker(runtime, {
      ...baseInput,
      probeWorkspace: async () => (++calls === 1 ? '' : 'a.txt'),
    })

    expect(result.nudgeCount).toBe(WORKER_NUDGE_LIMIT)
    expect(result.stalled).toBe(false)
    expect(result.workspaceChanged).toBe(true)
  })

  it('前后相同 → 仍然 stalled', async () => {
    const runtime = makeFakeRuntime([{ text: '', nudged: true, elapsedMs: 900_000 }])
    const result = await runWorker(runtime, {
      ...baseInput,
      probeWorkspace: async () => '',
    })

    expect(result.stalled).toBe(true)
    expect(result.workspaceChanged).toBe(false)
  })

  it('probeWorkspace 抛错 → 不把本轮判失败，退回文本判据', async () => {
    const runtime = makeFakeRuntime([{ text: '', nudged: true, elapsedMs: 900_000 }])
    const result = await runWorker(runtime, {
      ...baseInput,
      probeWorkspace: async () => {
        throw new Error('git down')
      },
    })

    expect(result.stalled).toBe(true)
    expect(result.workspaceChanged).toBeUndefined()
  })
})

describe('ORC-NUDGE-09 runWorkerRound 接入工作区指纹', () => {
  it('零文本但 listChangedFiles 有变化 → stalled=false 且透传 workspaceChanged', async () => {
    const root = makeTempRoot()
    const transcript = new TaskTranscriptStore(root)
    const runtime = makeFakeRuntime([{ text: '', nudged: true, elapsedMs: 900_000 }])
    let call = 0

    const result = await runWorkerRound(
      {
        runtime,
        transcript,
        listChangedFiles: async () => {
          call += 1
          return call === 1 ? [] : ['a.txt']
        },
      },
      {
        ...baseInput,
        worktreePath: 'unused',
        toAgent: 'assistant',
        userMessage: 'new task',
        charterText: 'task',
        memoryText: '(none)',
        expectedOutput: 'summary',
      },
    )

    expect(result.stalled).toBe(false)
    expect(result.workspaceChanged).toBe(true)
  })
})

describe('ORC-NUDGE-06 续跑在流水里留痕', () => {
  it("handoff_logs 追加 action='自动续跑'，条数等于 nudgeCount", async () => {
    const root = makeTempRoot()
    const transcript = new TaskTranscriptStore(root)
    const runtime = makeFakeRuntime([
      { text: '', nudged: true, nudgeReason: 'elapsed', elapsedMs: 700_000 },
      { text: '补完了 hello.txt' },
    ])

    const result = await runWorkerRound(
      { runtime, transcript },
      {
        ...baseInput,
        worktreePath: 'unused',
        toAgent: 'assistant',
        userMessage: '新建 hello.txt',
        charterText: '任务：新建 hello.txt',
        memoryText: '(无)',
        expectedOutput: '说明改了哪些文件',
      },
    )

    expect(result.nudgeCount).toBe(1)
    expect(result.stalled).toBe(false)

    const logs = transcript.listHandoffLogs('p1', 't-abc-def')
    const nudgeLogs = logs.filter((log) => log.action === '自动续跑')
    expect(nudgeLogs).toHaveLength(1)
    expect(nudgeLogs[0]?.fromAgent).toBe('assistant')
    expect(nudgeLogs[0]?.reason).toContain('60 分钟')
  })
})
