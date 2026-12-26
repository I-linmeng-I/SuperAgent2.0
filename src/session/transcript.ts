/**
 * 任务原版会话与交接审计流水（docs/memory.md §6.2）。
 *
 * 存储路径：data/projects/<projectId>/<taskId>/raw_turn.db
 * 边界：只追加（append-only），永不压缩；不耦合飞书消息 ID。
 * 用户插话是先 stop 再直接发送新消息，因此同样落成一条新的用户轮次，没有任何正文改写例外。
 * `/stop` 后重发的**投递文本**会由 `listPendingUserTurns` + `mergeUserTurnTexts` 把尾部的
 * 连续用户轮次与本轮新消息合并（落盘仍是各一条）。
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

/**
 * 把尾部「连续的用户轮次」合并成一段文本（`/stop` 后重发的合并投递口径）。
 *
 * 为什么：`/stop` 之后用户再发一句，`raw_turns` 里会留下「一条没被处理过的用户轮 +
 * 新用户轮」；`continueTask` 的 `<user_message>` 与 planner 审计原本只给最后一条，
 * 前面那句（被 stop 打断、从未被 planner 看过）就被永久丢弃。
 */
export function mergeUserTurnTexts(turns: readonly RawTurnRecord[]): string {
  return turns
    .filter((turn) => turn.speakerRole === 'user')
    .map((turn) => turn.content)
    .join('\n\n')
}

/** 供 memory/ 读通道使用的只读视图接口 */
export interface TranscriptReadPort {
  getTurn(projectId: string, taskId: string, turnSeq: number): RawTurnRecord | undefined
  listTurns(
    projectId: string,
    taskId: string,
    options?: { afterSeq?: number; limit?: number },
  ): RawTurnRecord[]
  /** 交接流水全量（升序）；`/undo` 的 `action = '用户撤回'` 用它划合并分界。 */
  listHandoffLogs(projectId: string, taskId: string): HandoffLogRecord[]
  getTurnWindow(
    projectId: string,
    taskId: string,
    centerSeq: number,
    radius?: number,
  ): RawTurnRecord[]
  hasTurn(projectId: string, taskId: string, turnSeq: number): boolean
}

/** 删除水位之后轮次的结果（`pruneTurnsAfter` 的返回值） */
export interface PruneTurnsResult {
  /** 被删掉的 `raw_turns` 行数 */
  turnsDeleted: number
  /** 被删掉的 `handoff_logs` 行数 */
  handoffDeleted: number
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

  /**
   * 合并水位：该任务「真正通过审计并入基线」的最大轮次。
   *
   * 取 `handoff_logs` 中 `verdict = 'PASS'` 的 `MAX(source_turn_seq)`；一条都没有
   * （或 `source_turn_seq` 全为空）时退化为 `MAX(raw_turns.turn_seq)`。找不到任何
   * 轮次返回 `undefined`（该任务还没对话过，没得打水位）。
   */
  mergedTurnSeq(projectId: string, taskId: string): number | undefined {
    const db = this.openExistingDb(projectId, taskId)
    if (!db) return undefined
    const pass = db
      .prepare(
        `SELECT MAX(source_turn_seq) AS seq FROM handoff_logs
         WHERE verdict = 'PASS' AND source_turn_seq IS NOT NULL`,
      )
      .get() as { seq: number | null } | undefined
    if (typeof pass?.seq === 'number') return pass.seq
    const max = db
      .prepare(`SELECT MAX(turn_seq) AS seq FROM raw_turns`)
      .get() as { seq: number | null } | undefined
    return typeof max?.seq === 'number' ? max.seq : undefined
  }

  /**
   * 该任务是否合并过：`flow_effects` 里有 `kind = 'merge'` 且
   * `payload.outcome = 'merged'` 的记账。
   *
   * 用于水位文件丢失时的兜底 —— 合并过的任务绝不能因为 `watermark.json` 没了
   * 就被当成「从没合并过」而把记忆全量回退。
   */
  hasMergedEffect(projectId: string, taskId: string): boolean {
    const db = this.openExistingDb(projectId, taskId)
    if (!db) return false
    const rows = db
      .prepare(`SELECT payload_json FROM flow_effects WHERE kind = 'merge'`)
      .all() as unknown as Array<{ payload_json: string }>
    for (const row of rows) {
      try {
        const parsed: unknown = JSON.parse(row.payload_json)
        if (
          parsed &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed) &&
          (parsed as Record<string, unknown>)['outcome'] === 'merged'
        ) {
          return true
        }
      } catch {
        // 坏记录跳过，继续看下一条
      }
    }
    return false
  }

  /**
   * 按水位裁剪：删掉 `raw_turns` 中 `turn_seq > watermark` 的轮次，并连带删掉
   * 指向它们的 `handoff_logs`。水位以下的数据原样保留（记忆条目还要靠它解析
   * `source_ref`）。
   *
   * `flow_effects` 不裁：它是幂等记账，留着无害，且没有轮次字段。
   *
   * 库句柄在缓存里时一并复用（`openExistingDb`）；任务库不存在时静默返回 0。
   */
  pruneTurnsAfter(projectId: string, taskId: string, watermark: number): PruneTurnsResult {
    const db = this.openExistingDb(projectId, taskId)
    if (!db) return { turnsDeleted: 0, handoffDeleted: 0 }
    // 顺序：先删指向超水位的交接记录（有外键），再删轮次本身
    const handoff = db
      .prepare(`DELETE FROM handoff_logs WHERE source_turn_seq > ?`)
      .run(watermark)
    const turns = db.prepare(`DELETE FROM raw_turns WHERE turn_seq > ?`).run(watermark)
    return {
      turnsDeleted: Number(turns.changes ?? 0),
      handoffDeleted: Number(handoff.changes ?? 0),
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
   * 尾部「连续的用户轮次」（最后一条 worker 轮次之后、且未落在 `/undo` 分界之后的
   * user 轮次），按 `turn_seq` 升序。
   *
   * 场景：`/stop` 后用户再发一句 —— 前一条用户轮从未被处理过（那一棒被中止）。
   * 投递时要把它们和本轮新消息合并，planner 审计才看得到完整意图。
   * `/undo` 会留一条 `action = '用户撤回'` 的流水（`source_turn_seq` = 被撤回那轮），
   * 分界之前的 user 轮次是用户撤回的、**不该**再被合并进来（否则重复发送）。
   */
  listPendingUserTurns(projectId: string, taskId: string): RawTurnRecord[] {
    const db = this.openExistingDb(projectId, taskId)
    if (!db) return []
    // 分界：最近一条 `action = '用户撤回'` 的 `source_turn_seq`（没有则从 0 起）
    const undoRow = db
      .prepare(
        `SELECT source_turn_seq FROM handoff_logs
         WHERE action = '用户撤回' ORDER BY handoff_seq DESC LIMIT 1`,
      )
      .get() as { source_turn_seq: number | null } | undefined
    const floor = undoRow?.source_turn_seq ?? 0
    // 最后一条 worker 轮次之后的 user 轮次
    const lastWorker = db
      .prepare(`SELECT MAX(turn_seq) AS seq FROM raw_turns WHERE speaker_role = 'worker'`)
      .get() as { seq: number | null } | undefined
    const afterWorker = lastWorker?.seq ?? 0
    const lower = Math.max(floor, afterWorker)
    const rows = db
      .prepare(
        `SELECT turn_seq, session_id, speaker_role, worker_name, content, attachments_json, created_at
         FROM raw_turns WHERE speaker_role = 'user' AND turn_seq > ?
         ORDER BY turn_seq ASC`,
      )
      .all(lower) as unknown as RawTurnRow[]
    // 指令轮次（`/default …`、`/reinit` 等控制流记录）不是用户对工人说的话，不并入投递
    return rows.map(toRawTurnRecord).filter((turn) => !turn.content.trimStart().startsWith('/'))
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
