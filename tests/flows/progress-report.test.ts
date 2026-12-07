/**
 * PROGRESS-01..03：长轮进度播报的接线（docs/orchestration.md §9.2）。
 *
 * 覆盖三件事：按间隔发、本棒结束后不再发、播报失败不影响本轮结论。
 * 用 fake timers 推进「工人跑了 12 分钟」这件事，不真等。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

import type { AgentRuntimePort } from '../../src/agents/runtime.js'
import type { Notifier } from '../../src/flows/notify.js'
import { runWorkerRound, progressReportFromLimits } from '../../src/flows/worker-report.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'
import { makeFakeRuntime } from './fakes.js'

const tempRoots: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa2-progress-'))
  tempRoots.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempRoots) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // 忽略：Windows 上 SQLite 句柄释放由操作系统负责
    }
  }
})

afterEach(() => {
  vi.useRealTimers()
})

const input = {
  projectId: 'p1',
  taskId: 't-progress',
  worktreePath: 'unused',
  toAgent: 'assistant',
  userMessage: '改一下入口',
  charterText: '任务：改一下入口',
  memoryText: '(无)',
  expectedOutput: '说明改了哪些文件',
}

const WATCHDOG_MS = 12 * 60 * 1000

function makeSlowRuntime(): AgentRuntimePort {
  const base = makeFakeRuntime()
  return {
    ...base,
    async run() {
      await new Promise((resolve) => setTimeout(resolve, WATCHDOG_MS))
      return {
        text: '改好了',
        sessionId: 's-1',
        toolCalls: 5,
        elapsedMs: WATCHDOG_MS,
        timedOut: false,
      }
    },
    progress: () => ({
      elapsedMs: 60_000,
      toolCalls: 5,
      lastTool: 'edit src/index.ts',
      reasoningTail: '先确认入口的装配顺序',
    }),
  }
}

function makeNotifier(sent: string[], fail = false): Notifier {
  return {
    async sendProgress(payload: { text: string }) {
      if (fail) throw new Error('lark down')
      sent.push(payload.text)
    },
  } as unknown as Notifier
}

describe('PROGRESS-01 按配置间隔播报', () => {
  it('跑 12 分钟 / 间隔 5 分钟 → 2 条，且内容含思考链', async () => {
    vi.useFakeTimers()
    const sent: string[] = []
    const pending = runWorkerRound(
      { runtime: makeSlowRuntime(), transcript: new TaskTranscriptStore(makeTempRoot()) },
      {
        ...input,
        progressReport: { notify: makeNotifier(sent), everyMs: 5 * 60 * 1000, reasoningChars: 300 },
      },
    )
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000)
    const result = await pending

    expect(result.nudgeCount).toBe(0)
    expect(sent).toHaveLength(2)
    expect(sent[0]).toContain('工具 5 次')
    expect(sent[0]).toContain('最近在做：edit src/index.ts')
    expect(sent[0]).toContain('思考链（末尾）：先确认入口的装配顺序')
  })

  it('本棒结束后不再发（定时器已清理）', async () => {
    vi.useFakeTimers()
    const sent: string[] = []
    const pending = runWorkerRound(
      { runtime: makeSlowRuntime(), transcript: new TaskTranscriptStore(makeTempRoot()) },
      {
        ...input,
        progressReport: { notify: makeNotifier(sent), everyMs: 5 * 60 * 1000 },
      },
    )
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000)
    await pending
    const countAfterFinish = sent.length

    await vi.advanceTimersByTimeAsync(30 * 60 * 1000)
    expect(sent).toHaveLength(countAfterFinish)
  })
})

describe('PROGRESS-02 间隔为 0 时不播报', () => {
  it('everyMs = 0 → 一条都不发，本轮照常返回', async () => {
    vi.useFakeTimers()
    const sent: string[] = []
    const pending = runWorkerRound(
      { runtime: makeSlowRuntime(), transcript: new TaskTranscriptStore(makeTempRoot()) },
      {
        ...input,
        progressReport: { notify: makeNotifier(sent), everyMs: 0 },
      },
    )
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000)
    await pending
    expect(sent).toHaveLength(0)
  })

  it('progressReportFromLimits：未配置 / 0 → 关闭，字数原样透传', () => {
    const notify = makeNotifier([])
    expect(progressReportFromLimits(undefined, notify)).toBeUndefined()
    expect(progressReportFromLimits({ progressEveryMs: 0 }, notify)).toBeUndefined()
    expect(progressReportFromLimits({ progressEveryMs: 300_000 }, notify)).toEqual({
      notify,
      everyMs: 300_000,
    })
    expect(
      progressReportFromLimits({ progressEveryMs: 300_000, progressReasoningChars: 0 }, notify),
    ).toMatchObject({ reasoningChars: 0 })
  })
})

describe('PROGRESS-02b 复述短轮同样播报', () => {
  it('restate: true 不做特殊处理，仍按间隔发', async () => {
    vi.useFakeTimers()
    const sent: string[] = []
    const pending = runWorkerRound(
      { runtime: makeSlowRuntime(), transcript: new TaskTranscriptStore(makeTempRoot()) },
      {
        ...input,
        restate: true,
        progressReport: { notify: makeNotifier(sent), everyMs: 5 * 60 * 1000 },
      },
    )
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000)
    await pending
    expect(sent).toHaveLength(2)
  })
})

describe('PROGRESS-04 自动续跑时明确告知「不是重试」', () => {
  it('被看门狗中止 → 立刻发一条说明，含「同一会话」「不是从零重试」', async () => {
    const sent: string[] = []
    const base = makeFakeRuntime()
    let calls = 0
    const runtime: AgentRuntimePort = {
      ...base,
      async run() {
        calls += 1
        if (calls === 1) {
          return {
            text: '',
            sessionId: 's-1',
            toolCalls: 14,
            elapsedMs: 40 * 60 * 1000,
            timedOut: false,
            nudged: true,
            nudgeReason: 'elapsed',
          }
        }
        return { text: '改好了', sessionId: 's-1', toolCalls: 2, elapsedMs: 60_000, timedOut: false }
      },
      progress: () => undefined,
    }

    const result = await runWorkerRound(
      { runtime, transcript: new TaskTranscriptStore(makeTempRoot()) },
      {
        ...input,
        progressReport: { notify: makeNotifier(sent), everyMs: 30 * 60 * 1000 },
      },
    )

    expect(result.nudgeCount).toBe(1)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toContain('第 1/')
    expect(sent[0]).toContain('40 分钟')
    expect(sent[0]).toContain('同一会话')
    expect(sent[0]).toContain('不是从零重试')
  })
})

describe('PROGRESS-03 播报失败不影响本轮', () => {
  it('sendProgress 抛错 → 本轮照常返回，不冒 unhandledRejection', async () => {
    vi.useFakeTimers()
    const pending = runWorkerRound(
      { runtime: makeSlowRuntime(), transcript: new TaskTranscriptStore(makeTempRoot()) },
      {
        ...input,
        progressReport: {
          notify: makeNotifier([], true),
          everyMs: 5 * 60 * 1000,
        },
      },
    )
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000)
    await expect(pending).resolves.toMatchObject({ text: '改好了' })
  })
})
