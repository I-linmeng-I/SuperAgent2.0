import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Outbox } from '../../src/lark/outbox.js'
import type { ChannelStatusHubPort } from '../../src/domain/ports.js'
import type { OutboundMessage } from '../../src/domain/message.js'
import { promises as fs } from 'fs'
import path from 'path'
import os from 'os'

/**
 * ② 队头阻塞：一条永远发不出去的消息（消息体被平台拒绝 / 机器人被踢出群）不该让
 * 后面所有消息永久卡死。超过 maxAttempts 次连续失败后移入死信，队列继续推进。
 */
describe('outbox dead letter', () => {
  let tmpDir: string
  let statusHub: ChannelStatusHubPort

  const wait = (ms = 40) => new Promise((r) => setTimeout(r, ms))

  const text = (content: string): OutboundMessage => ({
    projectId: 'proj',
    chatId: 'chat',
    format: 'text',
    content,
  })

  const readDead = async (outbox: Outbox): Promise<Array<Record<string, unknown>>> => {
    const raw = await fs.readFile(outbox.deadLetterPath, 'utf8')
    return raw
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as Record<string, unknown>)
  }

  const deadExists = async (outbox: Outbox): Promise<boolean> => {
    try {
      await fs.access(outbox.deadLetterPath)
      return true
    } catch {
      return false
    }
  }

  beforeEach(async () => {
    tmpDir = path.join(os.tmpdir(), `sa2-outbox-dead-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    await fs.mkdir(tmpDir, { recursive: true })
    statusHub = {
      getStatus: vi.fn(),
      getAllStatuses: vi.fn(),
      onStatusChange: vi.fn(),
      updateStatus: vi.fn(),
    }
  })

  it('moves a poison message to the dead-letter file and keeps draining the rest', async () => {
    const sent: OutboundMessage[] = []
    const sendFn = vi.fn().mockImplementation(async (msg: OutboundMessage) => {
      if (msg.content === 'poison') throw new Error('bad message')
      sent.push(msg)
    })
    const onDeadLetter = vi.fn()

    const outbox = new Outbox('proj', statusHub, sendFn, tmpDir, {
      maxAttempts: 3,
      onDeadLetter,
    })
    await outbox.init()
    await outbox.resume()

    const poison = text('poison')
    const good = text('good')
    await outbox.enqueue(poison)
    await wait()
    await outbox.enqueue(good)
    await wait()

    expect(outbox.isPaused).toBe(true)
    expect(sent).toEqual([])
    expect(await outbox.pendingCount()).toBe(2)
    expect(await deadExists(outbox)).toBe(false)

    await outbox.resume() // 第 2 次失败
    await wait()
    expect(await deadExists(outbox)).toBe(false)

    await outbox.resume() // 第 3 次失败 → 移入死信，队列继续
    await wait()

    expect(sent).toEqual([good])
    expect(await outbox.pendingCount()).toBe(0)
    // 毒消息被搬走之后队列不再暂停
    expect(outbox.isPaused).toBe(false)

    const dead = await readDead(outbox)
    expect(dead).toHaveLength(1)
    expect(dead[0]?.attempts).toBe(3)
    expect(dead[0]?.error).toBe('bad message')
    expect((dead[0]?.entry as { message: OutboundMessage }).message).toEqual(poison)
    expect(onDeadLetter).toHaveBeenCalledTimes(1)
    expect(onDeadLetter.mock.calls[0]?.[0]).toMatchObject({ projectId: 'proj', attempts: 3 })
  })

  it('restarts the failure count when attempts are spaced beyond the decay window', async () => {
    const sendFn = vi.fn().mockRejectedValue(new Error('offline'))
    const outbox = new Outbox('proj', statusHub, sendFn, tmpDir, {
      maxAttempts: 2,
      deadLetterDecayMs: 60,
    })
    await outbox.init()
    await outbox.resume()

    await outbox.enqueue(text('m1'))
    await wait()
    expect(await outbox.pendingCount()).toBe(1)

    // 超过衰减窗口 → 判定为「长时间断网」而不是毒消息，重新计数
    await new Promise((r) => setTimeout(r, 120))
    await outbox.resume()
    await wait()

    expect(await outbox.pendingCount()).toBe(1)
    expect(await deadExists(outbox)).toBe(false)
    expect(outbox.isPaused).toBe(true)
  })

  it('clears the failure count after a successful send', async () => {
    let fail = true
    const sent: OutboundMessage[] = []
    const sendFn = vi.fn().mockImplementation(async (msg: OutboundMessage) => {
      if (fail) throw new Error('flaky')
      sent.push(msg)
    })

    const outbox = new Outbox('proj', statusHub, sendFn, tmpDir, { maxAttempts: 3 })
    await outbox.init()
    await outbox.resume()

    const msg = text('m1')
    await outbox.enqueue(msg)
    await wait()
    await outbox.resume() // 第 2 次失败
    await wait()

    fail = false
    await outbox.resume()
    await wait()
    expect(sent).toEqual([msg])
    expect(await outbox.pendingCount()).toBe(0)

    // 计数已清零：新消息第一次失败时仍是 1/3，不会立刻进死信
    fail = true
    await outbox.enqueue(text('m2'))
    await wait()
    expect(await deadExists(outbox)).toBe(false)
    expect(await outbox.pendingCount()).toBe(1)
  })

  it('never dead-letters when maxAttempts is disabled', async () => {
    const sendFn = vi.fn().mockRejectedValue(new Error('always'))
    const outbox = new Outbox('proj', statusHub, sendFn, tmpDir, { maxAttempts: 0 })
    await outbox.init()
    await outbox.resume()

    await outbox.enqueue(text('m1'))
    await wait()
    for (let i = 0; i < 6; i += 1) {
      await outbox.resume()
      await wait(10)
    }

    expect(await deadExists(outbox)).toBe(false)
    expect(await outbox.pendingCount()).toBe(1)
    expect(outbox.isPaused).toBe(true)
  })
})
