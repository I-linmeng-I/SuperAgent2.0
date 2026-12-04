/**
 * `POST /api/open-path` 路由单测：只验 HTTP 语义（参数、能力位、失败码）。
 * 真正的系统调用在 `tests/panel/open-path.test.ts`。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

import { startPanelServer, type PanelServer } from '../../src/panel/server.js'
import type { OpenDirResult, PanelDataSource } from '../../src/panel/types.js'

let server: PanelServer | undefined

afterEach(async () => {
  await server?.close()
  server = undefined
})

function source(openPath?: (target: string) => Promise<OpenDirResult>): PanelDataSource {
  return {
    listProjects: () => [],
    getChannelStates: () => [],
    onChannelStateChange: () => () => {},
    ...(openPath ? { openPath } : {}),
  }
}

async function boot(ds: PanelDataSource): Promise<PanelServer> {
  server = await startPanelServer({ source: ds, port: 0, heartbeatMs: 0 })
  return server
}

function post(url: string, body: unknown): Promise<Response> {
  return fetch(`${url}/api/open-path`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

describe('POST /api/open-path', () => {
  it('OPEN-ROUTE-01 成功：把路径交给数据源', async () => {
    const openPath = vi.fn(async (): Promise<OpenDirResult> => ({ ok: true }))
    const s = await boot(source(openPath))

    const res = await post(s.url, { path: 'D:\\repo\\.worktrees\\p1\\t1' })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
    expect(openPath).toHaveBeenCalledWith('D:\\repo\\.worktrees\\p1\\t1')
  })

  it('OPEN-ROUTE-02 数据源拒绝时用 400 并带回原因', async () => {
    const s = await boot(source(async () => ({ ok: false, reason: '目录不存在' })))

    const res = await post(s.url, { path: '/nope' })

    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({
      ok: false,
      error: 'open_path_failed',
      message: '目录不存在',
    })
  })

  it('OPEN-ROUTE-03 未接入时 501（前端只显示纯文本路径）', async () => {
    const s = await boot(source())

    const res = await post(s.url, { path: '/tmp/wt' })

    expect(res.status).toBe(501)
  })

  it('OPEN-ROUTE-04 缺 path / 非对象请求体 400', async () => {
    const openPath = vi.fn(async (): Promise<OpenDirResult> => ({ ok: true }))
    const s = await boot(source(openPath))

    expect((await post(s.url, {})).status).toBe(400)
    expect((await post(s.url, '[]')).status).toBe(400)
    expect(openPath).not.toHaveBeenCalled()
  })

  it('OPEN-ROUTE-05 非 POST 返回 405', async () => {
    const s = await boot(source(async () => ({ ok: true })))
    const res = await fetch(`${s.url}/api/open-path`)
    expect(res.status).toBe(405)
  })
})
