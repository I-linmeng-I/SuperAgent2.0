import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ThreadEvent, TurnOptions as CodexTurnOptions } from '@openai/codex-sdk'

import { createCodexClient, type CodexSdkLike } from '../../../src/harness/codex/client.js'
import { CODEX_BYOK_PROVIDER_ID } from '../../../src/harness/codex/options.js'
import { normalizeCodexEvent, wrapCodexSession, type CodexThreadLike } from '../../../src/harness/codex/session.js'
import { readRawStructuredText } from '../../../src/harness/json-repair.js'
import type { HarnessEvent, InferenceSpec, StructuredOutputSchema } from '../../../src/harness/types.js'
import { expectHarnessErrorAsync } from '../helpers.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

const testInference: InferenceSpec = {
  defaultProvider: 'oa',
  providers: [{ name: 'oa', type: 'openai', baseUrl: 'https://oa.test/v1', apiKey: 'sk-1' }],
  models: [{ id: 'gpt-6-luna', provider: 'oa', contextLength: 64_000 }],
}

function fakeThread(
  eventsList: ThreadEvent[],
  opts: { id?: string | null; delayMs?: number; onRun?: (input: string, o?: CodexTurnOptions) => void } = {},
): CodexThreadLike {
  let threadId = opts.id ?? null
  return {
    get id() {
      return threadId
    },
    async runStreamed(input: string, turnOptions?: CodexTurnOptions) {
      opts.onRun?.(input, turnOptions)
      async function* gen(): AsyncGenerator<ThreadEvent> {
        for (const ev of eventsList) {
          if (opts.delayMs) {
            await new Promise<void>((resolve, reject) => {
              const t = setTimeout(resolve, opts.delayMs)
              turnOptions?.signal?.addEventListener(
                'abort',
                () => {
                  clearTimeout(t)
                  const err = new Error('The operation was aborted')
                  err.name = 'AbortError'
                  reject(err)
                },
                { once: true },
              )
            })
          }
          if (ev.type === 'thread.started') threadId = ev.thread_id
          yield ev
        }
      }
      return { events: gen() }
    },
  }
}

describe('codex session & client', () => {
  it('流式事件归一化、同一 toolCallId 去重计数与真实用量上报', async () => {
    const events: ThreadEvent[] = [
      { type: 'thread.started', thread_id: 'th-101' },
      { type: 'turn.started' },
      {
        type: 'item.started',
        item: {
          id: 'cmd-1',
          type: 'command_execution',
          command: 'git status',
          aggregated_output: '',
          status: 'in_progress',
        },
      },
      {
        type: 'item.completed',
        item: {
          id: 'cmd-1',
          type: 'command_execution',
          command: 'git status',
          aggregated_output: 'clean',
          exit_code: 0,
          status: 'completed',
        },
      },
      {
        type: 'item.completed',
        item: { id: 'msg-1', type: 'agent_message', text: 'OK' },
      },
      {
        type: 'turn.completed',
        usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 20 },
      },
    ]

    const onIdChange = vi.fn()
    const handle = wrapCodexSession({
      thread: fakeThread(events),
      spec: { workingDirectory: process.cwd() },
      contextLength: 64_000,
      onSessionIdChange: onIdChange,
    })

    const observed: HarnessEvent[] = []
    handle.on((e) => observed.push(e))

    const res = await handle.send('hello')
    expect(res.text).toBe('OK')
    expect(res.timedOut).toBe(false)
    expect(res.toolCallCount).toBe(1) // cmd-1 started + completed 只计一次
    expect(res.contextUsage).toEqual({ tokens: 1020, limit: 64_000 })
    expect(handle.sessionId).toBe('th-101')
    expect(onIdChange).toHaveBeenCalled()
    expect(observed.map((e) => e.type)).toEqual(['tool-call', 'message', 'idle'])
  })

  it('未提供 contextLength 时仍上报用量（limit 缺失，卡片显示「窗口未知」）', async () => {
    const handle = wrapCodexSession({
      thread: fakeThread([
        { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'OK' } },
        {
          type: 'turn.completed',
          usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20 },
        },
      ]),
      spec: {},
    })
    const res = await handle.send('hi')
    expect(res.contextUsage).toEqual({ tokens: 120 })
  })

  it('结构化输出：透传 outputSchema，围栏剥离成功；解析失败时挂载原始文本供 jsonRepair 兜底', async () => {
    const schema: StructuredOutputSchema<{ ok: boolean }> = {
      toJSONSchema: () => ({ type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }),
      parse: (v: unknown) => {
        if (typeof v !== 'object' || v === null || typeof (v as { ok?: unknown }).ok !== 'boolean') {
          throw new Error('invalid shape')
        }
        return v as { ok: boolean }
      },
    }

    let capturedSchema: unknown
    const prompts: string[] = []
    const fencedHandle = wrapCodexSession({
      thread: fakeThread(
        [
          { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: '```json\n{"ok":true}\n```' } },
          { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } },
        ],
        { onRun: (input, options) => { prompts.push(input); capturedSchema = options?.outputSchema } },
      ),
      initialSessionId: 'resumed',
      spec: { systemMessage: { mode: 'append', content: 'router' } },
    })
    const okRes = await fencedHandle.send('go', { responseSchema: schema })
    expect(okRes.text).toBe('{"ok":true}')
    expect(capturedSchema).toEqual(schema.toJSONSchema())
    expect(prompts[0]).toMatch(/^router\n\ngo\n\n/)
    expect(prompts[0]?.endsWith(JSON.stringify(capturedSchema))).toBe(true)
    await fencedHandle.send('next')
    expect(prompts[1]).toBe('router\n\nnext')

    const brokenHandle = wrapCodexSession({
      thread: fakeThread([
        { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'not json at all' } },
        { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 5 } },
      ]),
      spec: {},
    })
    const err = await expectHarnessErrorAsync(
      () => brokenHandle.send('go', { responseSchema: schema }),
      'invalid-options',
    )
    expect(readRawStructuredText(err)).toBe('not json at all')
  })

  it('超时返回 timedOut: true + abortedOnTimeout: true；空 prompt 报 invalid-options', async () => {
    const slowHandle = wrapCodexSession({
      thread: fakeThread(
        [
          { type: 'turn.started' },
          { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'late' } },
        ],
        { delayMs: 500 },
      ),
      spec: {},
    })

    await expectHarnessErrorAsync(() => slowHandle.send('   '), 'invalid-options')

    const res = await slowHandle.send('slow', { timeoutMs: 40 })
    expect(res.timedOut).toBe(true)
    expect(res.abortedOnTimeout).toBe(true)
  })

  it('abort() 后 send 统一以 aborted 结束（子进程 SIGTERM 或事件流正常收尾都算）', async () => {
    const makeAbortedHandle = (ending: 'throw-sigterm' | 'end-clean'): ReturnType<typeof wrapCodexSession> =>
      wrapCodexSession({
        thread: {
          id: 'th-abort',
          async runStreamed(_input, turnOptions) {
            async function* gen(): AsyncGenerator<ThreadEvent> {
              await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 5_000)
                turnOptions?.signal?.addEventListener(
                  'abort',
                  () => {
                    clearTimeout(timer)
                    resolve()
                  },
                  { once: true },
                )
              })
              if (ending === 'throw-sigterm') {
                throw new Error('Codex Exec exited with signal SIGTERM: ')
              }
            }
            return { events: gen() }
          },
        },
        spec: {},
      })

    for (const ending of ['throw-sigterm', 'end-clean'] as const) {
      const handle = makeAbortedHandle(ending)
      const pending = handle.send('long task')
      const expectation = expectHarnessErrorAsync(() => pending, 'aborted')
      await new Promise((resolve) => setTimeout(resolve, 10))
      await handle.abort()
      await expectation
    }
  })

  it('看门狗触发 maxElapsedMs 时中止并以 nudged: true 返回（不抛错）', async () => {
    const slowHandle = wrapCodexSession({
      thread: fakeThread(
        [
          { type: 'turn.started' },
          { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'partial' } },
          { type: 'item.completed', item: { id: 'm2', type: 'agent_message', text: 'never' } },
        ],
        { delayMs: 800 },
      ),
      spec: {},
    })

    const res = await slowHandle.send('long task', {
      watchdog: { maxElapsedMs: 50 },
    })
    expect(res.timedOut).toBe(false)
    expect(res.nudged).toBe(true)
    expect(res.nudgeReason).toBe('elapsed')
  })

  it('rewind 支持基于本地 rollout JSONL 的排除式回退（第 2 轮截断 / 第 0 轮换新会话 / 文件模式拒绝）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-rewind-test-'))
    tempDirs.push(root)
    const sessionsDir = join(root, 'sessions', '2026', '12', '09')
    await mkdir(sessionsDir, { recursive: true })
    const sid = '01a25677-0000-7000-8000-000000000001'
    const rolloutFile = join(sessionsDir, `rollout-2026-12-09T01-00-00-${sid}.jsonl`)
    const lines = [
      JSON.stringify({ timestamp: '2026-12-09T01:00:00.000Z', ordinal: 0, type: 'session_meta', payload: { id: sid } }),
      JSON.stringify({ timestamp: '2026-12-09T01:00:01.000Z', ordinal: 1, type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } }),
      JSON.stringify({ timestamp: '2026-12-09T01:00:02.000Z', ordinal: 2, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first prompt' }] } }),
      JSON.stringify({ timestamp: '2026-12-09T01:00:03.000Z', ordinal: 3, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } }),
      JSON.stringify({ timestamp: '2026-12-09T01:00:10.000Z', ordinal: 4, type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-2' } }),
      JSON.stringify({ timestamp: '2026-12-09T01:00:11.000Z', ordinal: 5, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'second prompt' }] } }),
      JSON.stringify({ timestamp: '2026-12-09T01:00:12.000Z', ordinal: 6, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-2' } }),
    ]
    await writeFile(rolloutFile, `${lines.join('\n')}\n`, 'utf8')

    const handle = wrapCodexSession({
      thread: fakeThread([], { id: sid }),
      spec: {},
      codexHome: root,
      createFreshThread: () => fakeThread([], { id: 'th-fresh-99' }),
    })

    const pts = await handle.listRewindPoints()
    expect(pts.points.map((p) => [p.eventId, p.userMessage])).toEqual([
      ['turn-1', 'first prompt'],
      ['turn-2', 'second prompt'],
    ])

    // 文件模式明确返回 file-change-tracking-disabled
    const fileRw = await handle.rewind('turn-2', 'conversation-and-files')
    expect(fileRw.outcome).toBe('file-change-tracking-disabled')

    // 排除式回退到 turn-2 之前：只保留 session_meta + turn-1
    const rw2 = await handle.rewind('turn-2', 'conversation')
    expect(rw2.outcome).toBe('success')
    expect(rw2.eventsRemoved).toBe(3)
    const afterText = await readFile(rolloutFile, 'utf8')
    expect(afterText).toContain('turn-1')
    expect(afterText).not.toContain('turn-2')

    // 回退到第 0 轮（turn-1）之前：重建全新空会话并返回 newSessionId
    const rw1 = await handle.rewind('turn-1', 'conversation')
    expect(rw1.outcome).toBe('success')
    expect(rw1.newSessionId).toBe('th-fresh-99')
    expect(handle.sessionId).toBe('th-fresh-99')
  })

  it('client 生命周期：createSession / resumeSession / releaseUnderDirectory / stop', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-client-test-'))
    tempDirs.push(root)

    const startThread = vi.fn(() => fakeThread([], { id: 'th-created' }))
    const resumeThread = vi.fn((id: string) => fakeThread([], { id }))
    const sdkFactory = vi.fn((): CodexSdkLike => ({ startThread, resumeThread }))

    const client = createCodexClient({
      baseDirectory: root,
      mode: 'coding-agent',
      launch: { codexPath: '/fake/codex', source: 'env' },
      homeOptions: { platform: 'win32', sourceAuthPath: join(root, 'missing-auth.json') },
      sdkFactory,
    })

    const s1 = await client.createSession(
      { workingDirectory: join(root, 'wt-1'), permissionMode: 'allow-all' },
      testInference,
    )
    expect(s1.sessionId).toBe('th-created')
    expect(startThread).toHaveBeenCalledTimes(1)
    // BYOK 下必须把「关掉远程压缩」的 provider 覆盖透传给 SDK
    expect(sdkFactory).toHaveBeenCalledWith(
      expect.objectContaining({
        config: expect.objectContaining({ model_provider: CODEX_BYOK_PROVIDER_ID }),
      }),
    )

    const s2 = await client.resumeSession(
      'th-resumed',
      { workingDirectory: join(root, 'wt-2'), permissionMode: 'allow-all' },
      testInference,
    )
    expect(s2.sessionId).toBe('th-resumed')
    expect(resumeThread).toHaveBeenCalledWith('th-resumed', expect.anything())

    expect(await client.listMcpServers()).toEqual([])
    await client.releaseUnderDirectory?.(join(root, 'wt-1'))
    const stopErrors = await client.stop()
    expect(stopErrors).toEqual([])
  })

  it('未声明 contextLength 时从 `codex debug models` 自动取上下文窗口（并缓存，只拉一次）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codex-window-test-'))
    tempDirs.push(root)

    const startThread = vi.fn(() =>
      fakeThread(
        [
          { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'OK' } },
          {
            type: 'turn.completed',
            usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20 },
          },
        ],
        { id: 'th-win' },
      ),
    )
    const resumeThread = vi.fn((id: string) => fakeThread([], { id }))
    const sdkFactory = vi.fn((): CodexSdkLike => ({ startThread, resumeThread }))
    let release!: (value: string) => void
    const catalog = new Promise<string>(resolve => { release = resolve })
    const execModels = vi.fn(() => catalog)

    const client = createCodexClient({
      baseDirectory: root,
      mode: 'empty',
      launch: { codexPath: '/fake/codex', source: 'env' },
      homeOptions: { platform: 'win32', sourceAuthPath: join(root, 'missing-auth.json') },
      sdkFactory,
      execModels,
    })

    // 模型未声明 contextLength：窗口只能由 CLI 清单自动补
    const noWindowInference: InferenceSpec = {
      defaultProvider: 'oa',
      providers: [{ name: 'oa', type: 'openai', baseUrl: 'https://oa.test/v1', apiKey: 'sk-1' }],
      models: [{ id: 'gpt-6-luna', provider: 'oa' }],
    }
    const handle = await client.createSession(
      { workingDirectory: join(root, 'wt-1') },
      noWindowInference,
    )
    expect((await handle.send('hi')).contextUsage).toEqual({ tokens: 120 })
    release(JSON.stringify({ models: [{ slug: 'gpt-6-luna', context_window: 272_000 }] }))
    const res = await handle.send('again')
    expect(res.contextUsage).toEqual({ tokens: 120, limit: 272_000 })
    expect(execModels).toHaveBeenCalledTimes(1)

    // 第二个会话命中同一份缓存，不重复拉清单
    await client.createSession({ workingDirectory: join(root, 'wt-2') }, noWindowInference)
    expect(execModels).toHaveBeenCalledTimes(1)
  })

  it('normalizeCodexEvent 正确映射 turn.failed 与 error', () => {
    expect(
      normalizeCodexEvent({ type: 'turn.failed', error: { message: 'boom' } }),
    ).toEqual({ type: 'error', message: 'boom' })
    expect(normalizeCodexEvent({ type: 'error', message: 'stream err' })).toEqual({
      type: 'error',
      message: 'stream err',
    })
  })
})
