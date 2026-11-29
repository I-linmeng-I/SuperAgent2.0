/**
 * SES 硬化用例：超时自动中止、超时保留部分文本、单轮互斥。
 *
 * 对应本轮修复的 H1 / H3 / H6。全部离线（假 raw session，不启动 runtime）。
 */

import { describe, expect, it } from 'vitest'

import type { CopilotClientHandle } from '../../src/harness/copilot/client.js'
import { createSession } from '../../src/harness/copilot/session.js'
import { HarnessError } from '../../src/harness/types.js'
import { inference } from './helpers.js'

type Handler = (event: { type: string; data: unknown }) => void

/** 只实现 session.ts 真正用到的成员。 */
class FakeRawSession {
  readonly sessionId = 'sess-fake'
  abortCalls = 0
  readonly handlers = new Map<string, Set<Handler>>()
  sendImpl: () => Promise<unknown> = async () => undefined
  abortImpl: () => Promise<void> = async () => {}
  /** rewind 等 RPC 入口未被本文件使用，留空对象满足类型。 */
  readonly rpc = { history: {} }

  on(type: string, handler: Handler): () => void {
    let set = this.handlers.get(type)
    if (!set) {
      set = new Set()
      this.handlers.set(type, set)
    }
    set.add(handler)
    return () => {
      set?.delete(handler)
    }
  }

  emit(type: string, data: unknown): void {
    for (const handler of [...(this.handlers.get(type) ?? [])]) {
      handler({ type, data })
    }
  }

  sendAndWait(..._args: unknown[]): Promise<unknown> {
    return this.sendImpl()
  }

  async abort(): Promise<void> {
    this.abortCalls += 1
    await this.abortImpl()
  }

  async disconnect(): Promise<void> {}
}

function fakeClient(raw: FakeRawSession, mode: 'empty' | 'coding-agent' = 'empty'): CopilotClientHandle {
  return {
    raw: { createSession: async () => raw },
    mode,
    start: async () => {},
    stop: async () => [],
    deleteSession: async () => {},
    [Symbol.asyncDispose]: async () => {},
  } as unknown as CopilotClientHandle
}

/** 能被 classifyError 判成 timeout 的错误。 */
function timeoutError(): Error {
  return Object.assign(new Error('sendAndWait timed out after 30s'), { code: 'ETIMEDOUT' })
}

describe('SES 硬化：超时与互斥', () => {
  it('H1 超时后自动 abort，且报 abortedOnTimeout = true', async () => {
    const raw = new FakeRawSession()
    raw.sendImpl = async () => {
      throw timeoutError()
    }
    const handle = await createSession(fakeClient(raw), { availableTools: [] }, inference)

    const result = await handle.send('做点事', { timeoutMs: 1000 })

    expect(result.timedOut).toBe(true)
    expect(result.abortedOnTimeout).toBe(true)
    expect(raw.abortCalls).toBe(1)
  })

  it('H1b abort 自身失败时如实报 abortedOnTimeout = false（仍有结果，不抛）', async () => {
    const raw = new FakeRawSession()
    raw.abortImpl = async () => {
      throw new Error('abort boom')
    }
    raw.sendImpl = async () => {
      throw timeoutError()
    }
    const handle = await createSession(fakeClient(raw), { availableTools: [] }, inference)

    const result = await handle.send('做点事', { timeoutMs: 1000 })

    expect(result.timedOut).toBe(true)
    expect(result.abortedOnTimeout).toBe(false)
    expect(raw.abortCalls).toBe(1)
  })

  it('H3 超时轮次保留已生成的助手文本', async () => {
    const raw = new FakeRawSession()
    raw.sendImpl = async () => {
      raw.emit('assistant.message', { content: '已经写了一半' })
      throw timeoutError()
    }
    const handle = await createSession(fakeClient(raw), { availableTools: [] }, inference)

    const result = await handle.send('写长文', { timeoutMs: 1000 })

    expect(result.timedOut).toBe(true)
    expect(result.text).toBe('已经写了一半')
  })

  it('H6 上一轮未结束时并发 send → invalid-options', async () => {
    const raw = new FakeRawSession()
    let release!: () => void
    raw.sendImpl = () =>
      new Promise((resolve) => {
        release = () => resolve({ data: { content: 'ok' } })
      })
    const handle = await createSession(fakeClient(raw), { availableTools: [] }, inference)

    const first = handle.send('第一轮')

    let caught: unknown
    try {
      await handle.send('第二轮')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(HarnessError)
    expect((caught as HarnessError).code).toBe('invalid-options')

    release()
    await expect(first).resolves.toMatchObject({ timedOut: false, text: 'ok' })
  })

  it('H6b 上一轮正常结束后可以继续 send', async () => {
    const raw = new FakeRawSession()
    raw.sendImpl = async () => ({ data: { content: 'first' } })
    const handle = await createSession(fakeClient(raw), { availableTools: [] }, inference)

    await expect(handle.send('a')).resolves.toMatchObject({ text: 'first' })

    raw.sendImpl = async () => ({ data: { content: 'second' } })
    await expect(handle.send('b')).resolves.toMatchObject({ text: 'second' })
  })

  it('超时轮结束后互斥位已释放（可继续下一轮）', async () => {
    const raw = new FakeRawSession()
    raw.sendImpl = async () => {
      throw timeoutError()
    }
    const handle = await createSession(fakeClient(raw), { availableTools: [] }, inference)

    const timedOut = await handle.send('超时轮', { timeoutMs: 100 })
    expect(timedOut.timedOut).toBe(true)

    raw.sendImpl = async () => ({ data: { content: '恢复正常' } })
    await expect(handle.send('再来一轮')).resolves.toMatchObject({ text: '恢复正常' })
  })
})
