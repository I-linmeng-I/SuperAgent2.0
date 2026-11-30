/**
 * `/api/pick-dir` 路由单测：能力探测、选择成功、取消、不可用、并发锁。
 *
 * 全部注入 `detectDirPicker` / `pickDirectory`，不弹真窗口。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { startPanelServer, type PanelServer } from '../../src/panel/server.js'
import type { PanelDataSource } from '../../src/panel/types.js'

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
    detectDirPicker?: () => { available: boolean; platform: 'macos' | 'windows' | 'linux' | 'other'; reason?: string }
    pickDirectory?: (options?: { initialDir?: string }) => Promise<
      { ok: true; path: string } | { ok: false; cancelled: true }
    >
  } = {},
) {
  server = await startPanelServer({
    source,
    port: 0,
    heartbeatMs: 0,
    minPushIntervalMs: 10,
    ...options,
  })
  return server
}

const AVAILABLE = { available: true, platform: 'macos' as const }

describe('GET /api/pick-dir（能力探测）', () => {
  it('可用时返回 available: true', async () => {
    const s = await boot({ detectDirPicker: () => AVAILABLE })
    const res = await fetch(`${s.url}/api/pick-dir`)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, available: true, platform: 'macos' })
  })

  it('不可用时返回 available: false 与原因', async () => {
    const s = await boot({
      detectDirPicker: () => ({ available: false, platform: 'linux', reason: '未找到 zenity' }),
    })
    const res = await fetch(`${s.url}/api/pick-dir`)
    const body = await res.json()
    expect(body.available).toBe(false)
    expect(body.reason).toBe('未找到 zenity')
  })
})

describe('POST /api/pick-dir（拉起对话框）', () => {
  it('选中目录时返回路径', async () => {
    const pickDirectory = vi.fn(async () => ({ ok: true as const, path: '/repo/chosen' }))
    const s = await boot({ detectDirPicker: () => AVAILABLE, pickDirectory })

    const res = await fetch(`${s.url}/api/pick-dir`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ initialDir: '/repo' }),
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, path: '/repo/chosen' })
    expect(pickDirectory).toHaveBeenCalledWith({ initialDir: '/repo' })
  })

  it('取消时返回 cancelled，不是错误', async () => {
    const s = await boot({
      detectDirPicker: () => AVAILABLE,
      pickDirectory: async () => ({ ok: false as const, cancelled: true as const }),
    })

    const res = await fetch(`${s.url}/api/pick-dir`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: false, cancelled: true })
  })

  it('空 initialDir 不传给实现', async () => {
    const pickDirectory = vi.fn(async () => ({ ok: false as const, cancelled: true as const }))
    const s = await boot({ detectDirPicker: () => AVAILABLE, pickDirectory })

    await fetch(`${s.url}/api/pick-dir`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ initialDir: '   ' }),
    })

    expect(pickDirectory).toHaveBeenCalledWith({})
  })

  it('平台不支持时返回 501，且不调用实现', async () => {
    const pickDirectory = vi.fn()
    const s = await boot({
      detectDirPicker: () => ({ available: false, platform: 'linux', reason: '未找到 zenity 或 kdialog' }),
      pickDirectory: pickDirectory as never,
    })

    const res = await fetch(`${s.url}/api/pick-dir`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })

    expect(res.status).toBe(501)
    const body = await res.json()
    expect(body.error).toBe('dir_picker_unavailable')
    expect(body.message).toContain('zenity')
    expect(pickDirectory).not.toHaveBeenCalled()
  })

  it('实现抛错时返回 500', async () => {
    const s = await boot({
      detectDirPicker: () => AVAILABLE,
      pickDirectory: async () => {
        throw new Error('spawn osascript ENOENT')
      },
    })

    const res = await fetch(`${s.url}/api/pick-dir`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })

    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.error).toBe('pick_failed')
    expect(body.message).toContain('ENOENT')
  })

  it('同时只允许一个窗口：并发请求返回 409', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const s = await boot({
      detectDirPicker: () => AVAILABLE,
      pickDirectory: async () => {
        await gate
        return { ok: true as const, path: '/repo/slow' }
      },
    })

    const first = fetch(`${s.url}/api/pick-dir`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    // 让第一个请求先进入 picking 状态
    await new Promise((resolve) => setTimeout(resolve, 30))

    const second = await fetch(`${s.url}/api/pick-dir`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(second.status).toBe(409)
    expect((await second.json()).error).toBe('picker_busy')

    release?.()
    expect(await (await first).json()).toEqual({ ok: true, path: '/repo/slow' })
  })

  it('不支持的 method 返回 405', async () => {
    const s = await boot({ detectDirPicker: () => AVAILABLE })
    const res = await fetch(`${s.url}/api/pick-dir`, { method: 'DELETE' })
    expect(res.status).toBe(405)
  })

  it('请求体不是对象时返回 400', async () => {
    const s = await boot({ detectDirPicker: () => AVAILABLE, pickDirectory: vi.fn() as never })
    const res = await fetch(`${s.url}/api/pick-dir`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '[]',
    })
    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('invalid_body')
  })
})
