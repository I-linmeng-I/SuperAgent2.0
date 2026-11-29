import { promises as fs } from 'node:fs'
import path from 'node:path'

import { DEFAULT_LARK_CONFIG } from '../config/defaults.js'

/**
 * 入站事件去重表。
 *
 * 飞书的事件投递是 at-least-once：断线重连、进程重启后同一批事件可能再来一次。
 * 纯内存表在重启后清空，会导致重复建任务 / 重复派活，因此支持落盘。
 *
 * 设计取舍：
 * - `isDuplicate` 保持同步（入站路径直接调用），落盘为链式异步、失败只丢去重记录不抛错。
 * - 清理按 `sweepIntervalMs` 节流，避免每条事件都全表扫描（原实现是 O(n)/条）。
 * - 超出 `maxEntries` 时先删过期、再按到期时间删最旧的，防止 Map 无界增长。
 * - 文件为追加式 JSONL（`{"id","exp"}`），每积累 `compactThreshold` 条重写一次做压实。
 */
export interface DedupOptions {
  /** 持久化文件路径。不传 = 纯内存（重启后去重表丢失）。 */
  filePath?: string
  /** 内存条目上限。默认 50000。 */
  maxEntries?: number
  /** 定时清理最小间隔（毫秒）。默认 5000。 */
  sweepIntervalMs?: number
  /** 追加多少条后重写压实。默认 1000。 */
  compactThreshold?: number
}

interface PersistedSeen {
  id: string
  exp: number
}

export class Dedup {
  private readonly eventCache = new Map<string, number>()
  private readonly ttlMs: number
  private readonly filePath?: string
  private readonly maxEntries: number
  private readonly sweepIntervalMs: number
  private readonly compactThreshold: number
  private lastSweepAt = 0
  private appendedSinceCompact = 0
  private persistChain: Promise<void> = Promise.resolve()
  private loaded = false

  constructor(ttlMs: number = 60 * 60 * 1000, options: DedupOptions = {}) {
    this.ttlMs = ttlMs
    this.filePath = options.filePath
    this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_LARK_CONFIG.dedup.maxEntries)
    this.sweepIntervalMs = Math.max(0, options.sweepIntervalMs ?? DEFAULT_LARK_CONFIG.dedup.sweepIntervalMs)
    this.compactThreshold = Math.max(1, options.compactThreshold ?? DEFAULT_LARK_CONFIG.dedup.compactThreshold)
  }

  /** 从磁盘加载已见事件。幂等；未配置 `filePath` 时立即返回。 */
  async init(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    if (!this.filePath) return

    let content: string
    try {
      content = await fs.readFile(this.filePath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return
      throw err
    }

    const now = Date.now()
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      try {
        const parsed = JSON.parse(line) as Partial<PersistedSeen>
        if (typeof parsed.id !== 'string' || typeof parsed.exp !== 'number') continue
        if (parsed.exp > now) {
          this.eventCache.set(parsed.id, parsed.exp)
        }
      } catch {
        // 坏行忽略：去重表是软状态，不因此拒绝启动
      }
    }
    this.sweep(now)
    this.lastSweepAt = now
  }

  /**
   * 检查事件是否为重复事件。若是新事件则记录之并返回 false。
   */
  isDuplicate(eventId: string): boolean {
    const now = Date.now()
    const exp = this.eventCache.get(eventId)
    if (exp !== undefined && now < exp) {
      return true
    }
    const nextExp = now + this.ttlMs
    this.eventCache.set(eventId, nextExp)
    this.schedulePersist(eventId, nextExp)
    this.sweepIfDue(now)
    return false
  }

  /**
   * 检查是否为 Bot 自身发送的消息，防止自循环
   */
  isSelfMessage(senderId: string, botId: string): boolean {
    return senderId === botId
  }

  /** 等待所有待落盘写入完成（测试与优雅关闭用）。 */
  async flush(): Promise<void> {
    await this.persistChain
  }

  private sweepIfDue(now: number): void {
    if (this.sweepIntervalMs > 0 && now - this.lastSweepAt < this.sweepIntervalMs) {
      return
    }
    this.lastSweepAt = now
    this.sweep(now)
    if (this.appendedSinceCompact >= this.compactThreshold) {
      this.scheduleCompact()
    }
  }

  private sweep(now: number): void {
    for (const [id, exp] of this.eventCache.entries()) {
      if (now >= exp) {
        this.eventCache.delete(id)
      }
    }
    if (this.eventCache.size <= this.maxEntries) return

    // 超上限：按到期时间升序淘汰最旧的一批。
    const ordered = [...this.eventCache.entries()].sort((a, b) => a[1] - b[1])
    const overflow = this.eventCache.size - this.maxEntries
    for (let i = 0; i < overflow; i++) {
      const entry = ordered[i]
      if (!entry) break
      this.eventCache.delete(entry[0])
    }
  }

  private schedulePersist(id: string, exp: number): void {
    const filePath = this.filePath
    if (!filePath) return
    this.appendedSinceCompact += 1
    this.persistChain = this.persistChain
      .then(async () => {
        await fs.mkdir(path.dirname(filePath), { recursive: true })
        await fs.appendFile(filePath, `${JSON.stringify({ id, exp })}\n`, 'utf8')
      })
      .catch(() => {
        // 落盘失败只丢去重记录，绝不影响入站处理
      })
  }

  private scheduleCompact(): void {
    const filePath = this.filePath
    if (!filePath) return
    const snapshot = [...this.eventCache.entries()]
    this.appendedSinceCompact = 0
    this.persistChain = this.persistChain
      .then(async () => {
        await fs.mkdir(path.dirname(filePath), { recursive: true })
        const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
        const payload = snapshot.map(([id, exp]) => JSON.stringify({ id, exp })).join('\n')
        await fs.writeFile(tmpPath, payload === '' ? '' : `${payload}\n`, 'utf8')
        await fs.rename(tmpPath, filePath)
      })
      .catch(() => {
        // 压实失败不影响功能，下次再试
      })
  }
}
