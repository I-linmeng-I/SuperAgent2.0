/**
 * 「被权限闸门挡下的建单意图」暂存。
 *
 * 权限不足时不建任务，但用户补完权限后点一下「重试」就该**接着原来的请求**开工，
 * 而不是让他把整段话再打一遍。卡片回调只能带小字段（`token`），原文体积不可控，
 * 因此落在 `data/projects/<pid>/pending-create.json`：
 *
 * - 与 `progress.json` 一样在 worktree **之外**，不进 git、不进「本轮修改」；
 * - 单文件、按 token 查找，最多保留 20 条（旧的自动丢弃）；
 * - 任何读失败都降级为「没有待建意图」（卡片会提示重新发消息），不抛错。
 *
 * 顺序由调用方保证：**先删 token 再建单** —— 同一张卡连点或两张旧卡同时被点，
 * 后到的那次只会拿到「已失效」，不会建出两个任务。
 */

import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'

import type { InboundMessage } from '../domain/message.js'

/** 一次被挡下的建单请求（足以原样重建 `InboundMessage` 与 `createTask` 参数） */
export interface PendingCreateIntent {
  token: string
  projectId: string
  chatId: string
  messageId: string
  topicId?: string
  userId: string
  senderName?: string
  text: string
  title: string
  bootstrap: boolean
  workflowOverride?: 'default'
  createdAt: number
}

export type PendingCreateDraft = Omit<PendingCreateIntent, 'token' | 'createdAt'>

export interface PendingCreateStore {
  create(draft: PendingCreateDraft): Promise<string>
  load(projectId: string, token: string): Promise<PendingCreateIntent | undefined>
  remove(projectId: string, token: string): Promise<void>
}

interface PendingCreateFile {
  intents: PendingCreateIntent[]
}

/** 文件上限：正常一次只会有个位数，留冗余只为挡住手改坏的文件 */
const MAX_INTENTS = 20

function isIntent(value: unknown): value is PendingCreateIntent {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return (
    typeof v['token'] === 'string' &&
    typeof v['projectId'] === 'string' &&
    typeof v['chatId'] === 'string' &&
    typeof v['messageId'] === 'string' &&
    typeof v['userId'] === 'string' &&
    typeof v['text'] === 'string' &&
    typeof v['title'] === 'string' &&
    typeof v['createdAt'] === 'number'
  )
}

async function readIntents(filePath: string): Promise<PendingCreateIntent[]> {
  try {
    const parsed = JSON.parse(await fs.readFile(filePath, 'utf8')) as Partial<PendingCreateFile>
    return Array.isArray(parsed.intents) ? parsed.intents.filter(isIntent) : []
  } catch {
    return []
  }
}

async function writeIntents(filePath: string, intents: PendingCreateIntent[]): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const body: PendingCreateFile = { intents }
  const tmp = `${filePath}.tmp`
  await fs.writeFile(tmp, JSON.stringify(body, null, 2), 'utf8')
  await fs.rename(tmp, filePath)
}

/** 生产实现：每个项目一个文件（`data/projects/<pid>/pending-create.json`） */
export function createPendingCreateStore(
  filePathFor: (projectId: string) => string,
): PendingCreateStore {
  return {
    async create(draft) {
      const filePath = filePathFor(draft.projectId)
      const token = randomUUID()
      const intents = await readIntents(filePath)
      intents.push({ ...draft, token, createdAt: Date.now() })
      // 只留最新的若干条；其余卡片点下去一律「已失效」，比堆废文件好
      intents.sort((a, b) => a.createdAt - b.createdAt)
      await writeIntents(filePath, intents.slice(-MAX_INTENTS))
      return token
    },

    async load(projectId, token) {
      const intents = await readIntents(filePathFor(projectId))
      return intents.find((intent) => intent.token === token)
    },

    async remove(projectId, token) {
      const filePath = filePathFor(projectId)
      const intents = await readIntents(filePath)
      const kept = intents.filter((intent) => intent.token !== token)
      if (kept.length === intents.length) return
      await writeIntents(filePath, kept)
    },
  }
}

/** 用暂存的意图重建入站消息（`createTask` 只读这几个字段） */
export function messageFromIntent(intent: PendingCreateIntent): InboundMessage {
  return {
    kind: 'message',
    projectId: intent.projectId,
    ...(intent.topicId ? { topicId: intent.topicId } : {}),
    isDefaultRoute: false,
    text: intent.text,
    attachments: [],
    userId: intent.userId,
    at: Date.now(),
    chatId: intent.chatId,
    messageId: intent.messageId,
    chatMode: intent.topicId ? 'topic' : 'group',
    mentionedBot: true,
    ...(intent.senderName ? { senderName: intent.senderName } : {}),
    deliveryMode: 'normal',
  }
}
