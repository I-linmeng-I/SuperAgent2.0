/**
 * 常驻记忆 SQLite 存储层（唯一碰 memory.db 的 IO 模块，docs/memory.md §5 / §6）。
 *
 * 存储路径：
 * - L2: data/memory.db
 * - L1: data/projects/<projectId>/memory.db
 *
 * 边界：不判断语义对错、不调 LLM；只做单事务落库、审计流水、水位游标、溯源存在性检查与按桶串行锁。
 */

import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DEFAULT_MEMORY_CONFIG } from '../config/defaults.js'
import type { TranscriptReadPort } from '../session/transcript.js'
import { defaultGenerateMemoryId, planMemoryBatch, type ApplyOptions } from './apply.js'
import { initializeMemoryDb } from './schema.js'
import type {
  L1Bucket,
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
  /** 可选：提供时写入 L1 强校验 task_turn 在 raw_turn.db 中真实存在且时间戳一致 */
  transcriptReader?: TranscriptReadPort
  /** SQLite busy_timeout（毫秒，默认 5000） */
  busyTimeoutMs?: number
}

export interface WatermarkAdvance {
  bucket: MemoryBucket
  sourceKey: string
  cursorValue: string
  updatedAt?: string
}

export interface CommitBatchOptions extends ApplyOptions {
  /** 同事务推进的水位游标（失败随事务回滚） */
  watermark?: WatermarkAdvance
  /** C6: L2 写入时限定允许引用的 L1 来源分区集合 */
  allowedL1Buckets?: ReadonlySet<L1Bucket>
  /**
   * 信任**存量** L1 引用：跳过 `l1_entry` 的存在性 / `active` / 来源桶校验。
   *
   * 只用于维护性合并（`dedupBucket`）：它把条目里**已有的** `source_refs` 原样
   * 搬到合并结果上，不是模型新声明的证据，无需再证明一遍。
   *
   * 不跳过就会出真 bug：`collaboration-preferences` → `collaboration-habits`
   * 提升后 L1 源条目被标 `promoted to L2` 并硬删，于是 L2 条目的每个引用都
   * 「不存在或非 active」，**该桶的去重合并永远被整批拒绝**。
   */
  trustStoredL1Refs?: boolean
  /** 仅用于测试注入：在事务提交前执行钩子（如模拟中途异常验证回滚） */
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
  origin: string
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
  cursor_value: string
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
    origin: row.origin === 'worker' ? 'worker' : 'user',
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
  // 坏一条 payload_json 不得打挂整次 listOpLogs：解析失败降级为 null 并留痕。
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

/** 把条目转成可独立还原的 op_log 快照（含正文，硬删后仍可还原） */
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
    origin: entry.origin,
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
    this.dbs.set(dbPath, db)
    return db
  }

  /**
   * C1: 只读操作仅打开已存在的库，绝不创建目录或空 .db 文件。
   */
  private openExistingDb(scope: MemoryScope, projectId?: string): DatabaseSync | undefined {
    const dbPath = this.resolveDbPath(scope, projectId)
    const cached = this.dbs.get(dbPath)
    if (cached) return cached
    if (!existsSync(dbPath)) return undefined
    return this.openDb(scope, projectId)
  }

  /**
   * 项目 L1 库是否真实存在（只查文件，不创建目录、不建空库）。
   *
   * 供 `reconcileL2Orphans` 区分两种「L1 条目找不到」：
   * - 库已不存在 → 项目被删除，引用确定是死的，可以失效；
   * - 库还在但条目没了 → 被 `purgeInactive` 物理删除，无法区分「提升后清理」
   *   与「真的消失」，保守跳过。
   */
  hasProjectDb(projectId: string): boolean {
    assertSafeProjectId(projectId)
    return existsSync(join(this.dataDir, 'projects', projectId, 'memory.db'))
  }

  /**
   * 关闭指定项目的 L1 连接（例如删除项目目录前释放 Windows 文件句柄）。
   */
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
             origin, created_at, updated_at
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
                origin, created_at, updated_at
         FROM memory_entries WHERE id = ?`,
      )
      .get(id) as MemoryEntryRow | undefined
    return row ? rowToEntry(row) : undefined
  }

  hasL1Entry(projectId: string, entryId: string): boolean {
    return this.getEntryById('L1', entryId, projectId) !== undefined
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
                origin, created_at, updated_at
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

  /**
   * 物理删除非 active 条目（superseded / invalidated）。
   *
   * 硬删策略：失效内容不再保留在主表，避免无限增长；正文恢复经 `memory_op_log.before_json`。
   * 注意：删除后 `getEntryHistoryChain` 只剩演进链剩余部分，追溯改走 op_log。
   */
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

    // VACUUM 不能在事务内执行，且会重写整个库；仅在显式要求时执行。
    if (options?.vacuum && deleted > 0) {
      try {
        db.exec('VACUUM')
      } catch {
        // 有其它连接持有读锁时 VACUUM 会失败；删除已完成，不影响正确性。
      }
    }
    return { deleted }
  }

  /**
   * 执行「L2 契约/画像桶的 worker 来源上界」。
   *
   * 规则（用户 2026-11-26 定稿）：
   * - `origin = 'user'` 的条目**永不计入、永不淘汰**；
   * - 只对 `origin = 'worker'` 的条目按 `hard` 优先 → `proof_count` 降序 → `updated_at` 降序排序，
   *   超出 `limit` 的部分先 `invalidate`（留 op_log 快照）再物理删除（硬删策略）。
   */
  enforceWorkerBound(input: {
    scope: MemoryScope
    projectId?: string
    bucket: MemoryBucket
    limit: number
  }): { invalidated: number; purged: number; keptKeys: string[] } {
    const limit = Math.max(0, Math.floor(input.limit))
    const actives = this.listActiveEntries(input.scope, input.projectId, input.bucket)
    const workers = actives.filter((e) => e.origin === 'worker')

    if (workers.length <= limit) {
      return {
        invalidated: 0,
        purged: 0,
        keptKeys: workers.map((e) => e.entryKey),
      }
    }

    const severityRank = (e: MemoryEntry): number => (e.extra.severity === 'hard' ? 1 : 0)
    const sorted = [...workers].sort((a, b) => {
      const sev = severityRank(b) - severityRank(a)
      if (sev !== 0) return sev
      const proof = b.proofCount - a.proofCount
      if (proof !== 0) return proof
      const msA = Date.parse(a.updatedAt)
      const msB = Date.parse(b.updatedAt)
      if (!Number.isNaN(msA) && !Number.isNaN(msB) && msA !== msB) return msB - msA
      return b.updatedAt.localeCompare(a.updatedAt)
    })

    const kept = sorted.slice(0, limit)
    const overflow = sorted.slice(limit)

    const commit = this.commitBatch({
      scope: input.scope,
      project_id: input.projectId,
      trigger_source: 'maintenance',
      caller: 'memory_agent',
      ops: overflow.map((entry) => ({
        op: 'invalidate' as const,
        bucket: input.bucket,
        entry_key: entry.entryKey,
        reason: `exceeded worker-derived entry limit ${limit} in bucket "${input.bucket}"`,
      })),
    })

    if (!commit.accepted) {
      return { invalidated: 0, purged: 0, keptKeys: kept.map((e) => e.entryKey) }
    }

    const purged = this.purgeInactive(input.scope, {
      projectId: input.projectId,
      bucket: input.bucket,
    })
    return {
      invalidated: commit.appliedCount,
      purged: purged.deleted,
      keptKeys: kept.map((e) => e.entryKey),
    }
  }

  /**
   * 某条条目最后一次 `invalidate` 的原因（从 `memory_op_log` 读）。
   *
   * 为什么不能只看主表：失效条目会被 `purgeInactive` 硬删，主表就查不到了；
   * 而 `memory_op_log` 只追加、不随硬删消失，是唯一能区分「提升后被清理」与
   * 「真的被废弃」的地方。返回 `undefined` = 流水里没有它的失效记录（无从判）。
   */
  findLastInvalidationReason(
    scope: MemoryScope,
    projectId: string | undefined,
    entryId: string,
  ): string | undefined {
    const db = this.openExistingDb(scope, projectId)
    if (!db) return undefined
    const row = db
      .prepare(
        `SELECT payload_json FROM memory_op_log
         WHERE affected_entry_id = ? AND op_type = 'invalidate'
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(entryId) as { payload_json: string } | undefined
    if (!row) return undefined
    try {
      const op = JSON.parse(row.payload_json) as { reason?: unknown }
      return typeof op.reason === 'string' ? op.reason : undefined
    } catch {
      return undefined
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
        `SELECT bucket, source_key, cursor_value, updated_at
         FROM memory_watermarks WHERE bucket = ? AND source_key = ?`,
      )
      .get(bucket, sourceKey) as WatermarkRow | undefined
    if (!row) return undefined
    return {
      bucket: row.bucket,
      sourceKey: row.source_key,
      cursorValue: row.cursor_value,
      updatedAt: row.updated_at,
    }
  }

  private verifyExternalSourceRefs(
    batch: MemoryOpBatch,
    options: CommitBatchOptions,
  ): string | null {
    const refs = collectBatchSourceRefs(batch.ops)
    for (const ref of refs) {
      if (batch.scope === 'L1' && ref.kind === 'task_turn') {
        if (this.transcriptReader) {
          const turn = this.transcriptReader.getTurn(ref.project_id, ref.task_id, ref.turn_seq)
          if (!turn) {
            return `L1 source_ref task_turn (${ref.project_id}/${ref.task_id}#t${ref.turn_seq}) not found in raw_turn.db`
          }
          // A3: 绑定真实轮次时间戳，防伪造未来时间投毒锁死槽位
          const refMs = Date.parse(ref.ts)
          const realMs = Date.parse(turn.createdAt)
          if (Number.isNaN(refMs) || Number.isNaN(realMs) || refMs !== realMs) {
            return `L1 source_ref timestamp mismatch (${ref.ts} !== ${turn.createdAt}) for ${ref.project_id}/${ref.task_id}#t${ref.turn_seq}`
          }
        }
      } else if (batch.scope === 'L2' && ref.kind === 'l1_entry') {
        // 维护性合并搬运的是存量引用（写时就验过），不再重验
        if (options.trustStoredL1Refs) continue
        const l1Entry = this.getEntryById('L1', ref.entry_id, ref.project_id)
        if (!l1Entry) {
          return `L2 source_ref l1_entry (${ref.project_id}/${ref.entry_id}) not found in L1 memory.db`
        }
        // C6: L2 证据必须指向 active 状态的 L1 条目，且满足允许来源桶白名单
        if (l1Entry.status !== 'active') {
          return `L2 source_ref l1_entry (${ref.project_id}/${ref.entry_id}) is not active (status=${l1Entry.status})`
        }
        if (
          options.allowedL1Buckets &&
          !options.allowedL1Buckets.has(l1Entry.bucket as L1Bucket)
        ) {
          return `L2 source_ref l1_entry (${ref.project_id}/${ref.entry_id}) bucket "${l1Entry.bucket}" is not in allowed L1 source buckets`
        }
      }
    }
    return null
  }

  /**
   * 统一写入口：
   * - A1: 全程 try/catch，任何 DB/路径/外部校验错误均返回 { accepted: false, reason }，不逃逸异常
   * - B10: BEGIN IMMEDIATE 之后再读 active 快照并预检，杜绝跨连接 lost update
   */
  commitBatch(batch: MemoryOpBatch, options: CommitBatchOptions = {}): CommitBatchResult {
    let db: DatabaseSync | undefined
    let inTx = false
    try {
      db = this.openDb(batch.scope, batch.project_id)

      db.exec('BEGIN IMMEDIATE')
      inTx = true

      // 外部溯源校验必须在事务内做：放在 `BEGIN IMMEDIATE` 之前会留下 TOCTOU 窗口
      // —— 校验通过、另一个连接（结单 / prune）在提交前把源 L1 条目失效，整批就会
      // 写进一组「已死」的证据指针。
      const externalErr = this.verifyExternalSourceRefs(batch, options)
      if (externalErr) {
        db.exec('ROLLBACK')
        inTx = false
        return { accepted: false, reason: externalErr }
      }

      const active = this.queryEntriesFromDb(db, { status: 'active' })
      // 硬删策略下 op_log 需自带旧条正文：变更前快照按 id 索引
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
           origin, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'active', NULL, NULL, ?, ?, ?, ?, ?)`,
      )
      const updateMergeStmt = db.prepare(
        `UPDATE memory_entries
         SET title = ?, body = ?, extra_json = ?, proof_count = ?, source_refs_json = ?,
             origin = ?, updated_at = ?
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
        `INSERT INTO memory_watermarks (bucket, source_key, cursor_value, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (bucket, source_key) DO UPDATE SET
           cursor_value = excluded.cursor_value,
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
            m.entry.origin,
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
            m.nextEntry.origin,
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
            m.newEntry.origin,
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

      if (options.watermark) {
        upsertWatermarkStmt.run(
          options.watermark.bucket,
          options.watermark.sourceKey,
          options.watermark.cursorValue,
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
