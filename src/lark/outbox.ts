import { promises as fs } from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import type { OutboundMessage } from '../domain/message.js'
import type { ChannelStatusHubPort } from '../domain/ports.js'

export interface OutboxEntry {
  id: string
  seq: number
  createdAt: number
  message: OutboundMessage
}

/**
 * 持久化 FIFO 离线出站队列（data/projects/<projectId>/outbox.jsonl）。
 *
 * 规则：
 * - 任何出站消息先按递增 seq 原子落盘，再按序排空（drain）。
 * - 当 Bot 非 connected、处于暂停态或发送报错时，后续消息全部按序排队落盘，防止后发插队。
 * - 重启 SuperAgent 或断连恢复后调用 resume()/drain()，严格按 seq 逐条补发；中途再失败立即暂停并保留剩余条目。
 */
export class Outbox {
  private seqCounter = 0
  private readonly outboxPath: string
  private drainPromise: Promise<void> | null = null
  private paused = true
  private writeChain: Promise<void> = Promise.resolve()

  constructor(
    private readonly projectId: string,
    private readonly statusHub: ChannelStatusHubPort,
    private readonly sendFn: (msg: OutboundMessage) => Promise<void>,
    dataDir: string = 'data',
  ) {
    this.outboxPath = path.join(dataDir, 'projects', projectId, 'outbox.jsonl')
  }

  get filePath(): string {
    return this.outboxPath
  }

  get isPaused(): boolean {
    return this.paused
  }

  async init(): Promise<number> {
    const entries = await this.readEntries()
    if (entries.length > 0) {
      const last = entries[entries.length - 1]
      if (last) {
        this.seqCounter = last.seq
      }
    }
    this.statusHub.updateStatus(this.projectId, { pendingOutboxCount: entries.length })
    return entries.length
  }

  async pendingCount(): Promise<number> {
    const entries = await this.readEntries()
    return entries.length
  }

  async enqueue(message: OutboundMessage): Promise<OutboxEntry> {
    let created!: OutboxEntry
    await this.serialized(async () => {
      const existing = await this.readEntries()
      if (existing.length > 0) {
        const last = existing[existing.length - 1]
        if (last && last.seq > this.seqCounter) {
          this.seqCounter = last.seq
        }
      }
      this.seqCounter += 1
      created = {
        id: crypto.randomUUID(),
        seq: this.seqCounter,
        createdAt: Date.now(),
        message,
      }
      existing.push(created)
      await this.writeEntriesAtomic(existing)
      this.statusHub.updateStatus(this.projectId, { pendingOutboxCount: existing.length })
    })

    if (!this.paused) {
      await this.drain()
    }
    return created
  }

  pause(): void {
    this.paused = true
  }

  async resume(): Promise<void> {
    this.paused = false
    await this.drain()
  }

  async drain(): Promise<void> {
    if (this.paused) return
    if (this.drainPromise) return this.drainPromise

    this.drainPromise = (async () => {
      try {
        while (!this.paused) {
          const entries = await this.readEntries()
          if (entries.length === 0) {
            this.statusHub.updateStatus(this.projectId, { pendingOutboxCount: 0 })
            break
          }

          const head = entries[0]
          if (!head) break

          try {
            await this.sendFn(head.message)
          } catch (err) {
            this.paused = true
            this.statusHub.updateStatus(this.projectId, {
              status: 'error',
              lastError: {
                message: err instanceof Error ? err.message : String(err),
                at: Date.now(),
              },
            })
            break
          }

          await this.serialized(async () => {
            const latest = await this.readEntries()
            const remaining = latest.filter((e) => e.id !== head.id)
            await this.writeEntriesAtomic(remaining)
            this.statusHub.updateStatus(this.projectId, { pendingOutboxCount: remaining.length })
          })
        }
      } finally {
        this.drainPromise = null
      }
    })()

    return this.drainPromise
  }

  private async serialized(fn: () => Promise<void>): Promise<void> {
    const next = this.writeChain.then(fn, fn)
    this.writeChain = next.catch(() => {})
    return next
  }

  private async readEntries(): Promise<OutboxEntry[]> {
    let content: string
    try {
      content = await fs.readFile(this.outboxPath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return []
      }
      throw err
    }

    const entries: OutboxEntry[] = []
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      entries.push(JSON.parse(line) as OutboxEntry)
    }
    return entries
  }

  private async writeEntriesAtomic(entries: OutboxEntry[]): Promise<void> {
    if (entries.length === 0) {
      try {
        await fs.unlink(this.outboxPath)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err
        }
      }
      return
    }
    await fs.mkdir(path.dirname(this.outboxPath), { recursive: true })
    const tmpPath = `${this.outboxPath}.${process.pid}.${Date.now()}.tmp`
    const payload = entries.map((e) => JSON.stringify(e)).join('\n') + '\n'
    await fs.writeFile(tmpPath, payload, 'utf8')
    await fs.rename(tmpPath, this.outboxPath)
  }
}
