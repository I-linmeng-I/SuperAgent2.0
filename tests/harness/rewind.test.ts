/**
 * H. REW —— 按轮回退封装（9 条，全离线）。
 *
 * 对应 docs/test/harness-copilot.md 的 REW-01..REW-09。
 * 全部走 fake 会话：`createSession` 的 client 用假 `createSession` 返回，
 * 只验证「校验 + 请求体 + 结果透传 + 错误包装」，不联网、不起 runtime。
 * 真实能力由 tests/live/rewind-probe.ts 的 RW-07 验证。
 */

import { describe, expect, it } from 'vitest'

import type { CopilotClientHandle } from '../../src/harness/copilot/client.js'
import { createSession } from '../../src/harness/copilot/session.js'
import { HarnessError } from '../../src/harness/types.js'
import type {
  RewindPoint,
  RewindPoints,
  RewindPreview,
  RewindResult,
  TruncateResult,
} from '../../src/harness/types.js'
import { expectHarnessErrorAsync, inference } from './helpers.js'

const baseSpec = { availableTools: [] as string[] }

/** 一次上游调用记录。 */
interface Recorded {
  method: string
  request: unknown
}

/** 上游行为覆盖点。未提供的走默认成功值。 */
interface StubOverrides {
  listRewindPoints?: () => Promise<unknown>
  previewRewind?: (request: { eventId: string }) => Promise<unknown>
  rewind?: (request: { eventId: string; mode: string }) => Promise<unknown>
  truncate?: (request: { eventId: string }) => Promise<unknown>
}

function rewindPoint(overrides: Partial<RewindPoint> = {}): RewindPoint {
  return {
    eventId: 'evt-1',
    userMessage: '只回复：一',
    timestamp: '2026-01-01T00:00:00.000Z',
    canRestoreFiles: false,
    fileCount: 0,
    turnChangedFiles: false,
    linesAdded: 0,
    linesRemoved: 0,
    isAutopilotContinuation: false,
    ...overrides,
  }
}

const defaultPreview: RewindPreview = {
  available: false,
  reason: 'file-change-tracking-disabled',
  fileCount: 0,
  files: [],
}

const defaultRewind: RewindResult = {
  outcome: 'success',
  eventsRemoved: 10,
  restoredFiles: [],
  skippedFiles: [],
}

const defaultTruncate: TruncateResult = {
  eventsRemoved: 6,
  checkpointCleanupFailed: false,
}

// 上游返回的原始对象要能被识别成「另一个对象」，用来证明封装做了拷贝。
const stubPoints: RewindPoints = {
  fileChangeTrackingEnabled: true,
  points: [rewindPoint(), rewindPoint({ eventId: 'evt-2', userMessage: '只回复：二' })],
}

/**
 * 造一个只实现回退相关 RPC 的假会话，返回句柄与调用记录。
 */
async function makeHandle(overrides: StubOverrides = {}): Promise<{
  handle: Awaited<ReturnType<typeof createSession>>
  recorded: Recorded[]
}> {
  const recorded: Recorded[] = []

  const history = {
    async listRewindPoints(): Promise<unknown> {
      recorded.push({ method: 'listRewindPoints', request: undefined })
      return overrides.listRewindPoints === undefined ? stubPoints : overrides.listRewindPoints()
    },
    async previewRewind(request: { eventId: string }): Promise<unknown> {
      recorded.push({ method: 'previewRewind', request })
      return overrides.previewRewind === undefined
        ? defaultPreview
        : overrides.previewRewind(request)
    },
    async rewind(request: { eventId: string; mode: string }): Promise<unknown> {
      recorded.push({ method: 'rewind', request })
      return overrides.rewind === undefined ? defaultRewind : overrides.rewind(request)
    },
    async truncate(request: { eventId: string }): Promise<unknown> {
      recorded.push({ method: 'truncate', request })
      return overrides.truncate === undefined ? defaultTruncate : overrides.truncate(request)
    },
  }

  const rawSession = {
    sessionId: 'fake-session',
    rpc: { history },
    on: () => () => {},
    abort: async () => {},
    disconnect: async () => {},
    sendAndWait: async () => undefined,
  }

  const client = {
    raw: { createSession: async () => rawSession },
    start: async () => {},
    stop: async () => {},
    deleteSession: async () => {},
  } as unknown as CopilotClientHandle

  const handle = await createSession(client, baseSpec, inference)
  return { handle, recorded }
}

describe('H. REW 按轮回退封装（离线）', () => {
  it('REW-01 SessionHandle 暴露 4 个回退方法', async () => {
    const { handle } = await makeHandle()
    expect(typeof handle.listRewindPoints).toBe('function')
    expect(typeof handle.previewRewind).toBe('function')
    expect(typeof handle.rewind).toBe('function')
    expect(typeof handle.truncate).toBe('function')
  })

  it('REW-02 listRewindPoints() 透传上游结果并拷贝数组', async () => {
    const { handle, recorded } = await makeHandle()
    const result = await handle.listRewindPoints()

    expect(result).toEqual(stubPoints)
    expect(result.fileChangeTrackingEnabled).toBe(true)
    expect(recorded).toHaveLength(1)
    expect(recorded[0]?.method).toBe('listRewindPoints')
    // 拷贝：改结果不影响上游对象
    expect(result.points[0]).not.toBe(stubPoints.points[0])
  })

  it('REW-03 previewRewind(eventId) 请求体与返回值透传', async () => {
    const { handle, recorded } = await makeHandle()
    const result = await handle.previewRewind('evt-1')

    expect(recorded).toHaveLength(1)
    expect(recorded[0]?.method).toBe('previewRewind')
    expect(recorded[0]?.request).toEqual({ eventId: 'evt-1' })
    expect(result).toEqual(defaultPreview)
    expect(result.reason).toBe('file-change-tracking-disabled')
  })

  it('REW-04 rewind(eventId) 默认 mode 为 conversation', async () => {
    const { handle, recorded } = await makeHandle()
    const result = await handle.rewind('evt-2')

    expect(recorded[0]?.request).toEqual({ eventId: 'evt-2', mode: 'conversation' })
    expect(result.outcome).toBe('success')
    expect(result.eventsRemoved).toBe(10)
    expect(result.restoredFiles).toEqual([])
    expect(result.skippedFiles).toEqual([])
  })

  it('REW-05 rewind(eventId, conversation-and-files) 透传 mode 与文件结果', async () => {
    const { handle, recorded } = await makeHandle({
      rewind: async () => ({
        outcome: 'files-rolled-back',
        eventsRemoved: 4,
        restoredFiles: ['D:/work/a.ts'],
        skippedFiles: [{ path: 'D:/work/b.ts', reason: 'user-edited' }],
        error: 'rollback failed',
      }),
    })
    const result = await handle.rewind('evt-2', 'conversation-and-files')

    expect(recorded[0]?.request).toEqual({ eventId: 'evt-2', mode: 'conversation-and-files' })
    expect(result.outcome).toBe('files-rolled-back')
    expect(result.restoredFiles).toEqual(['D:/work/a.ts'])
    expect(result.skippedFiles).toEqual([{ path: 'D:/work/b.ts', reason: 'user-edited' }])
    expect(result.error).toBe('rollback failed')
  })

  it('REW-06 truncate(eventId) 透传请求与检查点清理标记', async () => {
    const { handle, recorded } = await makeHandle({
      truncate: async () => ({
        eventsRemoved: 6,
        checkpointCleanupFailed: true,
        checkpointCleanupError: 'disk full',
      }),
    })
    const result = await handle.truncate('evt-3')

    expect(recorded[0]?.method).toBe('truncate')
    expect(recorded[0]?.request).toEqual({ eventId: 'evt-3' })
    expect(result.eventsRemoved).toBe(6)
    expect(result.checkpointCleanupFailed).toBe(true)
    expect(result.checkpointCleanupError).toBe('disk full')
  })

  it('REW-07 空 eventId → invalid-options，且不触达上游', async () => {
    const { handle, recorded } = await makeHandle()

    await expectHarnessErrorAsync(() => handle.previewRewind(''), 'invalid-options')
    await expectHarnessErrorAsync(() => handle.rewind('   '), 'invalid-options')
    await expectHarnessErrorAsync(() => handle.truncate(''), 'invalid-options')

    expect(recorded).toHaveLength(0)
  })

  it('REW-08 上游抛错 → 包装成 HarnessError；已是 HarnessError 则原样透出', async () => {
    const connectionError = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
    const { handle } = await makeHandle({
      listRewindPoints: async () => {
        throw connectionError
      },
    })
    const wrapped = await expectHarnessErrorAsync(() => handle.listRewindPoints(), 'connection')
    expect(wrapped.cause).toBe(connectionError)

    const original = new HarnessError('invalid-options', '原样透出')
    const { handle: second } = await makeHandle({
      truncate: async () => {
        throw original
      },
    })
    let caught: unknown
    try {
      await second.truncate('evt-1')
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(original)
  })

  it('REW-09 trackFileChanges 与 additionalDirectories 合并进同一 filesystem 块', async () => {
    const { buildSessionOptions } = await import('../../src/harness/copilot/options.js')

    const onlyTrack = buildSessionOptions({ ...baseSpec, trackFileChanges: true }, inference)
    expect(onlyTrack.filesystem).toEqual({ trackFileChanges: true })

    const onlyDirs = buildSessionOptions(
      { ...baseSpec, additionalDirectories: ['D:/work'] },
      inference,
    )
    expect(onlyDirs.filesystem).toEqual({ additionalDirectories: ['D:/work'] })

    const merged = buildSessionOptions(
      { ...baseSpec, trackFileChanges: true, additionalDirectories: ['D:/work'] },
      inference,
    )
    expect(merged.filesystem).toEqual({ trackFileChanges: true, additionalDirectories: ['D:/work'] })

    const none = buildSessionOptions(baseSpec, inference)
    expect(none.filesystem).toBeUndefined()
  })
})
