/**
 * 任务原版会话与交接审计流水（docs/memory.md §6.2）。
 *
 * 存储路径：data/projects/<projectId>/<taskId>/raw_turn.db
 * 边界：只追加（append-only），永不压缩；不耦合飞书消息 ID。
 * 唯一例外是 `mergeIntoLastTurn`：工人轮在跑时用户插话，真实 harness（Copilot /
 * codex / zcode）的等价操作是「撤回上一句、把两句并成一句重来」，所以这里允许把
 * 插话追加进**最后一条用户轮次**的正文，而不是新增一条。理由见该方法注释。
 */

import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function assertSafeSegment(value: string, label: string): void {
  if (!SAFE_PATH_SEGMENT_RE.test(value) || value.includes('..')) {
    throw new Error(`Invalid ${label} "${value}": path traversal or illegal characters rejected`)
  }
}

export type SpeakerRole = 'user' | 'worker'
export type HandoffVerdict = 'PASS' | 'REJECT' | 'UNCERTAIN' | 'RESTART'

export interface RawTurnAttachment {
  hash: string
  filename: string
  mime: string
  size: number
  /** 落盘绝对路径（可选，兼容旧记录） */
  path?: string
}

export interface AppendRawTurnInput {
  sessionId: string
  speakerRole: SpeakerRole
  workerName?: string | null
  content: string
  attachments?: RawTurnAttachment[]
  createdAt?: string
}

export interface RawTurnRecord {
  turnSeq: number
  sessionId: string
  speakerRole: SpeakerRole
  workerName: string | null
  content: string
  attachments: RawTurnAttachment[]
  createdAt: string
}

export interface AppendHandoffLogInput {
  sessionId: string
  fromAgent?: string | null
  toAgent?: string | null
  verdict: HandoffVerdict
  action: string
  reason: string
  deviationPattern?: string | null
  gateResult?: Record<string, unknown> | null
  sourceTurnSeq?: number | null
  createdAt?: string
}

export interface HandoffLogRecord {
  handoffSeq: number
  sessionId: string
  fromAgent: string | null
  toAgent: string | null
  verdict: HandoffVerdict
  action: string
  reason: string
  deviationPattern: string | null
  gateResult: Record<string, unknown> | null
  sourceTurnSeq: number | null
  createdAt: string
}

/** 副作用种类闭集（docs/orchestration.md §11.4） */
export type EffectKind =
  | 'session'
  | 'send'
  | 'merge'
  | 'worktree-remove'
  | 'charter-write'
  | 'rewind-point'
  | 'snapshot'
  | 'nudge'
  | 'restate'
  | 'memory-update'

/** 一条幂等副作用登记 */
export interface EffectEntry {
  /** §11.4 规约算出的键，全局唯一（同一任务库内） */
  effectKey: string
  kind: EffectKind
  /** 可回放的上下文（sessionId、messageId、step 等） */
  payload: Record<string, unknown>
  createdAt?: string
}

/** 崩溃续跑扫描结果：该任务有 worker 产出、但尚无对应交接记录 */
export interface UnfinishedTask {
  taskId: string
  /** 尚未被审计的最后一轮 worker 产出轮次 */
  lastTurnSeq: number
}

const EFFECT_KIND_SET: ReadonlySet<string> = new Set<EffectKind>([
  'session',
  'send',
  'merge',
  'worktree-remove',
  'charter-write',
  'rewind-point',
  'snapshot',
  'nudge',
  'restate',
  'memory-update',
])

/** 供 memory/ 读通道使用的只读视图接口 */
export interface TranscriptReadPort {
  getTurn(projectId: string, taskId: string, turnSeq: number): RawTurnRecord | undefined
  listTurns(
    projectId: string,
    taskId: string,
    options?: { afterSeq?: number; limit?: number },
  ): RawTurnRecord[]
  getTurnWindow(
    projectId: string,
    taskId: string,
    centerSeq: number,
    radius?: number,
  ): RawTurnRecord[]
  hasTurn(projectId: string, taskId: string, turnSeq: number): boolean
}

const RAW_TURN_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS raw_turns (
  turn_seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id       TEXT NOT NULL,
  speaker_role     TEXT NOT NULL CHECK (speaker_role IN ('user', 'worker')),
  worker_name      TEXT,
  content          TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  created_at       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_raw_turns_session
  ON raw_turns(session_id, turn_seq);

CREATE TABLE IF NOT EXISTS handoff_logs (
  handoff_seq       INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id        TEXT NOT NULL,
  from_agent        TEXT,
  to_agent          TEXT,
  verdict           TEXT NOT NULL CHECK (verdict IN ('PASS', 'REJECT', 'UNCERTAIN', 'RESTART')),
  action            TEXT NOT NULL,
  reason            TEXT NOT NULL,
  deviation_pattern TEXT,
  gate_result_json  TEXT,
  source_turn_seq   INTEGER REFERENCES raw_turns(turn_seq),
  created_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_handoff_logs_session
  ON handoff_logs(session_id, handoff_seq);

CREATE TABLE IF NOT EXISTS flow_effects (
  effect_key   TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_flow_effects_kind
  ON flow_effects(kind, effect_key);
`

interface RawTurnRow {
  turn_seq: number
  session_id: string
  speaker_role: SpeakerRole
  worker_name: string | null
  content: string
  attachments_json: string
  created_at: string
}

interface HandoffLogRow {
  handoff_seq: number
  session_id: string
  from_agent: string | null
  to_agent: string | null
  verdict: HandoffVerdict
  action: string
  reason: string
  deviation_pattern: string | null
  gate_result_json: string | null
  source_turn_seq: number | null
  created_at: string
}

function toRawTurnRecord(row: RawTurnRow): RawTurnRecord {
  let attachments: RawTurnAttachment[] = []
  try {
    const parsed: unknown = JSON.parse(row.attachments_json)
    if (Array.isArray(parsed)) {
      attachments = parsed as RawTurnAttachment[]
    }
  } catch {
    attachments = []
  }
  return {
    turnSeq: row.turn_seq,
    sessionId: row.session_id,
    speakerRole: row.speaker_role,
    workerName: row.worker_name,
    content: row.content,
    attachments,
    createdAt: row.created_at,
  }
}

function toHandoffLogRecord(row: HandoffLogRow): HandoffLogRecord {
  let gateResult: Record<string, unknown> | null = null
  if (row.gate_result_json) {
    try {
      const parsed: unknown = JSON.parse(row.gate_result_json)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        gateResult = parsed as Record<string, unknown>
      }
    } catch {
      gateResult = null
    }
  }
  return {
    handoffSeq: row.handoff_seq,
    sessionId: row.session_id,
    fromAgent: row.from_agent,
    toAgent: row.to_agent,
    verdict: row.verdict,
    action: row.action,
    reason: row.reason,
    deviationPattern: row.deviation_pattern,
    gateResult,
    sourceTurnSeq: row.source_turn_seq,
    createdAt: row.created_at,
  }
}

export class TaskTranscriptStore implements TranscriptReadPort {
  private readonly dataDir: string
  private readonly dbs = new Map<string, DatabaseSync>()

  constructor(dataDir: string) {
    this.dataDir = dataDir
  }

  resolveDbPath(projectId: string, taskId: string): string {
    assertSafeSegment(projectId, 'projectId')
    assertSafeSegment(taskId, 'taskId')
    return join(this.dataDir, 'projects', projectId, taskId, 'raw_turn.db')
  }

  private openDb(projectId: string, taskId: string): DatabaseSync {
    const dbPath = this.resolveDbPath(projectId, taskId)
    const cached = this.dbs.get(dbPath)
    if (cached) return cached

    mkdirSync(dirname(dbPath), { recursive: true })
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
      db.exec(RAW_TURN_SCHEMA_SQL)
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

  private openExistingDb(projectId: string, taskId: string): DatabaseSync | undefined {
    const dbPath = this.resolveDbPath(projectId, taskId)
    const cached = this.dbs.get(dbPath)
    if (cached) return cached
    if (!existsSync(dbPath)) return undefined
    return this.openDb(projectId, taskId)
  }

  appendTurn(projectId: string, taskId: string, input: AppendRawTurnInput): RawTurnRecord {
    const db = this.openDb(projectId, taskId)
    const createdAt = input.createdAt ?? new Date().toISOString()
    const workerName = input.speakerRole === 'worker' ? (input.workerName ?? null) : null
    const attachments = input.attachments ?? []

    const stmt = db.prepare(
      `INSERT INTO raw_turns (session_id, speaker_role, worker_name, content, attachments_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    const res = stmt.run(
      input.sessionId,
      input.speakerRole,
      workerName,
      input.content,
      JSON.stringify(attachments),
      createdAt,
    )

    return {
      turnSeq: Number(res.lastInsertRowid),
      sessionId: input.sessionId,
      speakerRole: input.speakerRole,
      workerName,
      content: input.content,
      attachments,
      createdAt,
    }
  }

  appendHandoffLog(
    projectId: string,
    taskId: string,
    input: AppendHandoffLogInput,
  ): HandoffLogRecord {
    const db = this.openDb(projectId, taskId)
    const createdAt = input.createdAt ?? new Date().toISOString()
    const gateJson = input.gateResult ? JSON.stringify(input.gateResult) : null

    const stmt = db.prepare(
      `INSERT INTO handoff_logs (
         session_id, from_agent, to_agent, verdict, action, reason,
         deviation_pattern, gate_result_json, source_turn_seq, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    const res = stmt.run(
      input.sessionId,
      input.fromAgent ?? null,
      input.toAgent ?? null,
      input.verdict,
      input.action,
      input.reason,
      input.deviationPattern ?? null,
      gateJson,
      input.sourceTurnSeq ?? null,
      createdAt,
    )

    return {
      handoffSeq: Number(res.lastInsertRowid),
      sessionId: input.sessionId,
      fromAgent: input.fromAgent ?? null,
      toAgent: input.toAgent ?? null,
      verdict: input.verdict,
      action: input.action,
      reason: input.reason,
      deviationPattern: input.deviationPattern ?? null,
      gateResult: input.gateResult ?? null,
      sourceTurnSeq: input.sourceTurnSeq ?? null,
      createdAt,
    }
  }

  /** 最新一轮（供 `flows/` 构造合法的 L1 sourceRef） */
  lastTurn(projectId: string, taskId: string): RawTurnRecord | undefined {
    const db = this.openExistingDb(projectId, taskId)
    if (!db) return undefined
    const row = db
      .prepare(
        `SELECT turn_seq, session_id, speaker_role, worker_name, content, attachments_json, created_at
         FROM raw_turns ORDER BY turn_seq DESC LIMIT 1`,
      )
      .get() as RawTurnRow | undefined
    return row ? toRawTurnRecord(row) : undefined
  }

  /**
   * 最新一条**工人**轮次。
   *
   * 为什么不能用 `lastTurn`：用户回话现在也会落 `raw_turns`，`/stop` 要拿本棒起点的
   * `turn_seq` 重算 `rewind-point` 的 effectKey，取到用户轮就会算错、回退失效。
   */
  lastWorkerTurn(projectId: string, taskId: string): RawTurnRecord | undefined {
    const db = this.openExistingDb(projectId, taskId)
    if (!db) return undefined
    const row = db
      .prepare(
        `SELECT turn_seq, session_id, speaker_role, worker_name, content, attachments_json, created_at
         FROM raw_turns WHERE speaker_role = 'worker' ORDER BY turn_seq DESC LIMIT 1`,
      )
      .get() as RawTurnRow | undefined
    return row ? toRawTurnRecord(row) : undefined
  }

  /**
   * 把一句话并进**最后一条用户轮次**（`append-only` 的唯一例外）。
   *
   * 场景：工人轮在跑时用户插话。编排层已经回退掉在飞的那一轮（会话 + 文件），
   * 所以被打断那一轮对工人而言从未发生；真实 harness 里用户此时看到的是
   * 「原话 + 插话」合成一条重新提交，这里落库也必须同形，否则 `raw_turns` 会记出
   * 一条「工人还没回话就又来了第二条用户轮次」的假时间线。
   *
   * 最后一条不是用户轮次（并发下已被工人轮占位）时返回 `undefined`，由调用方
   * 退化回「新增一条」，绝不改写工人轮次的原文。
   */
  mergeIntoLastTurn(
    projectId: string,
    taskId: string,
    text: string,
  ): RawTurnRecord | undefined {
    const db = this.openExistingDb(projectId, taskId)
    if (!db) return undefined
    const last = this.lastTurn(projectId, taskId)
    if (!last || last.speakerRole !== 'user') return undefined
    const content = `${last.content}\n\n${text}`
    db.prepare(`UPDATE raw_turns SET content = ? WHERE turn_seq = ?`).run(content, last.turnSeq)
    return { ...last, content }
  }

  /** 交给 `flows/` 的端口名；与 `appendHandoffLog` 同一实现 */
  appendHandoff(
    projectId: string,
    taskId: string,
    input: AppendHandoffLogInput,
  ): HandoffLogRecord {
    return this.appendHandoffLog(projectId, taskId, input)
  }

  getTurn(projectId: string, taskId: string, turnSeq: number): RawTurnRecord | undefined {
    const db = this.openExistingDb(projectId, taskId)
    if (!db) return undefined
    const row = db
      .prepare(
        `SELECT turn_seq, session_id, speaker_role, worker_name, content, attachments_json, created_at
         FROM raw_turns WHERE turn_seq = ?`,
      )
      .get(turnSeq) as RawTurnRow | undefined
    return row ? toRawTurnRecord(row) : undefined
  }

  hasTurn(projectId: string, taskId: string, turnSeq: number): boolean {
    const db = this.openExistingDb(projectId, taskId)
    if (!db) return false
    const row = db
      .prepare(`SELECT 1 AS ok FROM raw_turns WHERE turn_seq = ?`)
      .get(turnSeq) as { ok: number } | undefined
    return row !== undefined
  }

  listTurns(
    projectId: string,
    taskId: string,
    options?: { afterSeq?: number; limit?: number },
  ): RawTurnRecord[] {
    const db = this.openExistingDb(projectId, taskId)
    if (!db) return []
    const afterSeq = options?.afterSeq ?? 0
    if (options?.limit !== undefined) {
      const rows = db
        .prepare(
          `SELECT turn_seq, session_id, speaker_role, worker_name, content, attachments_json, created_at
           FROM raw_turns WHERE turn_seq > ? ORDER BY turn_seq ASC LIMIT ?`,
        )
        .all(afterSeq, options.limit) as unknown as RawTurnRow[]
      return rows.map(toRawTurnRecord)
    }
    const rows = db
      .prepare(
        `SELECT turn_seq, session_id, speaker_role, worker_name, content, attachments_json, created_at
         FROM raw_turns WHERE turn_seq > ? ORDER BY turn_seq ASC`,
      )
      .all(afterSeq) as unknown as RawTurnRow[]
    return rows.map(toRawTurnRecord)
  }

  getTurnWindow(
    projectId: string,
    taskId: string,
    centerSeq: number,
    radius = 2,
  ): RawTurnRecord[] {
    const db = this.openExistingDb(projectId, taskId)
    if (!db) return []
    const minSeq = Math.max(1, centerSeq - Math.max(0, radius))
    const maxSeq = centerSeq + Math.max(0, radius)
    const rows = db
      .prepare(
        `SELECT turn_seq, session_id, speaker_role, worker_name, content, attachments_json, created_at
         FROM raw_turns WHERE turn_seq BETWEEN ? AND ? ORDER BY turn_seq ASC`,
      )
      .all(minSeq, maxSeq) as unknown as RawTurnRow[]
    return rows.map(toRawTurnRecord)
  }

  /**
   * 最新一条交接流水（`/status` 用：判断「有 handoff 无播报」的断点）。
   *
   * 与 `lastTurn` 同口径：库不存在返回 undefined，不建库。
   */
  lastHandoff(projectId: string, taskId: string): HandoffLogRecord | undefined {
    const db = this.openExistingDb(projectId, taskId)
    if (!db) return undefined
    const row = db
      .prepare(
        `SELECT handoff_seq, session_id, from_agent, to_agent, verdict, action, reason,
                deviation_pattern, gate_result_json, source_turn_seq, created_at
         FROM handoff_logs ORDER BY handoff_seq DESC LIMIT 1`,
      )
      .get() as HandoffLogRow | undefined
    return row ? toHandoffLogRecord(row) : undefined
  }

  listHandoffLogs(projectId: string, taskId: string): HandoffLogRecord[] {
    const db = this.openExistingDb(projectId, taskId)
    if (!db) return []
    const rows = db
      .prepare(
        `SELECT handoff_seq, session_id, from_agent, to_agent, verdict, action, reason,
                deviation_pattern, gate_result_json, source_turn_seq, created_at
         FROM handoff_logs ORDER BY handoff_seq ASC`,
      )
      .all() as unknown as HandoffLogRow[]
    return rows.map(toHandoffLogRecord)
  }

  /**
   * 幂等副作用登记：同一 `effectKey` 第二次返回 `duplicate`，调用方据此跳过副作用。
   *
   * `kind` 非法时抛错（闭集见 `EffectKind`）—— 拼错的 kind 会让崩溃续跑的判定失效。
   */
  recordEffect(
    projectId: string,
    taskId: string,
    entry: EffectEntry,
  ): 'applied' | 'duplicate' {
    if (!EFFECT_KIND_SET.has(entry.kind)) {
      throw new Error(`Invalid effect kind "${entry.kind}"`)
    }
    const db = this.openDb(projectId, taskId)
    const createdAt = entry.createdAt ?? new Date().toISOString()
    const res = db
      .prepare(
        `INSERT OR IGNORE INTO flow_effects (effect_key, kind, payload_json, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(entry.effectKey, entry.kind, JSON.stringify(entry.payload), createdAt)
    return res.changes === 1 ? 'applied' : 'duplicate'
  }

  /** 读取一条副作用登记（不存在返回 undefined） */
  getEffect(
    projectId: string,
    taskId: string,
    effectKey: string,
  ): { kind: EffectKind; payload: Record<string, unknown>; createdAt: string } | undefined {
    const db = this.openExistingDb(projectId, taskId)
    if (!db) return undefined
    const row = db
      .prepare(`SELECT kind, payload_json, created_at FROM flow_effects WHERE effect_key = ?`)
      .get(effectKey) as
      | { kind: EffectKind; payload_json: string; created_at: string }
      | undefined
    if (!row) return undefined
    let payload: Record<string, unknown> = {}
    try {
      const parsed: unknown = JSON.parse(row.payload_json)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>
      }
    } catch {
      payload = {}
    }
    return { kind: row.kind, payload, createdAt: row.created_at }
  }

  /**
   * 崩溃续跑扫描：有 worker 产出、但尚无对应 `handoff_logs` 的任务。
   *
   * 只看 `source_turn_seq` 指向该轮的交接收据；任务目录不存在或无 `raw_turn.db` 时跳过。
   * 不建库（只读）：扫到不存在的项目返回空数组。
   */
  listUnfinishedTasks(projectId: string): UnfinishedTask[] {
    assertSafeSegment(projectId, 'projectId')
    const projectDir = join(this.dataDir, 'projects', projectId)
    if (!existsSync(projectDir)) return []

    const out: UnfinishedTask[] = []
    for (const dirent of readdirSync(projectDir, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue
      const taskId = dirent.name
      if (!SAFE_PATH_SEGMENT_RE.test(taskId) || taskId.includes('..')) continue
      const db = this.openExistingDb(projectId, taskId)
      if (!db) continue
      const row = db
        .prepare(
          `SELECT MAX(t.turn_seq) AS seq
           FROM raw_turns t
           WHERE t.speaker_role = 'worker'
             AND NOT EXISTS (
               SELECT 1 FROM handoff_logs h WHERE h.source_turn_seq = t.turn_seq
             )`,
        )
        .get() as { seq: number | null } | undefined
      if (row && typeof row.seq === 'number') {
        out.push({ taskId, lastTurnSeq: row.seq })
      }
    }
    return out.sort((a, b) => a.taskId.localeCompare(b.taskId))
  }

  closeAll(): void {
    for (const db of this.dbs.values()) {
      db.close()
    }
    this.dbs.clear()
  }

  /**
   * 关掉单个任务的库句柄。删任务目录前必须调：Windows 上 SQLite 不共享 DELETE，
   * 句柄还在时 `rm` 直接 EBUSY。下次用到会重新打开。
   */
  closeTask(projectId: string, taskId: string): void {
    const dbPath = this.resolveDbPath(projectId, taskId)
    const db = this.dbs.get(dbPath)
    if (!db) return
    this.dbs.delete(dbPath)
    db.close()
  }
}
