import { afterEach, describe, expect, it } from 'vitest'
import type { ChannelStateSnapshot, ChannelStatusEvent } from '../../src/domain/channel-status.js'
import { startPanelServer, type PanelServer } from '../../src/panel/server.js'
import type { PanelDataSource } from '../../src/panel/types.js'

const NOW = 1_700_000_000_000

function state(projectId: string): ChannelStateSnapshot {
  return {
    appId: `app-${projectId}`,
    status: 'connected',
    health: 'ok',
    pendingOutboxCount: 0,
    reconnectAttempts: 0,
    updatedAt: NOW,
    projectId,
  }
}

/**
 * 只测路由契约，不真的重启进程：
 * `restartService` 用假的回调，验证「回 202 之后再动手」与重入保护。
 */
function harness(options: { restartService?: () => Promise<void> } = {}) {
  const source: PanelDataSource = {
    listProjects: () => [{ id: 'p1', name: 'P1', repoPath: '/repo/p1', baseBranch: 'main' }],
    getChannelStates: () => [state('p1')],
    onChannelStateChange: (_listener: (event: ChannelStatusEvent) => void) => () => {},
    ...(options.restartService ? { restartService: options.restartService } : {}),
  }
  return { source }
}

let server: PanelServer | undefined

afterEach(async () => {
  await server?.close()
  server = undefined
})

/** 等一个异步副作用落地（重启被 setTimeout(50) 推迟执行） */
async function flush(ms = 150): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

describe('panel/server 一键重启', () => {
  it('数据源没有 restartService 时返回 501', async () => {
    const h = harness()
    server = await startPanelServer({ source: h.source, port: 0, heartbeatMs: 0 })

    const res = await fetch(`${server.url}/api/restart`, { method: 'POST' })

    expect(res.status).toBe(501)
    const body = (await res.json()) as { error?: string }
    expect(body.error).toBe('restart_not_supported')
  })

  it('有 restartService 时先回 202，再调用回调', async () => {
    let calls = 0
    const h = harness({
      restartService: async () => {
        calls += 1
      },
    })
    server = await startPanelServer({ source: h.source, port: 0, heartbeatMs: 0 })

    const res = await fetch(`${server.url}/api/restart`, { method: 'POST' })

    expect(res.status).toBe(202)
    expect(await res.json()).toMatchObject({ ok: true, restarting: true })
    // 响应先出网，回调随后才跑
    expect(calls).toBe(0)
    await flush()
    expect(calls).toBe(1)
  })

  it('非 POST 返回 405，且不触发回调', async () => {
    let calls = 0
    const h = harness({
      restartService: async () => {
        calls += 1
      },
    })
    server = await startPanelServer({ source: h.source, port: 0, heartbeatMs: 0 })

    const res = await fetch(`${server.url}/api/restart`)

    expect(res.status).toBe(405)
    await flush()
    expect(calls).toBe(0)
  })

  it('重启进行中再次请求返回 409，只跑一次回调', async () => {
    let calls = 0
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const h = harness({
      restartService: async () => {
        calls += 1
        await gate
      },
    })
    server = await startPanelServer({ source: h.source, port: 0, heartbeatMs: 0 })

    const first = await fetch(`${server.url}/api/restart`, { method: 'POST' })
    expect(first.status).toBe(202)
    await flush()

    const second = await fetch(`${server.url}/api/restart`, { method: 'POST' })
    expect(second.status).toBe(409)
    const body = (await second.json()) as { error?: string }
    expect(body.error).toBe('restart_in_progress')

    release?.()
    await flush()
    expect(calls).toBe(1)
  })

  it('回调抛错不会拖垮面板：进程仍在，后续请求照常', async () => {
    const h = harness({
      restartService: async () => {
        throw new Error('start() 失败')
      },
    })
    server = await startPanelServer({ source: h.source, port: 0, heartbeatMs: 0 })

    const res = await fetch(`${server.url}/api/restart`, { method: 'POST' })
    expect(res.status).toBe(202)
    await flush()

    const state = await fetch(`${server.url}/api/state`)
    expect(state.status).toBe(200)
  })
})
