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
  /** 死信文件路径。默认 `<outbox>.dead.jsonl`。 */
  deadFilePath?: string
  /**
   * 同一条消息在 `deadLetterDecayMs` 窗口内连续失败多少次后移入死信。默认 5。
   *
   * 设为 `0` 或负数 = 关闭死信（恢复旧行为：一条毒消息永久卡住队头）。
   */
  maxAttempts?: number
  /**
   * 失败计数的衰减窗口（毫秒）。默认 5 分钟。
   *
   * 两次失败间隔超过这个窗口就**重新计数** —— 区分「同一条毒消息被反复重连秒失败」
   * 与「长时间断网」。后者不该被当成毒消息丢进死信：网络回来后它本来能发出去。
   */
  deadLetterDecayMs?: number
  /** 死信上报回调（建议接日志 / Web 面板）。 */
  onDeadLetter?: (info: OutboxDeadLetterInfo) => void
}

/** 一条被放弃的消息（供人工核实后重发或确认可丢）。 */
export interface OutboxDeadLetterInfo {
  projectId: string
  entry: OutboxEntry
  attempts: number
  error: string
}

const DEFAULT_MAX_ATTEMPTS = 5
const DEFAULT_DEAD_LETTER_DECAY_MS = 5 * 60_000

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
 * - **毒消息不阻断队列**：同一条消息在衰减窗口内连续失败 `maxAttempts` 次后移入
 *   `<outbox>.dead.jsonl` 死信文件，队列迁回下一条。否则一条永远发不出去的消息
 *   （机器人被踢出群、消息体被平台拒绝）会让**所有后续消息**永久卡在队头。
 * - **入队只追加（O(1)），整轮 drain 只重写一次**：避免每条消息全量重读重写（O(N²)）。
 */
export class Outbox {
  private seqCounter = 0
  private readonly outboxPath: string
  private readonly corruptPath: string
  private readonly deadPath: string
  private readonly onCorrupt?: OutboxOptions['onCorrupt']
  private readonly onDeadLetter?: OutboxOptions['onDeadLetter']
  private readonly maxAttempts: number
  private readonly deadLetterDecayMs: number
  private drainPromise: Promise<void> | null = null
  private paused = true
  private writeChain: Promise<void> = Promise.resolve()
  /** 文件内容的唯一内存视图；null = 尚未从磁盘加载。 */
  private cache: OutboxEntry[] | null = null
  /** 按条目 id 记的连续失败次数（键 = 条目 id，值 = 次数 + 最后一次失败时刻）。 */
  private readonly failures = new Map<string, { count: number; at: number }>()

  constructor(
    private readonly projectId: string,
    private readonly statusHub: ChannelStatusHubPort,
    private readonly sendFn: (msg: OutboundMessage) => Promise<void>,
    dataDir: string = 'data',
    options: OutboxOptions = {},
  ) {
    this.outboxPath = path.join(dataDir, 'projects', projectId, 'outbox.jsonl')
    this.corruptPath = options.corruptFilePath ?? `${this.outboxPath}.corrupt.jsonl`
    this.deadPath = options.deadFilePath ?? `${this.outboxPath}.dead.jsonl`
    this.onCorrupt = options.onCorrupt
    this.onDeadLetter = options.onDeadLetter
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
    this.deadLetterDecayMs = options.deadLetterDecayMs ?? DEFAULT_DEAD_LETTER_DECAY_MS
  }

  get filePath(): string {
    return this.outboxPath
  }

  /** 死信文件路径（人工核实后可整行搬回 `outbox.jsonl`）。 */
  get deadLetterPath(): string {
    return this.deadPath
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
            const message = err instanceof Error ? err.message : String(err)
            const attempts = this.noteFailure(head.id)
            if (this.maxAttempts > 0 && attempts >= this.maxAttempts) {
              // 毒消息：搬去死信，队列迁回下一条。**不 pause** —— 否则一条永远发不出去的
              // 消息会让后面的所有消息跟着一起卡死（队头阻塞）。
              const removed = await this.moveToDeadLetter(head, attempts, message)
              if (!removed) {
                // 无法从队列里移除（理论上不可达）：停手，避免死循环。
                this.paused = true
                break
              }
              this.statusHub.updateStatus(this.projectId, {
                status: 'error',
                lastError: {
                  message: `连续失败 ${attempts} 次，已移入死信：${message}`,
                  at: Date.now(),
                },
              })
              continue
            }
            this.paused = true
            this.statusHub.updateStatus(this.projectId, {
              status: 'error',
              lastError: {
                message:
                  this.maxAttempts > 0
                    ? `${message}（第 ${attempts}/${this.maxAttempts} 次，超过后移入死信）`
                    : message,
                at: Date.now(),
              },
            })
            break
          }

          this.failures.delete(head.id)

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

  /**
   * 记一次失败并返回该条目在衰减窗口内的连续失败次数。
   *
   * 两次失败间隔超过 `deadLetterDecayMs` 就重新计数：长时间断网（重连间隔大）
   * 不该被误判成毒消息 —— 网络回来后它本来就能发出去。
   */
  private noteFailure(id: string): number {
    const now = Date.now()
    const prev = this.failures.get(id)
    const count = prev && now - prev.at <= this.deadLetterDecayMs ? prev.count + 1 : 1
    this.failures.set(id, { count, at: now })
    return count
  }

  /** 把一条消息搬到死信文件并从队列（内存 + 磁盘）移除。返回是否真的移出了队列。 */
  private async moveToDeadLetter(
    entry: OutboxEntry,
    attempts: number,
    error: string,
  ): Promise<boolean> {
    this.failures.delete(entry.id)
    try {
      await fs.mkdir(path.dirname(this.deadPath), { recursive: true })
      const line = JSON.stringify({
        at: new Date().toISOString(),
        attempts,
        error,
        entry,
      })
      await fs.appendFile(this.deadPath, `${line}\n`, 'utf8')
    } catch {
      // 死信写不进去也要把条目移出队列，否则队头继续卡住 —— 磁盘问题不该变成阻塞。
    }
    let removed = false
    await this.serialized(async () => {
      const latest = await this.ensureLoaded()
      const idx = latest.findIndex((e) => e.id === entry.id)
      if (idx >= 0) {
        latest.splice(idx, 1)
        removed = true
      }
      this.statusHub.updateStatus(this.projectId, { pendingOutboxCount: latest.length })
    })
    try {
      this.onDeadLetter?.({ projectId: this.projectId, entry, attempts, error })
    } catch {
      // 上报回调抛错不能影响队列推进。
    }
    return removed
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
