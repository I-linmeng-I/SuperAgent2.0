/**
 * L1 / L2 常驻记忆库 SQLite DDL 初始化与版本迁移（docs/memory.md §6.1）。
 *
 * 边界：只负责建表、约束与 schema 迁移，不含业务逻辑。
 *
 * v2 变更（硬删策略）：
 * - `memory_entries.superseded_by`（id 外键）→ `superseded_by_key`（entry_key 软引用），去掉外键，
 *   使失效条目可被 `purgeInactive` 物理删除而不破坏约束。
 * - `memory_op_log` 增加 `before_json`（变更前条目快照），硬删后仍可经流水还原正文。
 *
 * v3 变更（来源分区）：
 * - `memory_entries.origin`（'user' | 'worker'），决定契约/画像桶是否受 L2 上界约束。
 *
 * v4 变更（初始化任务）：
 * - `memory_op_log.trigger_source` 允许 `'bootstrap'`；旧库重建该表并搬入现有流水。
 */

import type { DatabaseSync } from 'node:sqlite'
import { L1_BUCKETS, L2_BUCKETS, type MemoryScope } from './types.js'

export const CURRENT_MEMORY_SCHEMA_VERSION = 4

export function buildMemorySchemaSql(scope: MemoryScope): string {
  const buckets = scope === 'L1' ? L1_BUCKETS : L2_BUCKETS
  const bucketList = buckets.map((b) => `'${b}'`).join(', ')

  return `
CREATE TABLE IF NOT EXISTS memory_schema_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_entries (
  id                 TEXT PRIMARY KEY,
  bucket             TEXT NOT NULL CHECK (bucket IN (${bucketList})),
  entry_key          TEXT NOT NULL,
  title              TEXT NOT NULL,
  body               TEXT NOT NULL,
  extra_json         TEXT,
  status             TEXT NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active', 'superseded', 'invalidated')),
  superseded_by_key  TEXT,
  invalidated_reason TEXT,
  proof_count        INTEGER NOT NULL DEFAULT 1 CHECK (proof_count >= 1),
  source_refs_json   TEXT NOT NULL,
  origin             TEXT NOT NULL DEFAULT 'user' CHECK (origin IN ('user', 'worker')),
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,

  CHECK (status <> 'superseded'  OR superseded_by_key IS NOT NULL),
  CHECK (status <> 'invalidated' OR invalidated_reason IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_active_slot
  ON memory_entries(bucket, entry_key)
  WHERE status = 'active';

CREATE INDEX IF NOT EXISTS idx_memory_render
  ON memory_entries(bucket, status, entry_key);

CREATE INDEX IF NOT EXISTS idx_memory_status
  ON memory_entries(status);

CREATE TABLE IF NOT EXISTS memory_op_log (
  op_id             TEXT PRIMARY KEY,
  batch_id          TEXT NOT NULL,
  bucket            TEXT NOT NULL CHECK (bucket IN (${bucketList})),
  op_type           TEXT NOT NULL CHECK (op_type IN ('add', 'merge', 'supersede', 'invalidate')),
  entry_key         TEXT NOT NULL,
  affected_entry_id TEXT,
  trigger_source    TEXT NOT NULL CHECK (trigger_source IN (
    'task_lifecycle', 'task_close', 'maintenance', 'l2_rollup', 'manual', 'bootstrap'
  )),
  payload_json      TEXT NOT NULL,
  before_json       TEXT,
  created_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_op_log_lookup
  ON memory_op_log(bucket, created_at);

CREATE TABLE IF NOT EXISTS memory_watermarks (
  bucket       TEXT NOT NULL CHECK (bucket IN (${bucketList})),
  source_key   TEXT NOT NULL,
  cursor_value TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (bucket, source_key)
);
`
}

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as Array<{
    name: string
  }>
  return new Set(rows.map((r) => r.name))
}

/**
 * v1 → v2 迁移：重建 memory_entries 以去掉 `superseded_by` 外键，并给 op_log 补快照列。
 * 幂等：以列存在性判定，不依赖 version 字段。
 */
function migrateV1ToV2(db: DatabaseSync, scope: MemoryScope): void {
  const entryCols = tableColumns(db, 'memory_entries')
  if (entryCols.has('superseded_by') && !entryCols.has('superseded_by_key')) {
    const buckets = scope === 'L1' ? L1_BUCKETS : L2_BUCKETS
    const bucketList = buckets.map((b) => `'${b}'`).join(', ')

    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(`
CREATE TABLE memory_entries_v2 (
  id                 TEXT PRIMARY KEY,
  bucket             TEXT NOT NULL CHECK (bucket IN (${bucketList})),
  entry_key          TEXT NOT NULL,
  title              TEXT NOT NULL,
  body               TEXT NOT NULL,
  extra_json         TEXT,
  status             TEXT NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active', 'superseded', 'invalidated')),
  superseded_by_key  TEXT,
  invalidated_reason TEXT,
  proof_count        INTEGER NOT NULL DEFAULT 1 CHECK (proof_count >= 1),
  source_refs_json   TEXT NOT NULL,
  origin             TEXT NOT NULL DEFAULT 'user' CHECK (origin IN ('user', 'worker')),
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  CHECK (status <> 'superseded'  OR superseded_by_key IS NOT NULL),
  CHECK (status <> 'invalidated' OR invalidated_reason IS NOT NULL)
);
`)
      // 悬空引用必须在这里被“救”下来：v1 的 superseded_by 是指向 id 的外键，
      // 目标条目被 purgeInactive 物理删除后，子查询只会得到 NULL，而 status 仍是
      // 'superseded'，直接撞上 CHECK (status <> 'superseded' OR superseded_by_key IS NOT NULL)。
      // 那会让整笔事务回滚，下次打开再撞一次 —— 记忆库彻底不可用。
      // 处理：引用已失效的 superseded 行降级为 invalidated 并补原因；
      //       invalidated 行缺原因时同样补一条，避免撞第二个 CHECK。
      db.exec(`
INSERT INTO memory_entries_v2 (
  id, bucket, entry_key, title, body, extra_json, status, superseded_by_key,
  invalidated_reason, proof_count, source_refs_json, origin, created_at, updated_at
)
SELECT
  m.id, m.bucket, m.entry_key, m.title, m.body, m.extra_json,
  CASE WHEN m.status = 'superseded' AND ref.entry_key IS NULL THEN 'invalidated'
       ELSE m.status END,
  CASE WHEN m.status = 'superseded' THEN ref.entry_key ELSE NULL END,
  CASE
    WHEN m.status = 'superseded' AND ref.entry_key IS NULL
      THEN 'superseded_by 指向的条目已不存在（迁移修复）'
    WHEN m.status = 'invalidated'
         AND (m.invalidated_reason IS NULL OR trim(m.invalidated_reason) = '')
      THEN 'invalidated_reason 缺失（迁移修复）'
    ELSE m.invalidated_reason
  END,
  m.proof_count, m.source_refs_json, 'user', m.created_at, m.updated_at
FROM memory_entries m
LEFT JOIN memory_entries ref ON ref.id = m.superseded_by
`)
      db.exec('DROP TABLE memory_entries')
      db.exec('ALTER TABLE memory_entries_v2 RENAME TO memory_entries')
      db.exec(`
CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_active_slot
  ON memory_entries(bucket, entry_key)
  WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_memory_render
  ON memory_entries(bucket, status, entry_key);
CREATE INDEX IF NOT EXISTS idx_memory_status
  ON memory_entries(status);
`)
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
  }

  const logCols = tableColumns(db, 'memory_op_log')
  if (logCols.size > 0 && !logCols.has('before_json')) {
    db.exec('ALTER TABLE memory_op_log ADD COLUMN before_json TEXT')
  }

  // v2 → v3：老数据无来源信息，一律保守地当作 'user'（不淘汰比误删安全）
  const cols = tableColumns(db, 'memory_entries')
  if (cols.size > 0 && !cols.has('origin')) {
    db.exec(
      `ALTER TABLE memory_entries ADD COLUMN origin TEXT NOT NULL DEFAULT 'user'
       CHECK (origin IN ('user', 'worker'))`,
    )
  }
}

/**
 * v3 → v4：`memory_op_log.trigger_source` 增加 `'bootstrap'`。
 *
 * SQLite 不支持修改 CHECK 约束，只能重建表。幂等：以现有 DDL 是否已含 `'bootstrap'` 判定。
 * 流水是只追加的审计数据，必须原样搬过去（列名与顺序固定）。
 */
function migrateV3ToV4(db: DatabaseSync, scope: MemoryScope): void {
  const row = db
    .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memory_op_log'`)
    .get() as { sql?: string } | undefined
  if (!row?.sql || row.sql.includes("'bootstrap'")) return

  const buckets = scope === 'L1' ? L1_BUCKETS : L2_BUCKETS
  const bucketList = buckets.map((b) => `'${b}'`).join(', ')

  db.exec(`
    CREATE TABLE memory_op_log_v4 (
      op_id             TEXT PRIMARY KEY,
      batch_id          TEXT NOT NULL,
      bucket            TEXT NOT NULL CHECK (bucket IN (${bucketList})),
      op_type           TEXT NOT NULL CHECK (op_type IN ('add', 'merge', 'supersede', 'invalidate')),
      entry_key         TEXT NOT NULL,
      affected_entry_id TEXT,
      trigger_source    TEXT NOT NULL CHECK (trigger_source IN (
        'task_lifecycle', 'task_close', 'maintenance', 'l2_rollup', 'manual', 'bootstrap'
      )),
      payload_json      TEXT NOT NULL,
      before_json       TEXT,
      created_at        TEXT NOT NULL
    );

    INSERT INTO memory_op_log_v4 (
      op_id, batch_id, bucket, op_type, entry_key, affected_entry_id,
      trigger_source, payload_json, before_json, created_at
    )
    SELECT
      op_id, batch_id, bucket, op_type, entry_key, affected_entry_id,
      trigger_source, payload_json, before_json, created_at
    FROM memory_op_log;

    DROP TABLE memory_op_log;
    ALTER TABLE memory_op_log_v4 RENAME TO memory_op_log;
    CREATE INDEX IF NOT EXISTS idx_memory_op_log_lookup
      ON memory_op_log(bucket, created_at);
  `)
}

export function initializeMemoryDb(
  db: DatabaseSync,
  scope: MemoryScope,
  busyTimeoutMs = 5000,
): void {
  const timeout = Math.max(0, Math.floor(busyTimeoutMs))
  // 迁移期间需要临时关闭外键（重建表），PRAGMA 必须在事务之外执行。
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF; PRAGMA busy_timeout = ${timeout};`)
  try {
    db.exec(buildMemorySchemaSql(scope))
    migrateV1ToV2(db, scope)
    migrateV3ToV4(db, scope)
  } finally {
    db.exec('PRAGMA foreign_keys = ON')
  }

  db.prepare(
    `INSERT INTO memory_schema_meta (key, value) VALUES ('schema_version', ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  ).run(String(CURRENT_MEMORY_SCHEMA_VERSION))
  db.prepare(`INSERT OR IGNORE INTO memory_schema_meta (key, value) VALUES ('scope', ?)`).run(
    scope,
  )
}
