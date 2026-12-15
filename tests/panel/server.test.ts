import { afterEach, describe, expect, it } from 'vitest'
import type { ChannelStateSnapshot, ChannelStatusEvent } from '../../src/domain/channel-status.js'
import { startPanelServer, type PanelServer } from '../../src/panel/server.js'
import type { PanelDataSource, PanelMcpServer } from '../../src/panel/types.js'

const NOW = 1_700_000_000_000

function state(patch: Partial<ChannelStateSnapshot> & { projectId: string }): ChannelStateSnapshot {
  return {
    appId: `app-${patch.projectId}`,
    status: 'connected',
    health: 'ok',
    pendingOutboxCount: 0,
    reconnectAttempts: 0,
    updatedAt: NOW,
    ...patch,
  }
}

function harness(
  options: {
    reconnect?: (projectId: string) => Promise<void>
    clearChannelError?: (projectId: string) => void
    readMcpServers?: () => Promise<PanelMcpServer[]>
  } = {},
) {
  const listeners = new Set<(event: ChannelStatusEvent) => void>()
  let states = [state({ projectId: 'p1' })]

  const source: PanelDataSource = {
    listProjects: () => [{ id: 'p1', name: 'P1', repoPath: '/repo/p1', baseBranch: 'main' }],
    getChannelStates: () => states,
    onChannelStateChange: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    ...(options.reconnect ? { reconnect: options.reconnect } : {}),
    ...(options.clearChannelError ? { clearChannelError: options.clearChannelError } : {}),
    ...(options.readMcpServers ? { readMcpServers: options.readMcpServers } : {}),
  }

  return {
    source,
    emit(event: ChannelStatusEvent) {
      for (const listener of listeners) listener(event)
    },
    setStates(next: ChannelStateSnapshot[]) {
      states = next
    },
    listenerCount: () => listeners.size,
  }
}

let server: PanelServer | undefined

afterEach(async () => {
  await server?.close()
  server = undefined
})

describe('panel/server', () => {
  it('serves the page and static assets', async () => {
    const h = harness()
    server = await startPanelServer({ source: h.source, port: 0, heartbeatMs: 0, minPushIntervalMs: 10 })

    const page = await fetch(`${server.url}/`)
    expect(page.status).toBe(200)
    expect(page.headers.get('content-type')).toContain('text/html')
    expect(await page.text()).toContain('SuperAgent 观察面')

    const css = await fetch(`${server.url}/app.css`)
    expect(css.status).toBe(200)
    expect(await css.text()).toContain('--bg')

    const js = await fetch(`${server.url}/app.js`)
    expect(js.status).toBe(200)
    expect(await js.text()).toContain('EventSource')
  })

  it('/help 由指令注册表现算，观察面页保持只读', async () => {
    const h = harness()
    server = await startPanelServer({ source: h.source, port: 0, heartbeatMs: 0 })

    const help = await fetch(`${server.url}/help`)
    expect(help.status).toBe(200)
    expect(help.headers.get('content-type')).toContain('text/html')
    const helpHtml = await help.text()
    for (const name of ['/stop', '/undo', '/reset', '/reinit', '/status', '/help', '/perms', '/outbox', '/verbose', '/default']) {
      expect(helpHtml).toContain(name)
    }
    expect(helpHtml).toContain('id="help"')

    const home = await (await fetch(`${server.url}/`)).text()
    expect(home).toContain('<!--COMMANDS_HELP-->')
  })

  it('页面给静态资源打内容版本号，且与 /app.js 实际内容一致', async () => {
    const h = harness()
    server = await startPanelServer({ source: h.source, port: 0, heartbeatMs: 0, minPushIntervalMs: 10 })

    const html = await (await fetch(`${server.url}/`)).text()
    const matched = /app\.js\?v=([0-9a-z]+)"/
    const version = matched.exec(html)?.[1]
    expect(version).toBeTruthy()
    expect(html).toContain(`/app.css?v=${version}`)

    // 带 query 的静态资源仍能取到（路由按 pathname 匹配）
    const js = await fetch(`${server.url}/app.js?v=${version}`)
    expect(js.status).toBe(200)
    expect(await js.text()).toContain('watchAssetVersion')
  })

  it('思考强度下拉包含「不思考」（none）', async () => {
    const h = harness()
    server = await startPanelServer({ source: h.source, port: 0, heartbeatMs: 0, minPushIntervalMs: 10 })

    const js = await (await fetch(`${server.url}/app.js`)).text()
    expect(js).toContain("['none', 'none（不思考）']")
  })

  it('项目模型使用选择框，避免原生 datalist 弹层错位', async () => {
    const h = harness()
    server = await startPanelServer({ source: h.source, port: 0, heartbeatMs: 0, minPushIntervalMs: 10 })

    const js = await (await fetch(`${server.url}/app.js`)).text()
    expect(js).toContain('function setModelOptions(select, models, selected)')
    expect(js).not.toContain("el('datalist')")
  })

  it('returns a snapshot from /api/state', async () => {
    const h = harness()
    server = await startPanelServer({ source: h.source, port: 0, heartbeatMs: 0, minPushIntervalMs: 10 })

    const res = await fetch(`${server.url}/api/state`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      generatedAt: number
      projects: Array<{ id: string; channel?: { health: string } }>
      summary: { projects: number; ok: number }
    }
    expect(body.projects).toHaveLength(1)
    expect(body.projects[0]?.id).toBe('p1')
    expect(body.projects[0]?.channel?.health).toBe('ok')
    expect(body.summary.ok).toBe(1)
    expect(typeof body.generatedAt).toBe('number')
  })

  it('rejects non-GET and unknown routes', async () => {
    const h = harness()
    server = await startPanelServer({ source: h.source, port: 0, heartbeatMs: 0, minPushIntervalMs: 10 })

    const post = await fetch(`${server.url}/api/state`, { method: 'POST' })
    expect(post.status).toBe(405)
    expect(await post.json()).toEqual({ error: 'method_not_allowed' })

    const missing = await fetch(`${server.url}/nope`)
    expect(missing.status).toBe(404)
    expect(await missing.json()).toEqual({ error: 'not_found' })
  })

  it('pushes a fresh snapshot over SSE when status changes', async () => {
    const h = harness()
    server = await startPanelServer({ source: h.source, port: 0, heartbeatMs: 0, minPushIntervalMs: 10 })

    const ac = new AbortController()
    const res = await fetch(`${server.url}/api/events`, { signal: ac.signal })
    expect(res.headers.get('content-type')).toContain('text/event-stream')

    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    const readUntil = async (predicate: (text: string) => boolean): Promise<string> => {
      const deadline = Date.now() + 4000
      while (Date.now() < deadline) {
        if (predicate(buffer)) return buffer
        const chunk = await reader.read()
        if (chunk.done) break
        buffer += decoder.decode(chunk.value, { stream: true })
      }
      if (!predicate(buffer)) throw new Error(`SSE 超时，已收到：${buffer.slice(0, 400)}`)
      return buffer
    }

    await readUntil((text) => text.includes('event: snapshot'))
    expect(buffer).toContain('"p1"')
    expect(server.clientCount).toBe(1)

    h.setStates([state({ projectId: 'p1', status: 'reconnecting', health: 'degraded', pendingOutboxCount: 2 })])
    h.emit({
      type: 'status_changed',
      projectId: 'p1',
      previousStatus: 'connected',
      snapshot: state({ projectId: 'p1', status: 'reconnecting', health: 'degraded', pendingOutboxCount: 2 }),
      timestamp: NOW,
    })

    const afterEvent = await readUntil((text) => text.includes('"reconnecting"'))
    expect(afterEvent).toContain('"degraded"')
    expect(afterEvent).toContain('"pendingOutbox":2')

    ac.abort()

    // 断流后服务端应把该订阅者清掉，且不影响关停
    const deadline = Date.now() + 2000
    while (server.clientCount !== 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(server.clientCount).toBe(0)
  })

  it('unsubscribes from the source on close', async () => {
    const h = harness()
    const s = await startPanelServer({ source: h.source, port: 0, heartbeatMs: 0, minPushIntervalMs: 10 })
    expect(h.listenerCount()).toBe(1)
    await s.close()
    expect(h.listenerCount()).toBe(0)
    server = undefined
  })

  it('advertises reconnect capability in the snapshot', async () => {
    const plain = harness()
    server = await startPanelServer({ source: plain.source, port: 0, heartbeatMs: 0, minPushIntervalMs: 10 })
    const withoutReconnect = (await (await fetch(`${server.url}/api/state`)).json()) as {
      capabilities: { reconnect: boolean }
    }
    expect(withoutReconnect.capabilities.reconnect).toBe(false)
    await server.close()
    server = undefined

    const withReconnect = harness({ reconnect: async () => {} })
    server = await startPanelServer({ source: withReconnect.source, port: 0, heartbeatMs: 0, minPushIntervalMs: 10 })
    const enabled = (await (await fetch(`${server.url}/api/state`)).json()) as {
      capabilities: { reconnect: boolean }
    }
    expect(enabled.capabilities.reconnect).toBe(true)
  })

  it('triggers reconnect for a known project', async () => {
    const calls: string[] = []
    const h = harness({
      reconnect: async (projectId) => {
        calls.push(projectId)
      },
    })
    server = await startPanelServer({ source: h.source, port: 0, heartbeatMs: 0, minPushIntervalMs: 10 })

    const res = await fetch(`${server.url}/api/channels/p1/reconnect`, { method: 'POST' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, projectId: 'p1' })
    expect(calls).toEqual(['p1'])
  })

  it('accepts a channel that is not in the project list', async () => {
    const calls: string[] = []
    const h = harness({ reconnect: async (projectId) => void calls.push(projectId) })
    h.setStates([state({ projectId: 'p1' }), state({ projectId: 'orphan' })])
    server = await startPanelServer({ source: h.source, port: 0, heartbeatMs: 0, minPushIntervalMs: 10 })

    const res = await fetch(`${server.url}/api/channels/orphan/reconnect`, { method: 'POST' })
    expect(res.status).toBe(200)
    expect(calls).toEqual(['orphan'])
  })

  it('rejects unknown project, bad method and unsupported source', async () => {
    const h = harness({ reconnect: async () => {} })
    server = await startPanelServer({ source: h.source, port: 0, heartbeatMs: 0, minPushIntervalMs: 10 })

    const unknown = await fetch(`${server.url}/api/channels/nobody/reconnect`, { method: 'POST' })
    expect(unknown.status).toBe(404)
    expect(await unknown.json()).toEqual({ error: 'unknown_project', projectId: 'nobody' })

    const wrongMethod = await fetch(`${server.url}/api/channels/p1/reconnect`)
    expect(wrongMethod.status).toBe(405)

    await server.close()
    server = undefined

    const readOnly = harness()
    server = await startPanelServer({ source: readOnly.source, port: 0, heartbeatMs: 0, minPushIntervalMs: 10 })
    const unsupported = await fetch(`${server.url}/api/channels/p1/reconnect`, { method: 'POST' })
    expect(unsupported.status).toBe(501)
    expect(await unsupported.json()).toEqual({ error: 'reconnect_not_supported' })
  })

  it('surfaces reconnect failure as 500', async () => {
    const h = harness({
      reconnect: async () => {
        throw new Error('ws 句柄已失效')
      },
    })
    server = await startPanelServer({ source: h.source, port: 0, heartbeatMs: 0, minPushIntervalMs: 10 })

    const res = await fetch(`${server.url}/api/channels/p1/reconnect`, { method: 'POST' })
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({
      ok: false,
      projectId: 'p1',
      error: 'reconnect_failed',
      message: 'ws 句柄已失效',
    })
  })

  it('clears the channel error for a known project', async () => {
    const calls: string[] = []
    const h = harness({ clearChannelError: (projectId) => void calls.push(projectId) })
    server = await startPanelServer({ source: h.source, port: 0, heartbeatMs: 0, minPushIntervalMs: 10 })

    const res = await fetch(`${server.url}/api/channels/p1/clear-error`, { method: 'POST' })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, projectId: 'p1' })
    expect(calls).toEqual(['p1'])
  })

  it('rejects bad clear-error requests', async () => {
    const h = harness({ clearChannelError: () => {} })
    server = await startPanelServer({ source: h.source, port: 0, heartbeatMs: 0, minPushIntervalMs: 10 })

    const unknown = await fetch(`${server.url}/api/channels/nobody/clear-error`, { method: 'POST' })
    expect(unknown.status).toBe(404)

    const wrongMethod = await fetch(`${server.url}/api/channels/p1/clear-error`)
    expect(wrongMethod.status).toBe(405)

    await server.close()
    server = undefined

    const readOnly = harness()
    server = await startPanelServer({ source: readOnly.source, port: 0, heartbeatMs: 0, minPushIntervalMs: 10 })
    const unsupported = await fetch(`${server.url}/api/channels/p1/clear-error`, { method: 'POST' })
    expect(unsupported.status).toBe(501)
    expect(await unsupported.json()).toEqual({ ok: false, error: 'clear_error_not_supported' })
  })
})
