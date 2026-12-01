/**
 * ORC-PORT-01..03 / ORC-SESS-01..03：`harness/router` 与会话 id 持久化
 * （docs/orchestration.md §2.3 / §3.4）。
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import type { SessionSpec } from '../../src/harness/types.js'
import { RuntimeRouter, type RuntimeRunRequest } from '../../src/harness/router.js'
import { ProjectSessionRegistry } from '../../src/session/session-registry.js'

import { FakeRegistry, fakeInference, makeFakeClient } from './fakes.js'

const tempRoots: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa2-flows-'))
  tempRoots.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempRoots) rmSync(dir, { recursive: true, force: true })
})

function compileSpec(_req: RuntimeRunRequest, sessionId: string | undefined): SessionSpec {
  return { ...(sessionId ? { sessionId } : {}), workingDirectory: 'D:/wt' }
}

function makeRouter(options: {
  log?: string[]
  registry: FakeRegistry | ProjectSessionRegistry
  onSessionLost?: (req: RuntimeRunRequest, previous: string) => void
}) {
  const managers = makeFakeClient({ log: options.log })
  const workers = makeFakeClient({ log: options.log })
  let counter = 0
  const router = new RuntimeRouter({
    managers: managers.client,
    workers: workers.client,
    registry: options.registry,
    inferenceFor: () => fakeInference,
    compileSpec,
    onSessionLost: options.onSessionLost,
    createSessionId: (key) => {
      counter += 1
      return `sess_${key.replace(/[^a-z0-9]/gi, '_')}_${counter}`
    },
    now: () => 0,
  })
  return { router, managers, workers }
}

const plannerReq: RuntimeRunRequest = {
  role: 'planner',
  projectId: 'p1',
  sessionKey: 'review:p1/t1',
  prompt: '第一轮',
}

describe('ORC-PORT-01/02 会话复用与隔离', () => {
  it('同一 sessionKey 两次 run 复用同一会话，createSession 只调一次', async () => {
    const registry = new FakeRegistry()
    const { router, managers } = makeRouter({ registry })

    const first = await router.run(plannerReq)
    const second = await router.run({ ...plannerReq, prompt: '第二轮' })

    expect(managers.created).toHaveLength(1)
    expect(first.sessionId).toBe(second.sessionId)
    expect(managers.handles[0]?.sent).toEqual(['第一轮', '第二轮'])
  })

  it('不同 sessionKey 各自建会话，互不串号', async () => {
    const registry = new FakeRegistry()
    const { router, workers } = makeRouter({ registry })

    const a = await router.run({
      role: 'worker',
      projectId: 'p1',
      sessionKey: 'worker:p1/t1',
      prompt: 'a',
    })
    const b = await router.run({
      role: 'worker',
      projectId: 'p1',
      sessionKey: 'worker:p1/t2',
      prompt: 'b',
    })

    expect(workers.created).toHaveLength(2)
    expect(a.sessionId).not.toBe(b.sessionId)
  })
})

describe('ORC-PORT-03 按角色选 client', () => {
  it('planner/memory/router 走 empty client，worker 走 coding-agent client', async () => {
    const registry = new FakeRegistry()
    const { router, managers, workers } = makeRouter({ registry })

    await router.run(plannerReq)
    await router.run({
      role: 'worker',
      projectId: 'p1',
      sessionKey: 'worker:p1/t1',
      prompt: '干活',
    })

    expect(managers.created).toHaveLength(1)
    expect(workers.created).toHaveLength(1)
  })
})

describe('ORC-PORT-04 复述短轮不复用只读句柄', () => {  it('restate: true 建的只读句柄不会被后续正式执行轮复用', async () => {
    const registry = new FakeRegistry()
    const { router, workers } = makeRouter({ registry })
    const sessionKey = 'worker:p1/t1'

    await router.run({ role: 'worker', projectId: 'p1', sessionKey, prompt: '复述', restate: true })
    expect(workers.handles).toHaveLength(1)
    const readOnlyHandle = workers.handles[0]!

    await router.run({ role: 'worker', projectId: 'p1', sessionKey, prompt: '动手' })

    // 工具面是会话级的：正式执行轮必须重新拿一个全开句柄，
    // 否则重开后的工人会永久停在只读工具面（改不了文件、跑不了命令）。
    expect(workers.handles).toHaveLength(2)
    expect(readOnlyHandle.disconnected).toBe(1)
    expect(workers.resumed).toContain(readOnlyHandle.sessionId)
    expect(workers.handles[1]!.sent).toEqual(['动手'])
  })
})

describe('ephemeral 一次性会话', () => {
  it('每轮新建、不写注册表、轮次结束断开', async () => {
    const registry = new FakeRegistry()
    const { router, managers } = makeRouter({ registry })
    const req: RuntimeRunRequest = {
      role: 'memory',
      projectId: 'p1',
      sessionKey: 'memory:p1',
      prompt: '判决一',
      ephemeral: true,
    }

    await router.run(req)
    await router.run({ ...req, prompt: '判决二' })

    // 无状态判决：两次调用是两条会话，不累积历史
    expect(managers.created).toHaveLength(2)
    expect(managers.handles.every((h) => h.disconnected === 1)).toBe(true)
    // 不污染会话注册表（memory 不该出现在 sessions.db）
    expect(registry.history('p1', 'memory:p1')).toHaveLength(0)
    expect(managers.handles[0]!.sent).toEqual(['判决一'])
    expect(managers.handles[1]!.sent).toEqual(['判决二'])
  })
})

describe('ORC-SESS-01..03 会话 id 持久化', () => {
  it('SESS-01 先落盘 sessionId 再发 prompt', async () => {
    const log: string[] = []
    const registry = new FakeRegistry(log)
    const { router } = makeRouter({ registry, log })

    await router.run(plannerReq)

    expect(log).toHaveLength(2)
    expect(log[0]).toMatch(/^save:/)
    expect(log[1]).toMatch(/^send:/)
  })

  it('SESS-02 已有记录 → resumeSession；磁盘会话丢失 → 新建并回调 onSessionLost', async () => {
    const registry = new FakeRegistry()
    const lost: Array<{ previous: string; sessionKey: string }> = []
    registry.save('p1', plannerReq.sessionKey, 'sess_old')
    const first = makeRouter({
      registry,
      onSessionLost: (req, previous) => lost.push({ previous, sessionKey: req.sessionKey }),
    })

    const resumed = await first.router.run(plannerReq)
    expect(first.managers.resumed).toEqual(['sess_old'])
    expect(resumed.sessionId).toBe('sess_old')

    const second = makeRouter({
      registry,
      onSessionLost: (req, previous) => lost.push({ previous, sessionKey: req.sessionKey }),
    })
    second.managers.failResume(['sess_old'])
    // 新 router 无内存缓存，必然走 resume 分支；resume 失败后重建
    const rebuilt = await second.router.run(plannerReq)
    expect(rebuilt.sessionId).not.toBe('sess_old')
    expect(lost).toEqual([{ previous: 'sess_old', sessionKey: 'review:p1/t1' }])
  })

  it('SESS-03 /reset 换新 id 是追加：旧记录仍在库，find 取最新', async () => {
    const dataRoot = makeTempRoot()
    const registry = new ProjectSessionRegistry(dataRoot)

    registry.save('p1', 'review:p1/t1', 'sess_v1')
    registry.save('p1', 'review:p1/t1', 'sess_v2')

    expect(registry.find('p1', 'review:p1/t1')).toBe('sess_v2')
    expect(registry.list('p1', 'review:p1/t1').map((r) => r.sessionId)).toEqual([
      'sess_v1',
      'sess_v2',
    ])

    const registry2 = new ProjectSessionRegistry(dataRoot)
    expect(registry2.find('p1', 'review:p1/t1')).toBe('sess_v2')
    registry2.closeAll()
    registry.closeAll()
  })

  it('router.restart 追加新 id 并断开旧句柄', async () => {
    const registry = new FakeRegistry()
    const { router, managers } = makeRouter({ registry })

    const first = await router.run(plannerReq)
    const restarted = await router.restart('p1', plannerReq.sessionKey)

    expect(restarted.sessionId).not.toBe(first.sessionId)
    expect(registry.history('p1', plannerReq.sessionKey)).toEqual([
      first.sessionId,
      restarted.sessionId,
    ])
    expect(managers.handles[0]?.disconnected).toBe(1)
  })

  it('restart 后首次 run 直接用新 id 建会话，不误判「会话丢失」', async () => {
    const registry = new FakeRegistry()
    const lost: string[] = []
    const { router, managers } = makeRouter({
      registry,
      onSessionLost: (_req, previous) => lost.push(previous),
    })

    const first = await router.run(plannerReq)
    const restarted = await router.restart('p1', plannerReq.sessionKey)
    const second = await router.run(plannerReq)

    expect(second.sessionId).toBe(restarted.sessionId)
    expect(second.sessionId).not.toBe(first.sessionId)
    expect(managers.created).toHaveLength(2)
    expect(managers.resumed).toEqual([])
    expect(lost).toEqual([])
  })
})
