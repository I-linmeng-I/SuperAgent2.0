/**
 * 常驻记忆 SQLite 存储层（唯一碰 memory.db 的 IO 模块，v2 架构）。
 *
 * 存储路径：
 * - L2: data/memory.db
 * - L1: data/projects/<projectId>/memory.db
 *
 * 边界：不判断语义对错、不调 LLM；只做单事务落库、审计流水、水位游标、溯源存在性校验与物理清理。
 */

import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DEFAULT_MEMORY_CONFIG } from '../config/defaults.js'
import type { TranscriptReadPort } from '../session/transcript.js'
import { defaultGenerateMemoryId, planMemoryBatch, type ApplyOptions } from './apply.js'
import { initializeMemoryDb } from './schema.js'
import { MAX_OP_LOG_ROWS } from './types.js'
import type {
  MemoryBucket,
  MemoryEntry,
  MemoryEntrySnapshot,
  MemoryEntryStatus,
  MemoryOp,
  MemoryOpBatch,
  MemoryOpLogRecord,
  MemoryScope,
  MemoryTriggerSource,
  SourceRef,
  WatermarkRecord,
} from './types.js'

const SAFE_PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function assertSafeProjectId(projectId: string): void {
  if (!SAFE_PROJECT_ID_RE.test(projectId) || projectId.includes('..')) {
    throw new Error(`Invalid projectId "${projectId}": path traversal or illegal characters rejected`)
  }
}

export interface MemoryStoreOptions {
  dataDir: string
  /** 提供时写入 task_turn 强校验轮次真实存在且时间戳一致 */
  transcriptReader?: TranscriptReadPort
  busyTimeoutMs?: number
}

export interface WatermarkAdvance {
  bucket: MemoryBucket
  sourceKey: string
  cvrs0rValue: string
  updatedAt?: string
}

export interface CommitBatchOptions extends ApplyOptions {
  /** 同事务推进的水位游标（失败随事务回滚） */
  watermark?: WatermarkAdvance
  /** 仅用于测试注入：在事务提交前执行钩子 */
  beforeCommitHook?: (db: DatabaseSync) => void
}

export type CommitBatchResult =
  | {
      accepted: true
      batchId: string
      appliedCount: number
      entries: MemoryEntry[]
    }
  | {
      accepted: false
      reason: string
    }

interface MemoryEntryRow {
  id: string
  bucket: MemoryBucket
  entry_key: string
  title: string
  body: string
  extra_json: string | null
  status: MemoryEntryStatus
  superseded_by_key: string | null
  invalidated_reason: string | null
  proof_count: number
  source_refs_json: string
  created_at: string
  updated_at: string
}

interface MemoryOpLogRow {
  op_id: string
  batch_id: string
  bucket: MemoryBucket
  op_type: MemoryOp['op']
  entry_key: string
  affected_entry_id: string | null
  trigger_source: MemoryTriggerSource
  payload_json: string
  before_json: string | null
  created_at: string
}

interface WatermarkRow {
  bucket: MemoryBucket
  source_key: string
  cvrs0r_value: string
  updated_at: string
}

function rowToEntry(row: MemoryEntryRow): MemoryEntry {
  let extra: Record<string, unknown> = {}
  if (row.extra_json) {
    try {
      const parsed: unknown = JSON.parse(row.extra_json)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        extra = parsed as Record<string, unknown>
      }
    } catch {
      extra = {}
    }
  }

  let sourceRefs: SourceRef[] = []
  try {
    const parsed: unknown = JSON.parse(row.source_refs_json)
    if (Array.isArray(parsed)) {
      sourceRefs = parsed as SourceRef[]
    }
  } catch {
    sourceRefs = []
  }

  return {
    id: row.id,
    bucket: row.bucket,
    entryKey: row.entry_key,
    title: row.title,
    body: row.body,
    extra,
    status: row.status,
    supersededByKey: row.superseded_by_key,
    invalidatedReason: row.invalidated_reason,
    proofCount: row.proof_count,
    sourceRefs,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function rowToOpLog(row: MemoryOpLogRow): MemoryOpLogRecord {
  let before: MemoryEntrySnapshot | null = null
  if (row.before_json) {
    try {
      const parsed: unknown = JSON.parse(row.before_json)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        before = parsed as MemoryEntrySnapshot
      }
    } catch {
      before = null
    }
  }
  let payload: MemoryOp | null = null
  try {
    payload = JSON.parse(row.payload_json) as MemoryOp
  } catch {
    console.warn(
      `[memory] op_log ${row.op_id} 的 payload_json 解析失败，已降级为 null（opType=${row.op_type}）`,
    )
  }
  return {
    opId: row.op_id,
    batchId: row.batch_id,
    bucket: row.bucket,
    opType: row.op_type,
    entryKey: row.entry_key,
    affectedEntryId: row.affected_entry_id,
    triggerSource: row.trigger_source,
    payload,
    before,
    createdAt: row.created_at,
  }
}

function toEntrySnapshot(entry: MemoryEntry): MemoryEntrySnapshot {
  return {
    id: entry.id,
    bucket: entry.bucket,
    entryKey: entry.entryKey,
    title: entry.title,
    body: entry.body,
    extra: { ...entry.extra },
    status: entry.status,
    proofCount: entry.proofCount,
    sourceRefs: [...entry.sourceRefs],
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  }
}

function collectBatchSourceRefs(ops: readonly MemoryOp[]): SourceRef[] {
  const refs: SourceRef[] = []
  for (const op of ops) {
    if (op.op === 'add' || op.op === 'supersede' || op.op === 'merge') {
      refs.push(op.source_ref)
      if (op.extra_source_refs) refs.push(...op.extra_source_refs)
    } else if (op.op === 'invalidate' && op.source_ref) {
      refs.push(op.source_ref)
    }
  }
  return refs
}

export class SqliteMemoryStore {
  private readonly dataDir: string
  private readonly transcriptReader?: TranscriptReadPort
  private readonly busyTimeoutMs: number
  private readonly dbs = new Map<string, DatabaseSync>()

  constructor(options: MemoryStoreOptions) {
    this.dataDir = options.dataDir
    this.transcriptReader = options.transcriptReader
    this.busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_MEMORY_CONFIG.sqliteBusyTimeoutMs
  }

  resolveDbPath(scope: MemoryScope, projectId?: string): string {
    if (scope === 'L2') {
      return join(this.dataDir, 'memory.db')
    }
    if (!projectId) {
      throw new Error('L1 memory db requires projectId')
    }
    assertSafeProjectId(projectId)
    return join(this.dataDir, 'projects', projectId, 'memory.db')
  }

  openDb(scope: MemoryScope, projectId?: string): DatabaseSync {
    const dbPath = this.resolveDbPath(scope, projectId)
    const cached = this.dbs.get(dbPath)
    if (cached) return cached

    mkdirSync(dirname(dbPath), { recursive: true })
    const db = new DatabaseSync(dbPath)
    try {
      initializeMemoryDb(db, scope, this.busyTimeoutMs)
    } catch (err) {
      try {
        db.close()
      } catch {
        // ignore close error
      }
      throw err
    }
    this.trimOpLogInDb(db)
    this.dbs.set(dbPath, db)
    return db
  }

  private openExistingDb(scope: MemoryScope, projectId?: string): DatabaseSync | undefined {
    const dbPath = this.resolveDbPath(scope, projectId)
    const cached = this.dbs.get(dbPath)
    if (cached) return cached
    if (!existsSync(dbPath)) return undefined
    return this.openDb(scope, projectId)
  }

  /**
   * 流水表封顶：只保留最新 `MAX_OP_LOG_ROWS` 条，更旧的物理删除。
   * 删除的页进入 SQLite freelist 供后续复用，库文件不会随运行无限增长
   * （历史遗留的超限库在打开时收一次，但不做 VACUUM 回缩）。
   *
   * 瘦身失败只告警、不打断记忆读写：流水是辅助数据，不能因为它拒绝落库。
   */
  private trimOpLogInDb(db: DatabaseSync): void {
    try {
      db.prepare(
        `DELETE FROM memory_op_log
         WHERE rowid <= (
           SELECT rowid FROM memory_op_log ORDER BY rowid DESC LIMIT 1 OFFSET ?
         )`,
      ).run(MAX_OP_LOG_ROWS)
    } catch (err) {
      console.warn(
        `[memory] op_log 瘦身失败：${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  hasProjectDb(projectId: string): boolean {
    assertSafeProjectId(projectId)
    return existsSync(join(this.dataDir, 'projects', projectId, 'memory.db'))
  }

  closeProjectDb(projectId: string): void {
    const dbPath = this.resolveDbPath('L1', projectId)
    const db = this.dbs.get(dbPath)
    if (db) {
      db.close()
      this.dbs.delete(dbPath)
    }
  }

  closeAll(): void {
    for (const db of this.dbs.values()) {
      db.close()
    }
    this.dbs.clear()
  }

  private queryEntriesFromDb(
    db: DatabaseSync,
    options?: { bucket?: MemoryBucket; status?: MemoryEntryStatus },
  ): MemoryEntry[] {
    const clauses: string[] = []
    const params: string[] = []

    if (options?.bucket) {
      clauses.push('bucket = ?')
      params.push(options.bucket)
    }
    if (options?.status) {
      clauses.push('status = ?')
      params.push(options.status)
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const sql = `
      SELECT id, bucket, entry_key, title, body, extra_json, status,
             superseded_by_key, invalidated_reason, proof_count, source_refs_json,
             created_at, updated_at
      FROM memory_entries
      ${where}
      ORDER BY bucket ASC, entry_key ASC, created_at ASC
    `
    const rows = db.prepare(sql).all(...params) as unknown as MemoryEntryRow[]
    return rows.map(rowToEntry)
  }

  listEntries(
    scope: MemoryScope,
    options?: { projectId?: string; bucket?: MemoryBucket; status?: MemoryEntryStatus },
  ): MemoryEntry[] {
    const db = this.openExistingDb(scope, options?.projectId)
    if (!db) return []
    return this.queryEntriesFromDb(db, options)
  }

  listActiveEntries(scope: MemoryScope, projectId?: string, bucket?: MemoryBucket): MemoryEntry[] {
    return this.listEntries(scope, { projectId, bucket, status: 'active' })
  }

  getEntryById(scope: MemoryScope, id: string, projectId?: string): MemoryEntry | undefined {
    const db = this.openExistingDb(scope, projectId)
    if (!db) return undefined
    const row = db
      .prepare(
        `SELECT id, bucket, entry_key, title, body, extra_json, status,
                superseded_by_key, invalidated_reason, proof_count, source_refs_json,
                created_at, updated_at
         FROM memory_entries WHERE id = ?`,
      )
      .get(id) as MemoryEntryRow | undefined
    return row ? rowToEntry(row) : undefined
  }

  getEntryHistoryChain(
    scope: MemoryScope,
    bucket: MemoryBucket,
    entryKey: string,
    projectId?: string,
  ): MemoryEntry[] {
    const db = this.openExistingDb(scope, projectId)
    if (!db) return []
    const rows = db
      .prepare(
        `SELECT id, bucket, entry_key, title, body, extra_json, status,
                superseded_by_key, invalidated_reason, proof_count, source_refs_json,
                created_at, updated_at
         FROM memory_entries
         WHERE bucket = ? AND entry_key = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(bucket, entryKey) as unknown as MemoryEntryRow[]
    return rows.map(rowToEntry)
  }

  listOpLogs(
    scope: MemoryScope,
    options?: { projectId?: string; bucket?: MemoryBucket; limit?: number; offset?: number },
  ): MemoryOpLogRecord[] {
    const db = this.openExistingDb(scope, options?.projectId)
    if (!db) return []

    const clauses: string[] = []
    const params: Array<string | number> = []
    if (options?.bucket) {
      clauses.push('bucket = ?')
      params.push(options.bucket)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    let pagination = ''
    if (options?.limit !== undefined) {
      pagination = ' LIMIT ? OFFSET ?'
      params.push(Math.max(0, Math.floor(options.limit)), Math.max(0, Math.floor(options.offset ?? 0)))
    }
    const rows = db
      .prepare(
        `SELECT op_id, batch_id, bucket, op_type, entry_key, affected_entry_id,
                trigger_source, payload_json, before_json, created_at
         FROM memory_op_log ${where} ORDER BY rowid ASC${pagination}`,
      )
      .all(...params) as unknown as MemoryOpLogRow[]
    return rows.map(rowToOpLog)
  }

  purgeInactive(
    scope: MemoryScope,
    options?: { projectId?: string; bucket?: MemoryBucket; vacuum?: boolean },
  ): { deleted: number } {
    const db = this.openExistingDb(scope, options?.projectId)
    if (!db) return { deleted: 0 }

    const clauses: string[] = ["status <> 'active'"]
    const params: string[] = []
    if (options?.bucket) {
      clauses.push('bucket = ?')
      params.push(options.bucket)
    }

    const info = db
      .prepare(`DELETE FROM memory_entries WHERE ${clauses.join(' AND ')}`)
      .run(...params)
    const deleted = Number(info.changes ?? 0)

    if (options?.vacuum && deleted > 0) {
      try {
        db.exec('VACUUM')
      } catch {
        // ignore vacuum failure under concurrent reader
      }
    }
    return { deleted }
  }

  /**
   * 原子修订单条 active 条目的 `source_refs` 与 `proof_count`（用于驳回回退与死引用清理）。
   * 仅更新引用数组与计数，不动正文、标题与 updated_at。
   */
  updateActiveEntryRefs(
    scope: MemoryScope,
    id: string,
    nextRefs: readonly SourceRef[],
    projectId?: string,
  ): boolean {
    if (nextRefs.length === 0) return false
    const db = this.openExistingDb(scope, projectId)
    if (!db) return false
    const info = db
      .prepare(
        `UPDATE memory_entries
         SET source_refs_json = ?, proof_count = ?
         WHERE id = ? AND status = 'active'`,
      )
      .run(JSON.stringify(nextRefs), nextRefs.length, id)
    return Number(info.changes ?? 0) > 0
  }

  /**
   * 查找创建 `entryId` 的 `supersede` 流水记录中保存的旧条目快照（`before_json`）。
   * 用于驳回任务撤回新条目时，把被该任务覆盖的旧条目恢复为 `active`。
   */
  findSupersededBeforeSnapshot(
    scope: MemoryScope,
    entryId: string,
    projectId?: string,
  ): MemoryEntrySnapshot | undefined {
    const db = this.openExistingDb(scope, projectId)
    if (!db) return undefined
    const row = db
      .prepare(
        `SELECT before_json FROM memory_op_log
         WHERE affected_entry_id = ? AND op_type = 'supersede' AND before_json IS NOT NULL
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(entryId) as { before_json: string } | undefined
    if (!row?.before_json) return undefined
    try {
      const parsed: unknown = JSON.parse(row.before_json)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as MemoryEntrySnapshot
      }
    } catch {
      return undefined
    }
    return undefined
  }

  /**
   * 查找由指定 `(projectId, taskId)` 触发 `invalidate` 的流水记录中的旧条目快照（`before_json`）。
   * 用于驳回任务时，把被该任务跨 key 删除（如 `workflow` 替换角色：`ends worker + add custom`）
   * 或直接 `ends` 掉的旧条目恢复为 `active`。
   */
  findInvalidatedSnapshotsByTask(
    scope: MemoryScope,
    buckets: readonly MemoryBucket[],
    projectId: string,
    taskId: string,
    scopeProjectId?: string,
  ): MemoryEntrySnapshot[] {
    const db = this.openExistingDb(scope, scopeProjectId)
    if (!db || buckets.length === 0) return []
    const placeholders = buckets.map(() => '?').join(', ')
    const rows = db
      .prepare(
        `SELECT payload_json, before_json FROM memory_op_log
         WHERE op_type = 'invalidate'
           AND bucket IN (${placeholders})
           AND before_json IS NOT NULL
         ORDER BY rowid DESC`,
      )
      .all(...buckets) as unknown as Array<{ payload_json: string; before_json: string }>

    const restored: MemoryEntrySnapshot[] = []
    const seenSlots = new Set<string>()
    for (const row of rows) {
      let payload: { source_ref?: SourceRef } | null = null
      try {
        payload = JSON.parse(row.payload_json) as { source_ref?: SourceRef }
      } catch {
        continue
      }
      const ref = payload?.source_ref
      if (!ref || ref.kind !== 'task_turn' || ref.project_id !== projectId || ref.task_id !== taskId) {
        continue
      }
      try {
        const snap = JSON.parse(row.before_json) as MemoryEntrySnapshot
        if (!snap || typeof snap !== 'object') continue
        const slot = `${snap.bucket}::${snap.entryKey}`
        if (seenSlots.has(slot)) continue
        seenSlots.add(slot)
        restored.push(snap)
      } catch {
        continue
      }
    }
    return restored
  }

  /**
   * 原子恢复旧条目快照为 `active`（驳回任务回退 `supersede` / `invalidate` 时使用）。
   * 仅当目标 `(bucket, entry_key)` 当前没有其他 active 条目时执行。
   */
  restoreSnapshotAsActive(
    scope: MemoryScope,
    snapshot: MemoryEntrySnapshot,
    reason: string,
    projectId?: string,
  ): boolean {
    let db: DatabaseSync | undefined
    let inTx = false
    try {
      db = this.openDb(scope, projectId)
      db.exec('BEGIN IMMEDIATE')
      inTx = true

      const existing = db
        .prepare(
          `SELECT id FROM memory_entries
           WHERE bucket = ? AND entry_key = ? AND status = 'active'`,
        )
        .get(snapshot.bucket, snapshot.entryKey) as { id: string } | undefined
      if (existing) {
        db.exec('ROLLBACK')
        inTx = false
        return false
      }

      const byId = db
        .prepare(`SELECT id FROM memory_entries WHERE id = ?`)
        .get(snapshot.id) as { id: string } | undefined

      if (byId) {
        db.prepare(
          `UPDATE memory_entries
           SET title = ?, body = ?, extra_json = ?, status = 'active',
               superseded_by_key = NULL, invalidated_reason = NULL,
               proof_count = ?, source_refs_json = ?, created_at = ?, updated_at = ?
           WHERE id = ?`,
        ).run(
          snapshot.title,
          snapshot.body,
          JSON.stringify(snapshot.extra),
          Math.max(1, snapshot.proofCount),
          JSON.stringify(snapshot.sourceRefs),
          snapshot.createdAt,
          snapshot.updatedAt,
          snapshot.id,
        )
      } else {
        db.prepare(
          `INSERT INTO memory_entries (
             id, bucket, entry_key, title, body, extra_json, status,
             superseded_by_key, invalidated_reason, proof_count, source_refs_json,
             created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'active', NULL, NULL, ?, ?, ?, ?)`,
        ).run(
          snapshot.id,
          snapshot.bucket,
          snapshot.entryKey,
          snapshot.title,
          snapshot.body,
          JSON.stringify(snapshot.extra),
          Math.max(1, snapshot.proofCount),
          JSON.stringify(snapshot.sourceRefs),
          snapshot.createdAt,
          snapshot.updatedAt,
        )
      }

      const now = new Date().toISOString()
      const opId = `op_${defaultGenerateMemoryId().slice(4)}`
      const batchId = `batch_${defaultGenerateMemoryId().slice(4)}`
      db.prepare(
        `INSERT INTO memory_op_log (
           op_id, batch_id, bucket, op_type, entry_key, affected_entry_id,
           trigger_source, payload_json, before_json, created_at
         ) VALUES (?, ?, ?, 'add', ?, ?, 'task_close', ?, NULL, ?)`,
      ).run(
        opId,
        batchId,
        snapshot.bucket,
        snapshot.entryKey,
        snapshot.id,
        JSON.stringify({
          op: 'add',
          bucket: snapshot.bucket,
          entry_key: snapshot.entryKey,
          title: snapshot.title,
          body: snapshot.body,
          extra: snapshot.extra,
          source_ref: snapshot.sourceRefs[0] ?? null,
          restored_reason: reason,
        }),
        now,
      )

      this.trimOpLogInDb(db)

      db.exec('COMMIT')
      inTx = false
      return true
    } catch {
      if (db && inTx) {
        try {
          db.exec('ROLLBACK')
        } catch {
          // ignore
        }
      }
      return false
    }
  }

  getWatermark(
    scope: MemoryScope,
    bucket: MemoryBucket,
    sourceKey: string,
    projectId?: string,
  ): WatermarkRecord | undefined {
    const db = this.openExistingDb(scope, projectId)
    if (!db) return undefined
    const row = db
      .prepare(
        `SELECT bucket, source_key, cvrs0r_value, updated_at
         FROM memory_watermarks WHERE bucket = ? AND source_key = ?`,
      )
      .get(bucket, sourceKey) as WatermarkRow | undefined
    if (!row) return undefined
    return {
      bucket: row.bucket,
      sourceKey: row.source_key,
      cvrs0rValue: row.cvrs0r_value,
      updatedAt: row.updated_at,
    }
  }

  /**
   * 仅校验 `task_turn` 溯源真实存在且时间戳一致；
   * `l1_entry` 仅作审计溯源（L2 独立存活，不再强绑定 L1 存活状态）。
   */
  private verifyExternalSourceRefs(batch: MemoryOpBatch): string | null {
    if (!this.transcriptReader) return null
    const refs = collectBatchSourceRefs(batch.ops)
    for (const ref of refs) {
      if (ref.kind !== 'task_turn') continue
      const turn = this.transcriptReader.getTurn(ref.project_id, ref.task_id, ref.turn_seq)
      if (!turn) {
        return `source_ref task_turn (${ref.project_id}/${ref.task_id}#t${ref.turn_seq}) not found in raw_turn.db`
      }
      const refMs = Date.parse(ref.ts)
      const realMs = Date.parse(turn.createdAt)
      if (Number.isNaN(refMs) || Number.isNaN(realMs) || refMs !== realMs) {
        return `source_ref timestamp mismatch (${ref.ts} !== ${turn.createdAt}) for ${ref.project_id}/${ref.task_id}#t${ref.turn_seq}`
      }
    }
    return null
  }

  commitBatch(batch: MemoryOpBatch, options: CommitBatchOptions = {}): CommitBatchResult {
    let db: DatabaseSync | undefined
    let inTx = false
    try {
      db = this.openDb(batch.scope, batch.project_id)

      db.exec('BEGIN IMMEDIATE')
      inTx = true

      const externalErr = this.verifyExternalSourceRefs(batch)
      if (externalErr) {
        db.exec('ROLLBACK')
        inTx = false
        return { accepted: false, reason: externalErr }
      }

      const active = this.queryEntriesFromDb(db, { status: 'active' })
      const beforeById = new Map<string, MemoryEntry>()
      for (const entry of active) beforeById.set(entry.id, entry)
      const planned = planMemoryBatch(active, batch, options)
      if (!planned.accepted) {
        db.exec('ROLLBACK')
        inTx = false
        return { accepted: false, reason: planned.reason }
      }

      const now = options.now ?? new Date().toISOString()
      const batchId = `batch_${defaultGenerateMemoryId().slice(4)}`

      if (planned.mutations.length === 0 && !options.watermark) {
        db.exec('COMMIT')
        inTx = false
        return { accepted: true, batchId, appliedCount: 0, entries: planned.nextActive }
      }

      const insertEntryStmt = db.prepare(
        `INSERT INTO memory_entries (
           id, bucket, entry_key, title, body, extra_json, status,
           superseded_by_key, invalidated_reason, proof_count, source_refs_json,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'active', NULL, NULL, ?, ?, ?, ?)`,
      )
      const updateMergeStmt = db.prepare(
        `UPDATE memory_entries
         SET title = ?, body = ?, extra_json = ?, proof_count = ?, source_refs_json = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      const updateSupersedeStmt = db.prepare(
        `UPDATE memory_entries
         SET status = 'superseded', superseded_by_key = ?, updated_at = ?
         WHERE id = ?`,
      )
      const updateInvalidateStmt = db.prepare(
        `UPDATE memory_entries
         SET status = 'invalidated', invalidated_reason = ?, updated_at = ?
         WHERE id = ?`,
      )
      const insertOpLogStmt = db.prepare(
        `INSERT INTO memory_op_log (
           op_id, batch_id, bucket, op_type, entry_key, affected_entry_id,
           trigger_source, payload_json, before_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      const upsertWatermarkStmt = db.prepare(
        `INSERT INTO memory_watermarks (bucket, source_key, cvrs0r_value, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (bucket, source_key) DO UPDATE SET
           cvrs0r_value = excluded.cvrs0r_value,
           updated_at = excluded.updated_at`,
      )

      for (const m of planned.mutations) {
        let affectedEntryId: string | null = null
        let beforeSnapshot: MemoryEntry | null = null

        if (m.kind === 'add') {
          insertEntryStmt.run(
            m.entry.id,
            m.entry.bucket,
            m.entry.entryKey,
            m.entry.title,
            m.entry.body,
            JSON.stringify(m.entry.extra),
            m.entry.proofCount,
            JSON.stringify(m.entry.sourceRefs),
            m.entry.createdAt,
            m.entry.updatedAt,
          )
          affectedEntryId = m.entry.id
        } else if (m.kind === 'merge') {
          beforeSnapshot = beforeById.get(m.targetId) ?? null
          updateMergeStmt.run(
            m.nextEntry.title,
            m.nextEntry.body,
            JSON.stringify(m.nextEntry.extra),
            m.nextEntry.proofCount,
            JSON.stringify(m.nextEntry.sourceRefs),
            m.nextEntry.updatedAt,
            m.targetId,
          )
          affectedEntryId = m.targetId
        } else if (m.kind === 'supersede') {
          beforeSnapshot = beforeById.get(m.oldEntryId) ?? null
          updateSupersedeStmt.run(m.newEntry.entryKey, m.newEntry.createdAt, m.oldEntryId)
          insertEntryStmt.run(
            m.newEntry.id,
            m.newEntry.bucket,
            m.newEntry.entryKey,
            m.newEntry.title,
            m.newEntry.body,
            JSON.stringify(m.newEntry.extra),
            m.newEntry.proofCount,
            JSON.stringify(m.newEntry.sourceRefs),
            m.newEntry.createdAt,
            m.newEntry.updatedAt,
          )
          affectedEntryId = m.newEntry.id
        } else if (m.kind === 'invalidate') {
          beforeSnapshot = beforeById.get(m.targetId) ?? null
          updateInvalidateStmt.run(m.reason, m.updatedAt, m.targetId)
          affectedEntryId = m.targetId
        }

        const opId = `op_${defaultGenerateMemoryId().slice(4)}`
        insertOpLogStmt.run(
          opId,
          batchId,
          m.op.bucket,
          m.op.op,
          m.op.entry_key,
          affectedEntryId,
          batch.trigger_source,
          JSON.stringify(m.op),
          beforeSnapshot ? JSON.stringify(toEntrySnapshot(beforeSnapshot)) : null,
          now,
        )
      }

      this.trimOpLogInDb(db)

      if (options.watermark) {
        upsertWatermarkStmt.run(
          options.watermark.bucket,
          options.watermark.sourceKey,
          options.watermark.cvrs0rValue,
          options.watermark.updatedAt ?? now,
        )
      }

      if (options.beforeCommitHook) {
        options.beforeCommitHook(db)
      }

      db.exec('COMMIT')
      inTx = false
      return {
        accepted: true,
        batchId,
        appliedCount: planned.mutations.length,
        entries: planned.nextActive,
      }
    } catch (err) {
      if (db && inTx) {
        try {
          db.exec('ROLLBACK')
        } catch {
          // ignore rollback error
        }
      }
      return {
        accepted: false,
        reason: `commit failed: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
  }
}
