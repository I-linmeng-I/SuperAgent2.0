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
  })
})
