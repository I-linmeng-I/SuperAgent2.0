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

/** 一条无法解析的磁盘行（旁路保存供人工恢复，不阻断队列）。 */
export interface OutboxCorruptLine {
  line: string
  error: string
}

export interface OutboxOptions {
  /** 坏行旁路文件路径。默认 `<outbox>.corrupt.jsonl`。 */
  corruptFilePath?: string
  /** 坏行上报回调（建议接日志 / Web 面板，不要接发送链路）。 */
  onCorrupt?: (info: { projectId: string; corrupt: OutboxCorruptLine[] }) => void
}

function isOutboxEntry(value: unknown): value is OutboxEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string' || record.id === '') return false
  if (typeof record.seq !== 'number' || !Number.isFinite(record.seq)) return false
  const message = record.message
  if (typeof message !== 'object' || message === null || Array.isArray(message)) return false
  return typeof (message as Record<string, unknown>).projectId === 'string'
}

/**
 * 持久化 FIFO 离线出站队列（data/projects/<projectId>/outbox.jsonl）。
 *
 * 规则：
 * - 任何出站消息先按递增 seq 落盘，再按序排空（drain）。
 * - 当 Bot 非 connected、处于暂停态或发送报错时，后续消息全部按序排队落盘，防止后发插队。
 * - 重启 SuperAgent 或断连恢复后调用 resume()/drain()，严格按 seq 逐条补发；中途再失败立即暂停并保留剩余条目。
 * - **磁盘坏行不阻断队列**：无法解析的行移入 `<outbox>.corrupt.jsonl` 旁路文件，
 *   剩余条目正常继续；否则一行损坏就会让该 Bot 的出站永久瘫痪。
 * - **入队只追加（O(1)），整轮 drain 只重写一次**：避免每条消息全量重读重写（O(N²)）。
 */
export class Outbox {
  private seqCounter = 0
  private readonly outboxPath: string
  private readonly corruptPath: string
  private readonly onCorrupt?: OutboxOptions['onCorrupt']
  private drainPromise: Promise<void> | null = null
  private paused = true
  private writeChain: Promise<void> = Promise.resolve()
  /** 文件内容的唯一内存视图；null = 尚未从磁盘加载。 */
  private cache: OutboxEntry[] | null = null

  constructor(
    private readonly projectId: string,
    private readonly statusHub: ChannelStatusHubPort,
    private readonly sendFn: (msg: OutboundMessage) => Promise<void>,
    dataDir: string = 'data',
    options: OutboxOptions = {},
  ) {
    this.outboxPath = path.join(dataDir, 'projects', projectId, 'outbox.jsonl')
    this.corruptPath = options.corruptFilePath ?? `${this.outboxPath}.corrupt.jsonl`
    this.onCorrupt = options.onCorrupt
  }

  get filePath(): string {
    return this.outboxPath
  }

  get isPaused(): boolean {
    return this.paused
  }

  async init(): Promise<number> {
    const entries = await this.ensureLoaded()
    const last = entries[entries.length - 1]
    if (last) {
      this.seqCounter = last.seq
    }
    this.statusHub.updateStatus(this.projectId, { pendingOutboxCount: entries.length })
    return entries.length
  }

  async pendingCount(): Promise<number> {
    const entries = await this.ensureLoaded()
    return entries.length
  }

  async enqueue(message: OutboundMessage): Promise<OutboxEntry> {
    let created!: OutboxEntry
    await this.serialized(async () => {
      const existing = await this.ensureLoaded()
      const last = existing[existing.length - 1]
      if (last && last.seq > this.seqCounter) {
        this.seqCounter = last.seq
      }
      this.seqCounter += 1
      created = {
        id: crypto.randomUUID(),
        seq: this.seqCounter,
        createdAt: Date.now(),
        message,
      }
      existing.push(created)
      // 入队只追加一行（O(1)），不再全量重写整个队列文件。
      await this.appendEntry(created)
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
          const entries = await this.ensureLoaded()
          const head = entries[0]
          if (!head) {
            this.statusHub.updateStatus(this.projectId, { pendingOutboxCount: 0 })
            break
          }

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
            // 按 id 定位而不是缓存位置：期间可能有新条目被追加。
            const latest = await this.ensureLoaded()
            const idx = latest.findIndex((e) => e.id === head.id)
            if (idx >= 0) latest.splice(idx, 1)
            this.statusHub.updateStatus(this.projectId, { pendingOutboxCount: latest.length })
          })
        }
      } finally {
        // 整轮 drain 只落盘一次（O(N) 而不是每条一次）。
        // 崩溃窗口内未刷盘的消息会在重启后重发（at-least-once），由业务侧幂等兼顾。
        try {
          const remaining = this.cache ?? []
          await this.serialized(() => this.writeEntriesAtomic(remaining))
        } catch {
          // 刷盘失败不阻塞已发出的消息；下次 enqueue / drain 会再次尝试。
        }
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

  private async ensureLoaded(): Promise<OutboxEntry[]> {
    if (this.cache) return this.cache
    const { entries, corrupt } = await this.readFileTolerant()
    this.cache = entries
    if (corrupt.length > 0) {
      // 先把坏行旁路保存，再把磁盘重写为只剩可解析条目：队列立即可用。
      await this.quarantineCorruptLines(corrupt)
      await this.writeEntriesAtomic(entries)
      this.onCorrupt?.({ projectId: this.projectId, corrupt })
    }
    return entries
  }

  private async appendEntry(entry: OutboxEntry): Promise<void> {
    await fs.mkdir(path.dirname(this.outboxPath), { recursive: true })
    await fs.appendFile(this.outboxPath, `${JSON.stringify(entry)}\n`, 'utf8')
  }

  private async quarantineCorruptLines(corrupt: OutboxCorruptLine[]): Promise<void> {
    await fs.mkdir(path.dirname(this.corruptPath), { recursive: true })
    const payload =
      corrupt
        .map((c) => JSON.stringify({ at: new Date().toISOString(), error: c.error, line: c.line }))
        .join('\n') + '\n'
    await fs.appendFile(this.corruptPath, payload, 'utf8')
  }

  private async readFileTolerant(): Promise<{
    entries: OutboxEntry[]
    corrupt: OutboxCorruptLine[]
  }> {
    let content: string
    try {
      content = await fs.readFile(this.outboxPath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { entries: [], corrupt: [] }
      }
      throw err
    }

    const entries: OutboxEntry[] = []
    const corrupt: OutboxCorruptLine[] = []
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      try {
        const parsed: unknown = JSON.parse(line)
        if (!isOutboxEntry(parsed)) {
          corrupt.push({ line, error: 'shape mismatch: not an OutboxEntry' })
          continue
        }
        entries.push(parsed)
      } catch (err) {
        corrupt.push({ line, error: err instanceof Error ? err.message : String(err) })
      }
    }
    // 按 seq 恢复发送顺序（兼外部编辑导致的乱序）。
    entries.sort((a, b) => a.seq - b.seq)
    return { entries, corrupt }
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
