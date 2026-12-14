import { afterEach, describe, expect, it } from 'vitest'

import { PANEL_HTML, PANEL_JS } from '../../src/panel/assets.js'
import { startPanelServer, type PanelServer } from '../../src/panel/server.js'
import type { PanelDataSource } from '../../src/panel/types.js'
import type { PanelUpdateController, UpdateView } from '../../src/update/types.js'

const NOW = 1_700_000_000_000

function view(patch: Partial<UpdateView> = {}): UpdateView {
  return {
    configured: true,
    current: '0.12.13',
    latest: '0.13.0',
    available: true,
    phase: 'idle',
    received: 0,
    ...patch,
  }
}

function harness(update?: PanelUpdateController) {
  const source: PanelDataSource = {
    listProjects: () => [{ id: 'p1', name: 'P1', repoPath: '/repo/p1', baseBranch: 'main' }],
    getChannelStates: () => [
      {
        appId: 'app-p1',
        status: 'connected',
        health: 'ok',
        pendingOutboxCount: 0,
        reconnectAttempts: 0,
        updatedAt: NOW,
        projectId: 'p1',
      },
    ],
    onChannelStateChange: () => () => {},
    ...(update ? { update } : {}),
  }
  return source
}

let server: PanelServer | undefined

afterEach(async () => {
  await server?.close()
  server = undefined
})

describe('panel/update routes', () => {
  it('ships the update button and a syntactically valid panel script', () => {
    expect(PANEL_HTML).toContain('id="update"')
    // 按钮文案随状态变化（有新版本时才显示「更新并重启」），所以查脚本而不是初始 HTML
    expect(PANEL_JS).toContain('↑ 更新并重启')
    // 面板 JS 是一整段字符串：模拟的坏引号不会让编译失败，只有真正解析它才发现
    expect(() => new Function(PANEL_JS)).not.toThrow()
  })

  it('returns the current view', async () => {
    server = await startPanelServer({
      source: harness({ view: () => view(), check: async () => view(), start: async () => view(), pause: () => view() }),
      port: 0,
      heartbeatMs: 0,
    })
    const res = await fetch(`${server.url}/api/update`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; update: UpdateView }
    expect(body.ok).toBe(true)
    expect(body.update.latest).toBe('0.13.0')
  })

  it('drives check / start / pause and never mixes them up', async () => {
    const calls: string[] = []
    const controller: PanelUpdateController = {
      view: () => view(),
      check: async () => {
        calls.push('check')
        return view()
      },
      start: async () => {
        calls.push('start')
        return view({ phase: 'downloading' })
      },
      pause: () => {
        calls.push('pause')
        return view({ phase: 'paused' })
      },
    }
    server = await startPanelServer({ source: harness(controller), port: 0, heartbeatMs: 0 })

    const check = (await (await fetch(`${server.url}/api/update/check`, { method: 'POST' })).json()) as {
      update: UpdateView
    }
    expect(check.update.phase).toBe('idle')
    const start = (await (await fetch(`${server.url}/api/update/start`, { method: 'POST' })).json()) as {
      update: UpdateView
    }
    expect(start.update.phase).toBe('downloading')
    const pause = (await (await fetch(`${server.url}/api/update/pause`, { method: 'POST' })).json()) as {
      update: UpdateView
    }
    expect(pause.update.phase).toBe('paused')
    expect(calls).toEqual(['check', 'start', 'pause'])
  })

  it('rejects wrong methods and reports unsupported sources', async () => {
    server = await startPanelServer({
      source: harness({ view: () => view(), check: async () => view(), start: async () => view(), pause: () => view() }),
      port: 0,
      heartbeatMs: 0,
    })
    expect((await fetch(`${server.url}/api/update`, { method: 'POST' })).status).toBe(405)
    expect((await fetch(`${server.url}/api/update/start`)).status).toBe(405)

    await server.close()
    server = await startPanelServer({ source: harness(), port: 0, heartbeatMs: 0 })
    expect((await fetch(`${server.url}/api/update`)).status).toBe(501)
    expect((await fetch(`${server.url}/api/update/check`, { method: 'POST' })).status).toBe(501)
  })
})
