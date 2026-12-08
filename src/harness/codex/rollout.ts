/**
 * Codex 本地 rollout JSONL 轮次解析与排除式截断（支持 `listRewindPoints` / `rewind` / `truncate`）。
 *
 * Codex 会话持久化在 `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<threadId>.jsonl`：
 * - 每轮以 `type: "event_msg"` + `payload.type: "task_started"`（含 `turn_id`）起头；
 * - 随后记录本轮的 `response_item (role: "user")`、助手回复、工具调用与 `task_complete`。
 *
 * 排除式回退到第 k 轮之前：
 * - k === 0：交由上层重建全新空 Thread（丢弃全部历史）；
 * - k > 0：截断 JSONL 到第 k 轮 `task_started` 行之前，并清理 `thread_history_*.sqlite` 中
 *   该 `thread_id` 的投影缓存行，确保下次 `resume` 从截断后的 JSONL 干净重放。
 */

import { randomBytes } from 'node:crypto'
import { readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export interface CodexRolloutTurn {
  eventId: string
  startLineIndex: number
  timestamp: string
  userMessage: string
}

export interface CodexRolloutTruncateResult {
  resetToFresh: boolean
  eventsRemoved: number
}

function extractUserTextFromResponseItem(payload: Record<string, unknown>): string | undefined {
  const content = payload.content
  if (typeof content === 'string') return content.trim() || undefined
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const rec = block as Record<string, unknown>
    if (typeof rec.text === 'string' && rec.text.trim()) {
      parts.push(rec.text.trim())
    }
  }
  const joined = parts.join('\n').trim()
  if (!joined) return undefined
  // 跳过 Codex 自动注入的上下文包装（AGENTS.md / environment_context）
  if (
    joined.startsWith('# AGENTS.md instructions') ||
    joined.startsWith('<environment_context>') ||
    joined.startsWith('<INSTRUCTIONS>')
  ) {
    return undefined
  }
  return joined
}

/**
 * 从 rollout JSONL 文本中解析出每个可回退轮次的起始行与用户消息。
 */
export function parseRolloutTurns(content: string): CodexRolloutTurn[] {
  const lines = content.split(/\r?\n/).filter((line) => line.trim() !== '')
  const turns: CodexRolloutTurn[] = []

  for (let i = 0; i < lines.length; i += 1) {
    let record: Record<string, unknown>
    try {
      record = JSON.parse(lines[i]!) as Record<string, unknown>
    } catch {
      continue
    }

    const type = typeof record.type === 'string' ? record.type : ''
    const payload =
      typeof record.payload === 'object' && record.payload !== null
        ? (record.payload as Record<string, unknown>)
        : undefined
    const timestamp =
      typeof record.timestamp === 'string' && record.timestamp
        ? record.timestamp
        : new Date().toISOString()

    if (type === 'event_msg' && payload?.type === 'task_started') {
      const turnId =
        typeof payload.turn_id === 'string' && payload.turn_id.trim()
          ? payload.turn_id.trim()
          : `rollout-turn-${turns.length + 1}`
      turns.push({
        eventId: turnId,
        startLineIndex: i,
        timestamp,
        userMessage: '',
      })
      continue
    }

    // 关联本轮真实用户消息
    if (turns.length > 0 && type === 'response_item' && payload?.type === 'message' && payload?.role === 'user') {
      const current = turns[turns.length - 1]!
      if (!current.userMessage) {
        const text = extractUserTextFromResponseItem(payload)
        if (text) current.userMessage = text
      }
    }
  }

  return turns
}

async function findRolloutInDir(dir: string, suffix: string): Promise<string | undefined> {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      const found = await findRolloutInDir(full, suffix)
      if (found) return found
    } else if (entry.name.endsWith(suffix)) {
      return full
    }
  }
  return undefined
}

/** 在 `$CODEX_HOME/sessions` 下查找指定 `sessionId` 对应的 rollout JSONL 文件。 */
export async function findCodexRolloutPath(
  codexHome: string,
  sessionId: string,
): Promise<string | undefined> {
  if (!sessionId.trim()) return undefined
  return findRolloutInDir(join(codexHome, 'sessions'), `-${sessionId}.jsonl`)
}

/** 读取指定会话的可回退轮次列表；文件不存在时返回 `undefined`。 */
export async function readCodexRolloutTurns(
  codexHome: string,
  sessionId: string,
): Promise<CodexRolloutTurn[] | undefined> {
  const rolloutPath = await findCodexRolloutPath(codexHome, sessionId)
  if (!rolloutPath) return undefined
  const content = await readFile(rolloutPath, 'utf8')
  return parseRolloutTurns(content)
}

/**
 * 清理 `$CODEX_HOME/thread_history_*.sqlite` 中指定 `thread_id` 的投影缓存行，
 * 防止截断 JSONL 后 `next_rollout_byte_offset` 大于文件长度导致投影错位。
 */
async function clearThreadHistoryProjection(codexHome: string, sessionId: string): Promise<void> {
  let entries
  try {
    entries = await readdir(codexHome, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isFile() || !/^thread_history.*\.sqlite$/i.test(entry.name)) continue
    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(join(codexHome, entry.name))
      for (const table of [
        'thread_turns',
        'thread_items',
        'thread_history_projection_state',
        'thread_realtime_items',
      ]) {
        try {
          db.prepare(`DELETE FROM ${table} WHERE thread_id = ?`).run(sessionId)
        } catch {
          // 不同 Codex 版本的表集合可能略有差异，缺表忽略
        }
      }
    } catch {
      // 投影库不可打开时不阻断 rollout 截断
    } finally {
      try {
        db?.close()
      } catch {
        // ignore
      }
    }
  }
}

/**
 * 把指定会话的 rollout JSONL 排除式截断到 `eventId`（`turn_id`）之前。
 *
 * 未找到 rollout 文件或目标 `eventId` 时返回 `undefined`。
 */
export async function truncateRolloutBeforeTurn(
  codexHome: string,
  sessionId: string,
  eventId: string,
): Promise<CodexRolloutTruncateResult | undefined> {
  const rolloutPath = await findCodexRolloutPath(codexHome, sessionId)
  if (!rolloutPath) return undefined

  const content = await readFile(rolloutPath, 'utf8')
  const lines = content.split(/\r?\n/).filter((line) => line.trim() !== '')
  const turns = parseRolloutTurns(content)
  const targetIdx = turns.findIndex((t) => t.eventId === eventId)
  if (targetIdx === -1) return undefined

  const target = turns[targetIdx]!
  const eventsRemoved = Math.max(0, lines.length - target.startLineIndex)

  if (targetIdx === 0) {
    return { resetToFresh: true, eventsRemoved }
  }

  const kept = lines.slice(0, target.startLineIndex)
  const nextContent = kept.length > 0 ? `${kept.join('\n')}\n` : ''
  const tempPath = `${rolloutPath}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(tempPath, nextContent, 'utf8')
  await rename(tempPath, rolloutPath)
  await clearThreadHistoryProjection(codexHome, sessionId)

  return { resetToFresh: false, eventsRemoved }
}
