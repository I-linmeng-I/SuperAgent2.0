/**
 * L1 / L2 常驻记忆库 SQLite DDL 初始化（v2 全新 schema，无旧版本迁移包袱）。
 *
 * 边界：只负责建表与约束，不含业务逻辑。
 */

import type { DatabaseSync } from 'node:sqlite'
import { L1_BUCKETS, L2_BUCKETS, type MemoryScope } from './types.js'

export const CURRENT_MEMORY_SCHEMA_VERSION = 5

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
  cvrs0r_value TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY (bucket, source_key)
);
`
}

export function initializeMemoryDb(
  db: DatabaseSync,
  scope: MemoryScope,
  busyTimeoutMs = 5000,
): void {
  const timeout = Math.max(0, Math.floor(busyTimeoutMs))
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${timeout};`)
  db.exec(buildMemorySchemaSql(scope))

  db.prepare(
    `INSERT INTO memory_schema_meta (key, value) VALUES ('schema_version', ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  ).run(String(CURRENT_MEMORY_SCHEMA_VERSION))
  db.prepare(`INSERT OR IGNORE INTO memory_schema_meta (key, value) VALUES ('scope', ?)`).run(
    scope,
  )
}
