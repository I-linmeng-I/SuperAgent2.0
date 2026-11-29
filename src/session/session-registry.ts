/**
 * 会话 id 持久化（docs/orchestration.md §3.4）。
 *
 * 存储路径：data/projects/<projectId>/sessions.db（表 `flow_sessions`）。
 *
 * 为什么不在 `raw_turn.db` 里放：`router`（`project:<pid>`）与 `memory`（`memory:<pid>`）
 * 是项目级会话，没有 taskId，也就没有任务库可写。
 * 为什么不用「由 sessionKey 确定性推导」：`/reset` 需要在同一 sessionKey 下换一条新会话，
 * 确定性 id 无法表达这件事。
 *
 * 边界：只做「sessionKey → 最新 sessionId」的读写与追加，不建会话、不发消息。
 */

import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function assertSafeSegment(value: string, label: string): void {
  if (!SAFE_PATH_SEGMENT_RE.test(value) || value.includes('..')) {
    throw new Error(`Invalid ${label} "${value}": path traversal or illegal characters rejected`)
  }
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS flow_sessions (
  session_key TEXT NOT NULL,
  ordinal     INTEGER NOT NULL,
  session_id  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (session_key, ordinal)
);

CREATE INDEX IF NOT EXISTS idx_flow_sessions_lookup
  ON flow_sessions(session_key, ordinal DESC);
`

export interface SessionRecord {
  sessionKey: string
  sessionId: string
  ordinal: number
  createdAt: string
}

/** 端口：编排层与 `harness/router` 之间的最小接触面 */
export interface SessionIdRegistry {
  /** 该 key 当前最新的一条会话；未建过返回 undefined */
  find(projectId: string, sessionKey: string): string | undefined
  /** 追加一条新会话（不覆盖旧记录），返回新 ordinal */
  save(projectId: string, sessionKey: string, sessionId: string): SessionRecord
  /** 该 key 的全部历史（按 ordinal 升序），供 `/status` 展示演进 */
  list(projectId: string, sessionKey: string): SessionRecord[]
}

interface SessionRow {
  session_key: string
  ordinal: number
  session_id: string
  created_at: string
}

function toRecord(row: SessionRow): SessionRecord {
  return {
    sessionKey: row.session_key,
    sessionId: row.session_id,
    ordinal: row.ordinal,
    createdAt: row.created_at,
  }
}

export class ProjectSessionRegistry implements SessionIdRegistry {
  private readonly dataDir: string
  private readonly dbs = new Map<string, DatabaseSync>()

  constructor(dataDir: string) {
    this.dataDir = dataDir
  }

  resolveDbPath(projectId: string): string {
    assertSafeSegment(projectId, 'projectId')
    return join(this.dataDir, 'projects', projectId, 'sessions.db')
  }

  private openDb(projectId: string): DatabaseSync {
    const dbPath = this.resolveDbPath(projectId)
    const cached = this.dbs.get(dbPath)
    if (cached) return cached

    mkdirSync(dirname(dbPath), { recursive: true })
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
      db.exec(SCHEMA_SQL)
    } catch (err) {
      try {
        db.close()
      } catch {
        // ignore close error
      }
      throw err
    }
    this.dbs.set(dbPath, db)
    return db
  }

  find(projectId: string, sessionKey: string): string | undefined {
    const db = this.openDb(projectId)
    const row = db
      .prepare(
        `SELECT session_key, ordinal, session_id, created_at
         FROM flow_sessions WHERE session_key = ?
         ORDER BY ordinal DESC LIMIT 1`,
      )
      .get(sessionKey) as SessionRow | undefined
    return row?.session_id
  }

  save(projectId: string, sessionKey: string, sessionId: string): SessionRecord {
    if (!sessionKey.trim()) throw new Error('sessionKey must be non-empty')
    if (!sessionId.trim()) throw new Error('sessionId must be non-empty')
    const db = this.openDb(projectId)
    const createdAt = new Date().toISOString()
    const next = db
      .prepare(`SELECT COALESCE(MAX(ordinal), 0) + 1 AS next FROM flow_sessions WHERE session_key = ?`)
      .get(sessionKey) as { next: number }
    const ordinal = Number(next.next)
    db.prepare(
      `INSERT INTO flow_sessions (session_key, ordinal, session_id, created_at)
       VALUES (?, ?, ?, ?)`,
    ).run(sessionKey, ordinal, sessionId, createdAt)
    return { sessionKey, sessionId, ordinal, createdAt }
  }

  list(projectId: string, sessionKey: string): SessionRecord[] {
    const db = this.openDb(projectId)
    const rows = db
      .prepare(
        `SELECT session_key, ordinal, session_id, created_at
         FROM flow_sessions WHERE session_key = ? ORDER BY ordinal ASC`,
      )
      .all(sessionKey) as unknown as SessionRow[]
    return rows.map(toRecord)
  }

  closeAll(): void {
    for (const db of this.dbs.values()) {
      db.close()
    }
    this.dbs.clear()
  }
}
