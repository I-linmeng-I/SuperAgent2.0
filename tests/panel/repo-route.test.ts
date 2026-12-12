/**
 * `/api/repo-info` 与 `/api/repo-init` 路由单测。
 *
 * 注入假的 inspectRepo / initRepo：这里验的是 HTTP 语义（参数校验、409 单飞、
 * 失败用 400 而不是 500），真实 git 行为由 `tests/git/repo-inspect.test.ts` 覆盖。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { startPanelServer, type PanelServer } from '../../src/panel/server.js'
import type { PanelDataSource } from '../../src/panel/types.js'
import type { RepoInitResult, RepoInspection } from '../../src/git/index.js'

const source: PanelDataSource = {
  listProjects: () => [],
  getChannelStates: () => [],
  onChannelStateChange: () => () => {},
}

let server: PanelServer | undefined

afterEach(async () => {
  await server?.close()
  server = undefined
})

async function boot(
  options: {
    source?: PanelDataSource
    inspectRepo?: (target: string) => Promise<RepoInspection>
    initRepo?: (input: { path: string; baseBranch?: string }) => Promise<RepoInitResult>
  } = {},
): Promise<PanelServer> {
  server = await startPanelServer({
    port: 0,
    heartbeatMs: 0,
    minPushIntervalMs: 10,
    ...options,
    source: options.source ?? source,
  })
  return server
}

const INSPECTION: RepoInspection = {
  path: '/repo',
  exists: true,
  gitAvailable: true,
  isGit: true,
  isRoot: true,
  hasCommit: true,
  branches: ['main', 'dev'],
  defaultBranch: 'main',
}

describe('GET /api/repo-info', () => {
  it('返回探测结果', async () => {
    const inspectRepo = vi.fn(async () => INSPECTION)
    const s = await boot({ inspectRepo })
    const res = await fetch(`${s.url}/api/repo-info?path=${encodeURIComponent('/repo')}`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, repo: INSPECTION })
    expect(inspectRepo).toHaveBeenCalledWith('/repo')
  })

  it('文件夹已被别的项目占用时带上 occupiedBy（尾斜杠 / 大小写不算区别）', async () => {
    const occupied: PanelDataSource = {
      ...source,
      listProjects: () => [{ id: 'p1', name: '我的项目', repoPath: '/repo', baseBranch: 'main' }],
    }
    const s = await boot({ source: occupied, inspectRepo: async () => INSPECTION })
    const res = await fetch(`${s.url}/api/repo-info?path=${encodeURIComponent('/repo/')}`)
    expect(res.status).toBe(200)
    expect((await res.json()).repo.occupiedBy).toEqual({ id: 'p1', name: '我的项目' })
  })

  it('缺 path 返回 400，且不调用实现', async () => {
    const inspectRepo = vi.fn(async () => INSPECTION)
    const s = await boot({ inspectRepo })
    const res = await fetch(`${s.url}/api/repo-info`)
    expect(res.status).toBe(400)
    expect(inspectRepo).not.toHaveBeenCalled()
  })

  it('实现抛错返回 500', async () => {
    const s = await boot({
      inspectRepo: async () => {
        throw new Error('git 炸了')
      },
    })
    const res = await fetch(`${s.url}/api/repo-info?path=/repo`)
    expect(res.status).toBe(500)
    expect((await res.json()).message).toContain('git 炸了')
  })

  it('非 GET 返回 405', async () => {
    const s = await boot({ inspectRepo: async () => INSPECTION })
    const res = await fetch(`${s.url}/api/repo-info?path=/repo`, { method: 'POST' })
    expect(res.status).toBe(405)
  })
})

describe('POST /api/repo-init', () => {
  it('成功时返回初始化结果', async () => {
    const initRepo = vi.fn(async () => ({ ok: true, steps: ['git init'], inspection: INSPECTION }))
    const s = await boot({ initRepo })
    const res = await fetch(`${s.url}/api/repo-init`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/repo', baseBranch: 'main' }),
    })
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ok).toBe(true)
    expect(body.steps).toEqual(['git init'])
    expect(initRepo).toHaveBeenCalledWith({ path: '/repo', baseBranch: 'main' })
  })

  it('实现返回 ok:false 时用 400，且把 message 带回去', async () => {
    const s = await boot({
      initRepo: async () => ({ ok: false, steps: [], message: '该目录在另一个 git 仓库内' }),
    })
    const res = await fetch(`${s.url}/api/repo-init`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/repo' }),
    })
    expect(res.status).toBe(400)
    expect((await res.json()).message).toContain('另一个 git 仓库')
  })

  it('缺 path / 请求体不是对象返回 400', async () => {
    const s = await boot({ initRepo: async () => ({ ok: true, steps: [] }) })
    const missing = await fetch(`${s.url}/api/repo-init`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(missing.status).toBe(400)

    const array = await fetch(`${s.url}/api/repo-init`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '[]',
    })
    expect(array.status).toBe(400)
  })

  it('并发请求返回 409，只跑一次实现', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const initRepo = vi.fn(async () => {
      await gate
      return { ok: true as const, steps: [] }
    })
    const s = await boot({ initRepo })

    const first = fetch(`${s.url}/api/repo-init`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/repo' }),
    })
    await new Promise((resolve) => setTimeout(resolve, 30))
    const second = await fetch(`${s.url}/api/repo-init`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/repo' }),
    })
    expect(second.status).toBe(409)
    release?.()
    expect((await first).status).toBe(200)
    expect(initRepo).toHaveBeenCalledTimes(1)
  })

  it('非 POST 返回 405', async () => {
    const s = await boot({ initRepo: async () => ({ ok: true, steps: [] }) })
    const res = await fetch(`${s.url}/api/repo-init`)
    expect(res.status).toBe(405)
  })
})
