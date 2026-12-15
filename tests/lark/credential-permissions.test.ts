/**
 * 凭据级权限预检（`src/lark/client.ts` 的 `inspectCredentialsPermissions`）。
 *
 * 引导第二步靠它「刚填完 App ID / Secret、服务还没重启」时也能查出还缺哪些权限 /
 * 事件，从而只让用户补缺的那几项。这里用假 fetch 覆盖：缺项如实列出、全齐判通过、
 * 凭据错不抛只回原因。
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

import { checkBotCredentials, inspectCredentialsPermissions } from '../../src/lark/client.js'
import { REQUIRED_EVENTS, REQUIRED_SCOPES } from '../../src/lark/permissions.js'

function jsonResponse(body: unknown, ok = true): Response {
  return { ok, status: ok ? 200 : 500, json: async () => body } as unknown as Response
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('inspectCredentialsPermissions', () => {
  it('缺撤回消息权限与撤回事件时如实列出缺失项', async () => {
    const grantedScopes = REQUIRED_SCOPES.map((s) => s.scope).filter((s) => s !== 'im:message:recall')
    const events = REQUIRED_EVENTS.map((e) => e.event).filter((e) => e !== 'im.message.recalled_v1')
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('tenant_access_token')) return jsonResponse({ code: 0, tenant_access_token: 't' })
      if (url.includes('/app_versions')) {
        return jsonResponse({
          code: 0,
          data: { items: [{ status: 1, event_infos: events.map((e) => ({ event_type: e })) }] },
        })
      }
      if (url.includes('/applications?')) return jsonResponse({ code: 0, data: { items: [] } })
      if (/\/applications\/[^?]+\?/.test(url)) {
        return jsonResponse({ code: 0, data: { app: { scopes: grantedScopes.map((scope) => ({ scope })) } } })
      }
      throw new Error(`unexpected url ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await inspectCredentialsPermissions({ appId: 'cli_x', appSecret: 's' })
    expect(result.ok).toBe(false)
    expect(result.missingRequired.map((s) => s.scope)).toContain('im:message:recall')
    expect(result.missingEvents?.map((e) => e.event)).toContain('im.message.recalled_v1')
  })

  it('全部开通时判通过', async () => {
    const events = REQUIRED_EVENTS.map((e) => e.event)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('tenant_access_token')) return jsonResponse({ code: 0, tenant_access_token: 't' })
        if (url.includes('/app_versions')) {
          return jsonResponse({
            code: 0,
            data: { items: [{ status: 1, event_infos: events.map((e) => ({ event_type: e })) }] },
          })
        }
        if (url.includes('/applications?')) return jsonResponse({ code: 0, data: { items: [] } })
        if (/\/applications\/[^?]+\?/.test(url)) {
          return jsonResponse({
            code: 0,
            data: { app: { scopes: REQUIRED_SCOPES.map((s) => ({ scope: s.scope })) } },
          })
        }
        throw new Error(`unexpected url ${url}`)
      }),
    )

    const result = await inspectCredentialsPermissions({ appId: 'cli_x', appSecret: 's' })
    expect(result.ok).toBe(true)
    expect(result.missingRequired).toEqual([])
  })

  it('应用信息滞后时用最新版本的 scopes 补上：已开通不再误报缺失', async () => {
    const events = REQUIRED_EVENTS.map((e) => e.event)
    const appScopes = REQUIRED_SCOPES.map((s) => s.scope).filter((s) => s !== 'im:message:recall')
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('tenant_access_token')) return jsonResponse({ code: 0, tenant_access_token: 't' })
        if (url.includes('/app_versions')) {
          return jsonResponse({
            code: 0,
            data: {
              items: [
                {
                  status: 1,
                  event_infos: events.map((e) => ({ event_type: e })),
                },
                {
                  // 刚开通的权限还停在草稿版本里：并集要能拿到
                  status: 2,
                  scopes: [{ scope: 'im:message:recall' }],
                },
              ],
            },
          })
        }
        if (url.includes('/applications?')) return jsonResponse({ code: 0, data: { app_list: [] } })
        if (/\/applications\/[^?]+\?/.test(url)) {
          return jsonResponse({ code: 0, data: { app: { scopes: appScopes.map((scope) => ({ scope })) } } })
        }
        throw new Error(`unexpected url ${url}`)
      }),
    )

    const result = await inspectCredentialsPermissions({ appId: 'cli_x', appSecret: 's' })
    expect(result.missingRequired.map((s) => s.scope)).not.toContain('im:message:recall')
    expect(result.ok).toBe(true)
  })

  it('最新版本带回调订阅时按实际订阅判定（不再一律标未知）', async () => {
    const events = REQUIRED_EVENTS.map((e) => e.event)
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('tenant_access_token')) return jsonResponse({ code: 0, tenant_access_token: 't' })
        if (url.includes('/app_versions')) {
          return jsonResponse({
            code: 0,
            data: {
              items: [
                {
                  status: 1,
                  event_infos: events.map((e) => ({ event_type: e })),
                  callback_info: { subscribed_callbacks: ['card.action.trigger'] },
                },
              ],
            },
          })
        }
        if (url.includes('/applications?')) return jsonResponse({ code: 0, data: { app_list: [] } })
        if (/\/applications\/[^?]+\?/.test(url)) {
          return jsonResponse({
            code: 0,
            data: { app: { scopes: REQUIRED_SCOPES.map((s) => ({ scope: s.scope })) } },
          })
        }
        throw new Error(`unexpected url ${url}`)
      }),
    )

    const result = await inspectCredentialsPermissions({ appId: 'cli_x', appSecret: 's' })
    expect(result.callbacksChecked).toBe(true)
    expect(result.missingCallbacks).toEqual([])
    expect(result.ok).toBe(true)
  })

  it('卡片回调混在事件订阅里时也能识别为已订阅', async () => {
    const events = [...REQUIRED_EVENTS.map((e) => e.event), 'card.action.trigger']
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('tenant_access_token')) return jsonResponse({ code: 0, tenant_access_token: 't' })
        if (url.includes('/app_versions')) {
          return jsonResponse({
            code: 0,
            data: { items: [{ status: 1, event_infos: events.map((e) => ({ event_type: e })) }] },
          })
        }
        if (url.includes('/applications?')) return jsonResponse({ code: 0, data: { app_list: [] } })
        if (/\/applications\/[^?]+\?/.test(url)) {
          return jsonResponse({
            code: 0,
            data: { app: { scopes: REQUIRED_SCOPES.map((s) => ({ scope: s.scope })) } },
          })
        }
        throw new Error(`unexpected url ${url}`)
      }),
    )

    const result = await inspectCredentialsPermissions({ appId: 'cli_x', appSecret: 's' })
    expect(result.callbacksChecked).toBe(true)
    expect(result.missingCallbacks).toEqual([])
  })

  it('凭据错时只回 ok:false + 原因，不抛', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code: 99991, msg: 'bad app_secret' })))

    const result = await inspectCredentialsPermissions({ appId: 'cli_x', appSecret: 'bad' })
    expect(result.ok).toBe(false)
    expect(result.error).toContain('tenant_access_token')
  })
})

describe('checkBotCredentials', () => {
  it('优先用 bot/v3/info 的应用名', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('tenant_access_token')) return jsonResponse({ code: 0, tenant_access_token: 't' })
        if (url.includes('/bot/v3/info')) return jsonResponse({ code: 0, bot: { app_name: '我的机器人' } })
        throw new Error(`unexpected url ${url}`)
      }),
    )

    expect(await checkBotCredentials({ appId: 'cli_x', appSecret: 's' })).toEqual({
      appId: 'cli_x',
      name: '我的机器人',
    })
  })

  it('bot 接口拿不到名字时退回 application.get', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('tenant_access_token')) return jsonResponse({ code: 0, tenant_access_token: 't' })
        if (url.includes('/bot/v3/info')) return jsonResponse({ code: 999, msg: 'no bot ability' })
        if (/\/applications\/[^?]+\?/.test(url)) {
          return jsonResponse({ code: 0, data: { app: { app_name: '应用名' } } })
        }
        throw new Error(`unexpected url ${url}`)
      }),
    )

    expect((await checkBotCredentials({ appId: 'cli_x', appSecret: 's' })).name).toBe('应用名')
  })

  it('凭据错时抛错，由调用方归一成 ok:false', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ code: 99991, msg: 'bad app_secret' })))

    await expect(checkBotCredentials({ appId: 'cli_x', appSecret: 'bad' })).rejects.toThrow(
      /tenant_access_token/,
    )
  })
})
