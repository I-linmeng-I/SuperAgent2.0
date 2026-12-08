/**
 * 本任务已发送消息台账（`data/projects/<pid>/<tid>/sent-messages.jsonl`）。
 *
 * 为什么需要它：飞书撤回必须按 `message_id` 调接口，而消息 id 只有发送成功后
 * 才拿得到；outbox 发完即删条目，事后无从取回。台账只记**发送成功**的消息，
 * 供 `/stop`（含 `/undo`、`/回退` 别名）按本棒时间窗撤回本轮产出。
 *
 * 边界：
 * - 只记带 `taskId` 的消息 —— 撤回按任务定位，项目级通知不属于任何一棒。
 * - 写台账失败不影响发送：一条已经发出的消息不能因为记账失败被 outbox 判成
 *   发送失败而重发（重复消息比少一条台账严重得多）。
 */

import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export interface SentMessageRecord {
  messageId: string
  /** 发送成功时间（毫秒时间戳） */
  at: number
  taskId: string
  topicId?: string
  /**
   * 出站来源键（`Notifier.sendText` 的 `sourceId`）。
   *
   * 撤回时用它排除本次指令自己的回执（回执也落在本轮时间窗内，但不该被撤掉）。
   */
  sourceId?: string
  format?: string
}

function isSentMessageRecord(value: unknown): value is SentMessageRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.messageId === 'string' &&
    record.messageId !== '' &&
    typeof record.at === 'number' &&
    Number.isFinite(record.at) &&
    typeof record.taskId === 'string' &&
    record.taskId !== ''
  )
}

export class SentMessageLog {
  /** 串行化写盘：并发发送时不互相覆盖 / 交错。 */
  private writeChain: Promise<void> = Promise.resolve()

  constructor(private readonly dataDir: string) {}

  filePath(projectId: string, taskId: string): string {
    return join(this.dataDir, 'projects', projectId, taskId, 'sent-messages.jsonl')
  }

  async record(projectId: string, record: SentMessageRecord): Promise<void> {
    const line = `${JSON.stringify(record)}\n`
    await this.serialized(async () => {
      const file = this.filePath(projectId, record.taskId)
      await mkdir(dirname(file), { recursive: true })
      await appendFile(file, line, 'utf8')
    })
  }

  async list(projectId: string, taskId: string): Promise<SentMessageRecord[]> {
    return this.read(projectId, taskId)
  }

  /** 移出台账（已撤回 / 不需要再撤的消息）；文件不存在视为已清空。 */
  async remove(
    projectId: string,
    taskId: string,
    messageIds: ReadonlySet<string>,
  ): Promise<void> {
    if (messageIds.size === 0) return
    await this.serialized(async () => {
      const records = await this.read(projectId, taskId)
      const kept = records.filter((record) => !messageIds.has(record.messageId))
      if (kept.length === records.length) return
      const file = this.filePath(projectId, taskId)
      if (kept.length === 0) {
        await rm(file, { force: true })
        return
      }
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
      await writeFile(tmp, kept.map((record) => JSON.stringify(record)).join('\n') + '\n', 'utf8')
      await rename(tmp, file)
    })
  }

  private async serialized(fn: () => Promise<void>): Promise<void> {
    const next = this.writeChain.then(fn, fn)
    this.writeChain = next.catch(() => {})
    return next
  }

  private async read(projectId: string, taskId: string): Promise<SentMessageRecord[]> {
    let content: string
    try {
      content = await readFile(this.filePath(projectId, taskId), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const records: SentMessageRecord[] = []
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      try {
        const parsed: unknown = JSON.parse(line)
        // 坏行跳过而不是整份台账作废：一行损坏不该让本轮消息永远撤不回来。
        if (isSentMessageRecord(parsed)) records.push(parsed)
      } catch {
        // 同上：坏行跳过
      }
    }
    return records
  }
}
