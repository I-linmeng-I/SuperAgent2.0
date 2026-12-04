import { describe, it, expect, vi, beforeEach } from 'vitest'
import { StatusHub } from '../../src/lark/status-hub.js'

describe('status-hub', () => {
  let hub: StatusHub

  beforeEach(() => {
    hub = new StatusHub()
  })

  it('maintains status snapshot and fires events', () => {
    const listener = vi.fn()
    hub.onStatusChange(listener)

    hub.updateStatus('proj1', { status: 'starting', appId: 'app1' })
    
    expect(listener).toHaveBeenCalledTimes(1)
    const evt1 = listener.mock.calls[0][0]
    expect(evt1.type).toBe('status_changed')
    expect(evt1.projectId).toBe('proj1')
    expect(evt1.snapshot.status).toBe('starting')
    expect(evt1.snapshot.appId).toBe('app1')

    hub.updateStatus('proj1', { pendingOutboxCount: 5 })
    expect(listener).toHaveBeenCalledTimes(2)
    const evt2 = listener.mock.calls[1][0]
    expect(evt2.type).toBe('outbox_changed')
    expect(evt2.snapshot.pendingOutboxCount).toBe(5)
    
    const snapshot = hub.getStatus('proj1')
    expect(snapshot?.status).toBe('starting')
    expect(snapshot?.pendingOutboxCount).toBe(5)
  })

  it('fires permission alert event when permissions are not ok', () => {
    const listener = vi.fn()
    hub.onStatusChange(listener)

    hub.updateStatus('proj1', { 
      permissions: { 
        ok: false, 
        projectId: 'proj1',
        appId: 'app1',
        checkedAt: 0,
        grantedScopes: [],
        missingRequired: [{ scope: 'im:resource', description: 'test', required: true }],
        missingOptional: [],
        scopes: [{ scope: 'im:resource', description: 'test', required: true, granted: false }]
      } 
    })
    
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener.mock.calls[0][0].type).toBe('permission_alert')
  })

  it('lastError 传 null 可清除，传 undefined 不改', () => {
    hub.updateStatus('proj1', {
      status: 'error',
      lastError: { code: 'ws_handshake', message: 'handshake did not complete', at: 1 },
    })
    expect(hub.getStatus('proj1')?.lastError?.message).toBe('handshake did not complete')

    hub.updateStatus('proj1', { status: 'connected' })
    expect(hub.getStatus('proj1')?.lastError?.message).toBe('handshake did not complete')

    const listener = vi.fn()
    hub.onStatusChange(listener)
    hub.updateStatus('proj1', { lastError: null })
    expect(hub.getStatus('proj1')?.lastError).toBeUndefined()
    expect(listener).toHaveBeenCalledTimes(1)
  })
})
