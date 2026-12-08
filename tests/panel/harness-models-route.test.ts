/**
 * 面板 `/api/harness-models`（模型下拉现问 harness 的软件订阅）。
 *
 * 未注入数据源 → 501；harness 非法 → 400；harness 侧失败 → 502；成功原样透传。
 */

import { afterEach, describe, expect, it } from 'vitest'

import { startPanelServer, type PanelServer } from '../../src/panel/server.js'
import type { PanelDataSource, PanelHarnessModel } from '../../src/panel/types.js'
import type { HarnessKind } from '../../src/harness/types.js'

let server: PanelServer | undefined

afterEach(async () => {
  await server?.close()
  server = undefined
})

function sourceWith(
  readHarnessModels?: (harness: HarnessKind) => Promise<PanelHarnessModel[]>,
): PanelDataSource {
  return {
    listProjects: () => [],
    getChannelStates: () => [],
    onChannelStateChange: () => () => {},
    ...(readHarnessModels ? { readHarnessModels } : {}),
  }
}

describe('GET /api/harness-models', () => {
  it('注入数据源时按 harness 返回模型', async () => {
    server = await startPanelServer({
      source: sourceWith(async (harness) =>
        harness === 'copilot' ? [{ id: 'auto', name: 'Auto' }, { id: 'gpt-5' }] : [{ id: 'GLM-5.4' }],
      ),
      port: 0,
      heartbeatMs: 0,
      minPushIntervalMs: 10,
    })

    const res = await fetch(`${server.url}/api/harness-models?harness=copilot`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      ok: boolean
      harness: string
      models: PanelHarnessModel[]
    }
    expect(body.ok).toBe(true)
    expect(body.harness).toBe('copilot')
    expect(body.models.map((model) => model.id)).toEqual(['auto', 'gpt-5'])
  })

  it('codex 也走同一条路由（白名单一旦漏掉就被 400 拦死）', async () => {
    server = await startPanelServer({
      source: sourceWith(async (harness) =>
        harness === 'codex' ? [{ id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol' }] : [],
      ),
      port: 0,
      heartbeatMs: 0,
      minPushIntervalMs: 10,
    })

    const res = await fetch(`${server.url}/api/harness-models?harness=codex`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; harness: string; models: PanelHarnessModel[] }
    expect(body.ok).toBe(true)
    expect(body.harness).toBe('codex')
    expect(body.models.map((model) => model.id)).toEqual(['gpt-6.2-sol'])
  })

  it('未注入数据源 → 501', async () => {
    server = await startPanelServer({
      source: sourceWith(),
      port: 0,
      heartbeatMs: 0,
      minPushIntervalMs: 10,
    })

    const res = await fetch(`${server.url}/api/harness-models?harness=zcode`)
    expect(res.status).toBe(501)
    const body = (await res.json()) as { error: string }
    expect(body.error).toBe('harness_models_not_supported')
  })

  it('harness 非法 → 400', async () => {
    server = await startPanelServer({
      source: sourceWith(async () => []),
      port: 0,
      heartbeatMs: 0,
      minPushIntervalMs: 10,
    })

    const res = await fetch(`${server.url}/api/harness-models?harness=unknown`)
    expect(res.status).toBe(400)
    const body = (await res.json()) as { error: string }
    expect(body.error).toBe('invalid_harness')
  })

  it('harness 侧失败 → 502 且带原因', async () => {
    server = await startPanelServer({
      source: sourceWith(async () => {
        throw new Error('Not authenticated')
      }),
      port: 0,
      heartbeatMs: 0,
      minPushIntervalMs: 10,
    })

    const res = await fetch(`${server.url}/api/harness-models?harness=copilot`)
    expect(res.status).toBe(502)
    const body = (await res.json()) as { error: string; message: string }
    expect(body.error).toBe('harness_models_failed')
    expect(body.message).toBe('Not authenticated')
  })

  it('非 GET 方法 → 405', async () => {
    server = await startPanelServer({
      source: sourceWith(async () => []),
      port: 0,
      heartbeatMs: 0,
      minPushIntervalMs: 10,
    })

    const res = await fetch(`${server.url}/api/harness-models?harness=copilot`, { method: 'POST' })
    expect(res.status).toBe(405)
  })
})
