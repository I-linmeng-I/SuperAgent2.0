import { describe, it, expect, vi } from 'vitest'
import { PermissionInspector, REQUIRED_SCOPES, OPTIONAL_SCOPES } from '../../src/lark/permissions.js'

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
})
