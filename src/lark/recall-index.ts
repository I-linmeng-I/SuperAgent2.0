/**
 * 「用户消息 → 撤回语义」的内存索引。
 *
 * 飞书撤回事件（`im.message.recalled_v1`）只带 `message_id` / `chat_id`，既没有话题
 * 也没有任务，而撤回的业务语义完全依赖这两项：撤回话题内**最后一条**用户消息 =
 * 回滚（等同 `/stop`），撤回别的 = 不处理。所以入站时顺手登记，撤回时反查。
 *
 * 进程内 + TTL：撤回是秒级人肉行为，重启前十分钟的消息不会被想起来撤回；
 * 落盘只换来复杂度。
 */

/** 一条被登记的用户消息（不含 bot 自己的发送） */
export interface RecalledUserMessage {
  messageId: string
  projectId: string
  chatId: string
  /** 话题 id（`omt_…`）；话题外的顶层消息没有 */
  topicId?: string
  userId?: string
  senderName?: string
  /** 入站时间（毫秒），用于 TTL */
  at: number
}

const DEFAULT_TTL_MS = 30 * 60_000
const DEFAULT_MAX_ENTRIES = 5000

/** 「最后一条用户消息」的判定范围：有话题按话题，没话题按群 */
function threadKey(rec: { projectId: string; chatId: string; topicId?: string }): string {
  return `${rec.projectId}|${rec.topicId ?? `chat:${rec.chatId}`}`
}

export class RecallIndex {
  private readonly ttlMs: number
  private readonly maxEntries: number
  private readonly messages = new Map<string, RecalledUserMessage>()
  private readonly recalled = new Map<string, number>()
  /** threadKey → 该范围最后一条用户消息 id */
  private readonly lastByThread = new Map<string, string>()

  constructor(opts: { ttlMs?: number; maxEntries?: number } = {}) {
    this.ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS
    this.maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES
  }

  /** 登记一条已处理的用户消息（入站成功后在 lark 层调用） */
  note(rec: RecalledUserMessage): void {
    this.messages.set(rec.messageId, rec)
    this.lastByThread.set(threadKey(rec), rec.messageId)
    this.prune(rec.at)
  }

  /**
   * 这条消息是否已被撤回。
   *
   * 入站处理前用它丢弃「撤回事件先到」的消息：用户既然撤回了，就不该再建话题、
   * 建任务、跑工人。
   */
  isRecalled(messageId: string): boolean {
    return this.recalled.has(messageId)
  }

  /**
   * 处理一次撤回：登记「已撤回」并返回登记信息。
   *
   * 未登记的消息（bot 自己发的、超期的）也会记进已撤回表 —— 返回值里 `record`
   * 为空，调用方据此不做业务动作，但入站侧仍能靠 `isRecalled` 拦住它。
   *
   * `wasLast` 必须在**摘除前**算好：撤回最后一条后要清空该范围的指针，否则再撤回
   * 一条更早的消息会被当成「最后一条」，触发第二次回滚。
   */
  consume(messageId: string): { record: RecalledUserMessage; wasLast: boolean } | undefined {
    const now = Date.now()
    // 先清过期再读：过期的登记不该还能反查出话题与任务
    this.prune(now)
    this.recalled.set(messageId, now)
    const record = this.messages.get(messageId)
    if (!record) {
      return undefined
    }
    const key = threadKey(record)
    const wasLast = this.lastByThread.get(key) === messageId
    this.messages.delete(messageId)
    if (wasLast) this.lastByThread.delete(key)
    return { record, wasLast }
  }

  /** 任务已回滚，清掉该范围指针：一次撤回只该触发一次 `/stop` */
  clearThread(rec: { projectId: string; chatId: string; topicId?: string }): void {
    this.lastByThread.delete(threadKey(rec))
  }

  private prune(now: number): void {
    for (const [id, rec] of this.messages) {
      if (now - rec.at > this.ttlMs) this.messages.delete(id)
    }
    for (const [id, at] of this.recalled) {
      if (now - at > this.ttlMs) this.recalled.delete(id)
    }
    // Map 保持插入顺序，超上限从最老的开始丢
    while (this.messages.size > this.maxEntries) {
      const oldest = this.messages.keys().next().value
      if (oldest === undefined) break
      this.messages.delete(oldest)
    }
  }
}
