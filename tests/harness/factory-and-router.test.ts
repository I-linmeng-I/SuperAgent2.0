import { describe, expect, it, vi } from 'vitest'

import { createHarnessClientByKind, isHarnessKind } from '../../src/harness/factory.js'
import { RuntimeRouter, type SessionIdRegistry } from '../../src/harness/router.js'
import type {
  HarnessClient,
  HarnessKind,
  InferenceSpec,
  RewindResult,
  SessionHandle,
} from '../../src/harness/types.js'
import { expectHarnessError, inference } from './helpers.js'

function fakeHandle(
  initialId: string,
  tag: string,
  rewindResult?: RewindResult,
): SessionHandle {
  let sid = initialId
  return {
    get sessionId() {
      return sid
    },
    async send(prompt) {
      return { text: `${tag}:${prompt}`, timedOut: false, elapsedMs: 1, toolCallCount: 0 }
    },
    async abort() {},
    on: () => () => {},
    async listRewindPoints() {
      return { fileChangeTrackingEnabled: false, points: [] }
    },
    async previewRewind() {
      return { available: false, fileCount: 0, files: [] }
    },
    async rewind() {
      const res = rewindResult ?? { outcome: 'success', restoredFiles: [], skippedFiles: [] }
      if (res.newSessionId) sid = res.newSessionId
      return res
    },
    async truncate() {
      return { eventsRemoved: 0 }
    },
    async disconnect() {},
  }
}

function fakeClient(tag: string, rewindResult?: RewindResult): HarnessClient {
  return {
    createSession: vi.fn(async (spec) => fakeHandle(spec.sessionId ?? `${tag}-new`, tag, rewindResult)),
    resumeSession: vi.fn(async (id) => fakeHandle(id, tag, rewindResult)),
    deleteSession: vi.fn(async () => {}),
    listMcpServers: vi.fn(async () => []),
    stop: vi.fn(async () => []),
  }
}

describe('harness factory & RuntimeRouter 多 harness 路由', () => {
  it('factory 校验 harness 类型', async () => {
    expect(isHarnessKind('dsh')).toBe(true)
    const dsh = createHarnessClientByKind('dsh', { baseDirectory: process.cwd() })
    await expect(dsh.listSubscriptionModels?.()).resolves.toEqual([])
    await expect(dsh.createSession({}, { defaultProvider: '', providers: [], models: [] })).rejects.toThrow('DSH')
    expect(isHarnessKind('copilot')).toBe(true)
    expect(isHarnessKind('zcode')).toBe(true)
    expect(isHarnessKind('codex')).toBe(true)
    expect(isHarnessKind('antigravity')).toBe(true)
    expect(isHarnessKind('other')).toBe(false)

    const codexClient = createHarnessClientByKind('codex', { baseDirectory: process.cwd() })
    expect(typeof codexClient.createSession).toBe('function')

    const antigravityClient = createHarnessClientByKind('antigravity', { baseDirectory: process.cwd() })
    expect(typeof antigravityClient.createSession).toBe('function')

    expectHarnessError(
      () => createHarnessClientByKind('other' as HarnessKind, { baseDirectory: process.cwd() }),
      'invalid-options',
    )
  })

  it('按 (role, harness) 选 client，且 rewind 返回 newSessionId 时更新 slot 与注册表', async () => {
    const store = new Map<string, string>()
    const registry: SessionIdRegistry = {
      find: (p, k) => store.get(`${p}:${k}`),
      save: (p, k, id) => store.set(`${p}:${k}`, id),
    }

    const copilotMgr = fakeClient('cop-mgr')
    const zcodeWorker = fakeClient('zc-wrk', {
      outcome: 'success',
      restoredFiles: [],
      skippedFiles: [],
      newSessionId: 'sess-forked-99',
    })

    let currentWorkerHarness: HarnessKind = 'zcode'
    const router = new RuntimeRouter({
      managers: copilotMgr,
      workers: fakeClient('cop-wrk'),
      harnessFor: (role) => (role === 'worker' ? currentWorkerHarness : 'copilot'),
      clientFor: (role, harness) => {
        if (role === 'worker' && harness === 'zcode') return zcodeWorker
        return copilotMgr
      },
      registry,
      inferenceFor: (): InferenceSpec => inference,
      compileSpec: (_req, sessionId) => ({
        ...(sessionId ? { sessionId } : {}),
        workingDirectory: process.cwd(),
        availableTools: [],
      }),
    })

    const rMgr = await router.run({
      role: 'planner',
      projectId: 'p1',
      sessionKey: 'review:p1/t1',
      prompt: 'plan',
    })
    expect(rMgr.text).toBe('cop-mgr:plan')

    const rWrk = await router.run({
      role: 'worker',
      projectId: 'p1',
      sessionKey: 'worker:p1/t1',
      prompt: 'work',
    })
    expect(rWrk.text).toBe('zc-wrk:work')

    const rw = await router.rewind('p1', 'worker:p1/t1', 'msg-1', 'conversation')
    expect(rw.outcome).toBe('success')
    expect(rw.newSessionId).toBe('sess-forked-99')
    expect(router.currentSessionId('p1', 'worker:p1/t1')).toBe('sess-forked-99')
    expect(store.get('p1:worker:p1/t1')).toBe('sess-forked-99')

    // 切换 harness 后，下次 run 自动换到新 harness 对应 client
    currentWorkerHarness = 'copilot'
    const rSwitched = await router.run({
      role: 'worker',
      projectId: 'p1',
      sessionKey: 'worker:p1/t1',
      prompt: 'after-switch',
    })
    expect(rSwitched.text).toBe('cop-mgr:after-switch')
  })

  it('hasRunning：轮次跑着为 true、跑完为 false，且只认本项目', async () => {
    const store = new Map<string, string>()
    const registry: SessionIdRegistry = {
      find: (p, k) => store.get(`${p}:${k}`),
      save: (p, k, id) => store.set(`${p}:${k}`, id),
    }

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const blocking = fakeHandle('sess-block', 'h')
    blocking.send = async () => {
      await gate
      return { text: 'done', timedOut: false, elapsedMs: 1, toolCallCount: 0 }
    }
    const client: HarnessClient = {
      ...fakeClient('blk'),
      createSession: vi.fn(async () => blocking),
      resumeSession: vi.fn(async () => blocking),
    }

    const router = new RuntimeRouter({
      managers: client,
      workers: client,
      registry,
      inferenceFor: (): InferenceSpec => inference,
      compileSpec: (_req, sessionId) => ({
        ...(sessionId ? { sessionId } : {}),
        workingDirectory: process.cwd(),
        availableTools: [],
      }),
    })

    const pending = router.run({
      role: 'worker',
      projectId: 'p1',
      sessionKey: 'worker:p1/t1',
      prompt: 'go',
    })
    // running 的登记发生在 acquire 之后，等一个宏任务让 run() 走到 send
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(router.hasRunning('p1')).toBe(true)
    expect(router.hasRunning('p2')).toBe(false)

    release()
    await pending
    expect(router.hasRunning('p1')).toBe(false)

    const request = { role: 'router' as const, projectId: 'p1', sessionKey: 'project:p1' }
    let fail!: (error: Error) => void
    const firstTurn = new Promise<never>((_, reject) => { fail = reject })
    const sends = vi.spyOn(blocking, 'send').mockImplementationOnce(() => firstTurn)
    const first = router.run({ ...request, prompt: 'first' })
    const second = router.run({ ...request, prompt: 'second' })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(sends).toHaveBeenCalledTimes(1)
    fail(new Error('first failed'))
    await expect(first).rejects.toThrow('first failed')
    await expect(second).resolves.toMatchObject({ text: 'done' })
    expect(sends).toHaveBeenCalledTimes(2)
  })

  it('wasStopped：abort 后标记该会话已停止，下一轮开始自动清除', async () => {
    const store = new Map<string, string>()
    const registry: SessionIdRegistry = {
      find: (p, k) => store.get(`${p}:${k}`),
      save: (p, k, id) => store.set(`${p}:${k}`, id),
    }

    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const blocking = fakeHandle('sess-stop', 'h')
    blocking.send = async () => {
      await gate
      return { text: 'done', timedOut: false, elapsedMs: 1, toolCallCount: 0 }
    }
    const client: HarnessClient = {
      ...fakeClient('stop'),
      createSession: vi.fn(async () => blocking),
      resumeSession: vi.fn(async () => blocking),
    }

    const router = new RuntimeRouter({
      managers: client,
      workers: client,
      registry,
      inferenceFor: (): InferenceSpec => inference,
      compileSpec: (_req, sessionId) => ({
        ...(sessionId ? { sessionId } : {}),
        workingDirectory: process.cwd(),
        availableTools: [],
      }),
    })

    const key = 'worker:p1/t1'
    const pending = router.run({ role: 'worker', projectId: 'p1', sessionKey: key, prompt: 'go' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(router.wasStopped(key)).toBe(false)

    await router.abort(key)
    expect(router.wasStopped(key)).toBe(true)
    expect(router.wasStopped('worker:p1/t2')).toBe(false)

    release()
    await pending
    // 轮次结束不自动清除：下一条消息到达前仍是「已 stop」状态
    expect(router.wasStopped(key)).toBe(true)

    await router.run({ role: 'worker', projectId: 'p1', sessionKey: key, prompt: 'again' })
    // 新一轮开始 = 重新进入思考中
    expect(router.wasStopped(key)).toBe(false)
  })
})
