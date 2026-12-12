import { describe, it, expect, vi } from 'vitest'
import {
  OPTIONAL_SCOPES,
  PermissionInspector,
  REQUIRED_CALLBACKS,
  REQUIRED_EVENTS,
  REQUIRED_SCOPES,
} from '../../src/lark/permissions.js'
import { pickEvents } from '../../src/lark/client.js'

describe('permissions', () => {
  it('identifies missing scopes correctly', async () => {
    const fetcher = {
      fetchScopes: vi.fn().mockResolvedValue(['im:message:readonly', 'cardkit:card:read'])
    }
    const inspector = new PermissionInspector(fetcher)
    const res = await inspector.check('proj1', 'app1', 'secret')
    
    expect(res.ok).toBe(false)
    expect(res.missingRequired.length).toBeGreaterThan(0)
    expect(res.missingRequired.some(s => s.scope === 'im:message.group_msg')).toBe(true)
    expect(res.grantedScopes).toContain('im:message:readonly')
  })

  it('passes when all required scopes are granted', async () => {
    const fetcher = {
      fetchScopes: vi.fn().mockResolvedValue([
        ...REQUIRED_SCOPES.map(s => s.scope),
        'some_other_scope'
      ])
    }
    const inspector = new PermissionInspector(fetcher)
    const res = await inspector.check('proj1', 'app1', 'secret')
    
    expect(res.ok).toBe(true)
    expect(res.missingRequired.length).toBe(0)
  })

  it('handles fetch errors gracefully', async () => {
    const fetcher = {
      fetchScopes: vi.fn().mockRejectedValue(new Error('Network error'))
    }
    const inspector = new PermissionInspector(fetcher)
    const res = await inspector.check('proj1', 'app1', 'secret')
    
    expect(res.ok).toBe(false)
    expect(res.error).toBe('Network error')
    // 查询失败 = 状态未知，不伪造「全缺」
    expect(res.scopes).toEqual([])
  })

  it('一次列全：必检 + 可选的每一条都带 granted', async () => {
    const granted = new Set(['im:message:readonly', ...OPTIONAL_SCOPES.map((s) => s.scope)])
    const fetcher = { fetchScopes: vi.fn().mockResolvedValue([...granted]) }
    const inspector = new PermissionInspector(fetcher)
    const res = await inspector.check('proj1', 'app1', 'secret')

    expect(res.scopes).toHaveLength(REQUIRED_SCOPES.length + OPTIONAL_SCOPES.length)
    expect(res.scopes.find((s) => s.scope === 'im:message:readonly')?.granted).toBe(true)
    expect(res.scopes.find((s) => s.scope === 'im:message.group_msg')?.granted).toBe(false)
    // 每个必检项都能在列表里找到自己的状态，而不是只有「缺的」那一份
    for (const spec of REQUIRED_SCOPES) {
      expect(res.scopes.some((s) => s.scope === spec.scope && s.required)).toBe(true)
    }
  })

  it('缺事件/回调订阅时判定不通过，并分别列出缺失项', async () => {
    const fetcher = {
      fetchScopes: vi.fn().mockResolvedValue(REQUIRED_SCOPES.map((s) => s.scope)),
      fetchSubscriptions: vi.fn().mockResolvedValue({
        events: ['im.message.receive_v1'],
        callbacks: [],
        eventsChecked: true,
        callbacksChecked: true,
      }),
    }
    const inspector = new PermissionInspector(fetcher)
    const res = await inspector.check('proj1', 'app1', 'secret')

    expect(res.ok).toBe(false)
    expect(res.missingEvents?.map((e) => e.event)).toEqual(
      REQUIRED_EVENTS.map((e) => e.event).filter((e) => e !== 'im.message.receive_v1'),
    )
    expect(res.missingCallbacks?.map((e) => e.event)).toEqual(
      REQUIRED_CALLBACKS.map((e) => e.event),
    )
    expect(res.eventsChecked).toBe(true)
    expect(res.callbacksChecked).toBe(true)
  })

  it('订阅查询失败标为未知，不误判缺失', async () => {
    const fetcher = {
      fetchScopes: vi.fn().mockResolvedValue(REQUIRED_SCOPES.map((s) => s.scope)),
      fetchSubscriptions: vi.fn().mockRejectedValue(new Error('no admin scope')),
    }
    const inspector = new PermissionInspector(fetcher)
    const res = await inspector.check('proj1', 'app1', 'secret')

    expect(res.ok).toBe(true)
    expect(res.missingEvents).toEqual([])
    expect(res.missingCallbacks).toEqual([])
    expect(res.eventsChecked).toBe(false)
    expect(res.callbacksChecked).toBe(false)
    expect(res.subscriptionsError).toBe('no admin scope')
  })

  it('事件与回调全部订阅 = 通过', async () => {
    const fetcher = {
      fetchScopes: vi.fn().mockResolvedValue(REQUIRED_SCOPES.map((s) => s.scope)),
      fetchSubscriptions: vi.fn().mockResolvedValue({
        events: REQUIRED_EVENTS.map((e) => e.event),
        callbacks: REQUIRED_CALLBACKS.map((e) => e.event),
        eventsChecked: true,
        callbacksChecked: true,
      }),
    }
    const inspector = new PermissionInspector(fetcher)
    const res = await inspector.check('proj1', 'app1', 'secret')

    expect(res.ok).toBe(true)
    expect(res.missingEvents).toEqual([])
    expect(res.missingCallbacks).toEqual([])
  })

  // 版本接口的 `events` 是中文显示名（「接收消息」），标识只在 event_infos 里
  it('pickEvents 用 event_infos 的 event_type 而不是中文显示名', () => {
    const events = pickEvents(['接收消息', '机器人进群'], [
      { event_type: 'im.message.receive_v1' },
      { event_type: 'im.chat.member.bot.added_v1' },
    ])

    expect(events).toContain('im.message.receive_v1')
    expect(events).toContain('im.chat.member.bot.added_v1')
    expect(pickEvents(['接收消息'], undefined)).toEqual(['接收消息'])
    expect(pickEvents(undefined, undefined)).toEqual([])
  })

  it('已订阅但只给了中文显示名时不再误判缺失', async () => {
    const fetcher = {
      fetchScopes: vi.fn().mockResolvedValue(REQUIRED_SCOPES.map((s) => s.scope)),
      fetchSubscriptions: vi.fn().mockResolvedValue({
        events: pickEvents(['接收消息', '机器人进群', '消息被撤回'], [
          { event_type: 'im.message.receive_v1' },
          { event_type: 'im.chat.member.bot.added_v1' },
          { event_type: 'im.message.recalled_v1' },
        ]),
        callbacks: [],
        eventsChecked: true,
        callbacksChecked: false,
      }),
    }
    const inspector = new PermissionInspector(fetcher)
    const res = await inspector.check('proj1', 'app1', 'secret')

    expect(res.missingEvents).toEqual([])
    expect(res.ok).toBe(true)
  })
})
