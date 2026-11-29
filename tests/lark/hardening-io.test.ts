/**
 * 连接层硬化用例（第二组）：出站队列坏行/批处理、去重持久化、附件并发与超时。
 *
 * 对应本轮修复的 L2 / L4 / L5 / L7。全部离线（临时目录，无网络）。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { OutboundMessage } from '../../src/domain/message.js'
import type { ChannelStatusHubPort } from '../../src/domain/ports.js'
import { AttachmentService, type PendingAttachmentInput } from '../../src/lark/attachments.js'
import { Dedup } from '../../src/lark/dedup.js'
import { Outbox, type OutboxCorruptLine } from '../../src/lark/outbox.js'

function makeStatusHub(): ChannelStatusHubPort {
  return {
    getStatus: vi.fn(),
    getAllStatuses: vi.fn(),
    onStatusChange: vi.fn(),
    updateStatus: vi.fn(),
  }
}

function text(content: string): OutboundMessage {
  return { projectId: 'p', chatId: 'c', format: 'text', content }
}

const tempDirs: string[] = []

beforeEach(async () => {
  tempDirs.push(await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-io-')))
})

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

async function newTempDir(): Promise<string> {
  const dir = tempDirs[tempDirs.length - 1]
  if (!dir) throw new Error('temp dir not prepared')
  return dir
}

describe('L2 出站队列坏行容错', () => {
  it('坏行被隔离到旁路文件，队列继续可用', async () => {
    const dataDir = await newTempDir()
    const outboxPath = path.join(dataDir, 'projects', 'p', 'outbox.jsonl')
    await fs.mkdir(path.dirname(outboxPath), { recursive: true })

    const good = { id: 'a', seq: 1, createdAt: 0, message: text('m1') }
    await fs.writeFile(
      outboxPath,
      `${JSON.stringify(good)}\n这不是 JSON\n{"id":"b","seq":2}\n`,
      'utf8',
    )

    const reports: OutboxCorruptLine[] = []
    const sent: OutboundMessage[] = []
    const outbox = new Outbox('p', makeStatusHub(), async (msg) => {
      sent.push(msg)
    }, dataDir, { onCorrupt: ({ corrupt }) => reports.push(...corrupt) })

    const pending = await outbox.init()
    expect(pending).toBe(1)
    expect(reports).toHaveLength(2)

    await outbox.resume()
    expect(sent).toEqual([text('m1')])
    expect(await outbox.pendingCount()).toBe(0)

    const sidecar = await fs.readFile(`${outboxPath}.corrupt.jsonl`, 'utf8')
    expect(sidecar).toContain('这不是 JSON')
    expect(sidecar).toContain('shape mismatch')

    // 原实现到这里会永久抛错；修复后仍能继续入队
    await outbox.enqueue(text('after'))
    expect(sent).toEqual([text('m1'), text('after')])
  })
})

describe('L4 出站队列批量路径', () => {
  it('积压 N 条按 seq 顺序全量发出且不丢', async () => {
    const dataDir = await newTempDir()
    const sent: OutboundMessage[] = []
    const outbox = new Outbox('p2', makeStatusHub(), async (msg) => {
      sent.push(msg)
    }, dataDir)
    await outbox.init()

    const total = 40
    for (let i = 0; i < total; i++) {
      await outbox.enqueue(text(`m${i}`))
    }
    expect(await outbox.pendingCount()).toBe(total)

    await outbox.resume()

    expect(sent.map((m) => m.content)).toEqual(
      Array.from({ length: total }, (_, i) => `m${i}`),
    )
    expect(await outbox.pendingCount()).toBe(0)
    // 全部发完后队列文件被清掉，不残留空文件
    await expect(
      fs.access(path.join(dataDir, 'projects', 'p2', 'outbox.jsonl')),
    ).rejects.toThrow()
  })
})

describe('L5 去重表持久化', () => {
  it('重启后仍能拦住同一事件', async () => {
    const dataDir = await newTempDir()
    const filePath = path.join(dataDir, 'dedup.jsonl')

    const first = new Dedup(60_000, { filePath })
    await first.init()
    expect(first.isDuplicate('evt-1')).toBe(false)
    await first.flush()

    const second = new Dedup(60_000, { filePath })
    await second.init()
    expect(second.isDuplicate('evt-1')).toBe(true)
    expect(second.isDuplicate('evt-2')).toBe(false)
  })

  it('TTL 过期后重新视为新事件', async () => {
    const dataDir = await newTempDir()
    const dedup = new Dedup(15, { sweepIntervalMs: 0 })
    await dedup.init()

    expect(dedup.isDuplicate('evt-x')).toBe(false)
    expect(dedup.isDuplicate('evt-x')).toBe(true)

    await new Promise((r) => setTimeout(r, 40))
    expect(dedup.isDuplicate('evt-x')).toBe(false)
    // 未配置 filePath 时不产生任何文件
    const entries = await fs.readdir(dataDir)
    expect(entries).toEqual([])
  })
})

describe('L7 附件下载并发与超时', () => {
  it('并发度受 downloadConcurrency 限制且确实并行', async () => {
    const dataDir = await newTempDir()
    const service = new AttachmentService(dataDir, {
      downloadConcurrency: 2,
      downloadTimeoutMs: 5000,
    })

    let inFlight = 0
    let maxInFlight = 0
    const makeItem = (i: number): PendingAttachmentInput => ({
      originalName: `f${i}.txt`,
      kind: 'file',
      source: 'direct',
      download: async () => {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise((r) => setTimeout(r, 15))
        inFlight -= 1
        return { buffer: Buffer.from(`payload-${i}`), contentType: 'text/plain' }
      },
    })

    const manifest = await service.processAttachments({
      projectId: 'p',
      messageId: 'om_parallel',
      items: [0, 1, 2, 3].map(makeItem),
    })

    expect(manifest.files.map((f) => f.originalName)).toEqual([
      'f0.txt',
      'f1.txt',
      'f2.txt',
      'f3.txt',
    ])
    expect(maxInFlight).toBe(2)
  })

  it('单个附件卡住时按超时失败，不永久挂起', async () => {
    const dataDir = await newTempDir()
    const service = new AttachmentService(dataDir, { downloadTimeoutMs: 25 })

    await expect(
      service.processAttachments({
        projectId: 'p',
        messageId: 'om_timeout',
        items: [
          {
            originalName: 'slow.bin',
            kind: 'file',
            source: 'direct',
            download: () => new Promise<never>(() => {}),
          },
        ],
      }),
    ).rejects.toThrow(/timed out/)
  })
})
