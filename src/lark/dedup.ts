import type { InboundMessage } from '../domain/message.js'

export class Dedup {
  private readonly eventCache = new Map<string, number>()
  private readonly ttlMs: number

  constructor(ttlMs: number = 60 * 60 * 1000) {
    this.ttlMs = ttlMs
  }

  /**
   * 检查事件是否为重复事件。若是新事件则记录之并返回 false。
   */
  isDuplicate(eventId: string): boolean {
    const now = Date.now()
    const exp = this.eventCache.get(eventId)
    if (exp && now < exp) {
      return true
    }
    this.eventCache.set(eventId, now + this.ttlMs)
    this.sweep(now)
    return false
  }

  /**
   * 检查是否为 Bot 自身发送的消息，防止自循环
   */
  isSelfMessage(senderId: string, botId: string): boolean {
    return senderId === botId
  }

  private sweep(now: number): void {
    for (const [id, exp] of this.eventCache.entries()) {
      if (now >= exp) {
        this.eventCache.delete(id)
      }
    }
  }
}
