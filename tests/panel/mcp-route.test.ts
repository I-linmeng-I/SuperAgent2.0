/**
 * 面板 `/api/mcp-servers`（设置页打开时向 harness 要一次清单）。
 *
 * 数据源没注入时返回 501（前端退化手填）；harness 侧失败返回 502 且不抛给页面。
 */

import { afterEach, describe, expect, it } from 'vitest'

import { startPanelServer, type PanelServer } from '../../src/panel/server.js'
import type { PanelDataSource } from '../../src/panel/types.js'

let server: PanelServer | undefined

afterEach(async () => {
  await server?.close()
  server = undefined
})

function sourceWith(readMcpServers?: () => Promise<never[]>): PanelDataSource {
  return {
    listProjects: () => [],
    getChannelStates: () => [],
    onChannelStateChange: () => () => {},
    ...(readMcpServers ? { readMcpServers } : {}),
  }
}

describe('GET /api/mcp-servers', () => {
  it('注入数据源时返回清单', async () => {
    server = await startPanelServer({
      source: sourceWith(async () => [
        { name: 'github', source: 'user', type: 'http', enabled: true },
        { name: 'unity', source: 'user', type: 'stdio', enabled: false },
      ] as never[]),
      port: 0,
      heartbeatMs: 0,
      minPushIntervalMs: 10,
    })

    const res = await fetch(`${server.url}/api/mcp-servers`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; servers: Array<{ name: string }> }
    expect(body.ok).toBe(true)
    expect(body.servers.map((s) => s.name)).toEqual(['github', 'unity'])
  })

  it('未注入数据源 → 501（前端退化手填）', async () => {
    server = await startPanelServer({
      source: sourceWith(),
      port: 0,
      heartbeatMs: 0,
      minPushIntervalMs: 10,
    })

    const res = await fetch(`${server.url}/api/mcp-servers`)
    expect(res.status).toBe(501)
    const body = (await res.json()) as { error: string; servers: unknown[] }
    expect(body.error).toBe('mcp_list_not_supported')
    expect(body.servers).toEqual([])
  })

  it('harness 侧失败 → 502 且带原因', async () => {
    server = await startPanelServer({
      source: sourceWith(async () => {
        throw new Error('runtime not started')
      }),
      port: 0,
      heartbeatMs: 0,
      minPushIntervalMs: 10,
    })

    const res = await fetch(`${server.url}/api/mcp-servers`)
    expect(res.status).toBe(502)
    const body = (await res.json()) as { error: string; message: string }
    expect(body.error).toBe('mcp_list_failed')
    expect(body.message).toBe('runtime not started')
  })

  it('非 GET 方法 → 405', async () => {
    server = await startPanelServer({
      source: sourceWith(async () => [] as never[]),
      port: 0,
      heartbeatMs: 0,
      minPushIntervalMs: 10,
    })

    const res = await fetch(`${server.url}/api/mcp-servers`, { method: 'POST' })
    expect(res.status).toBe(405)
  })
})
