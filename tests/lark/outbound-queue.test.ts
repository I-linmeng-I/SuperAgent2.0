import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Outbox } from '../../src/lark/outbox.js'
import type { ChannelStatusHubPort } from '../../src/domain/ports.js'
import type { OutboundMessage } from '../../src/domain/message.js'
import { promises as fs } from 'fs'
import path from 'path'
import os from 'os'

describe('outbox', () => {
  let tmpDir: string
  let statusHub: ChannelStatusHubPort

  beforeEach(async () => {
    tmpDir = path.join(os.tmpdir(), `sa2-outbox-test-${Date.now()}`)
    await fs.mkdir(tmpDir, { recursive: true })
    statusHub = {
      getStatus: vi.fn(),
      getAllStatuses: vi.fn(),
      onStatusChange: vi.fn(),
      updateStatus: vi.fn()
    }
  })

  it('enqueues messages and drains in FIFO order', async () => {
    const sent: OutboundMessage[] = []
    const sendFn = vi.fn().mockImplementation(async (msg) => {
      sent.push(msg)
    })

    const outbox = new Outbox('proj1', statusHub, sendFn, tmpDir)
    await outbox.init()
    await outbox.resume()

    const msg1: OutboundMessage = { projectId: 'proj1', chatId: 'chat1', format: 'text', content: 'm1' }
    const msg2: OutboundMessage = { projectId: 'proj1', chatId: 'chat1', format: 'text', content: 'm2' }

    await outbox.enqueue(msg1)
    await outbox.enqueue(msg2)
    
    await new Promise(r => setTimeout(r, 50))
    
    expect(sent).toEqual([msg1, msg2])
    expect(await outbox.pendingCount()).toBe(0)
  })

  it('pauses on send failure, caches in file, and resumes later', async () => {
    let fail = true
    const sent: OutboundMessage[] = []
    const sendFn = vi.fn().mockImplementation(async (msg) => {
      if (fail) throw new Error('Network error')
      sent.push(msg)
    })

    const outbox = new Outbox('proj2', statusHub, sendFn, tmpDir)
    await outbox.init()
    await outbox.resume()

    const msg1: OutboundMessage = { projectId: 'proj2', chatId: 'chat2', format: 'text', content: 'm1' }
    await outbox.enqueue(msg1)

    await new Promise(r => setTimeout(r, 50))
    expect(sent).toEqual([])
    expect(outbox.isPaused).toBe(true)
    expect(await outbox.pendingCount()).toBe(1)

    fail = false
    await outbox.resume()
    await new Promise(r => setTimeout(r, 50))
    expect(sent).toEqual([msg1])
    expect(await outbox.pendingCount()).toBe(0)
  })
})
