/**
 * 中危「可靠性 / 数据一致性」+「解析兜底 / 明显编码缺陷」实测脚本。
 * 只读 src/，不修改任何源码；所有 fixture 落在 %TEMP%。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { initializeMemoryDb } from '../src/memory/schema.js'
import { SqliteMemoryStore } from '../src/memory/store.js'
import { createCommandPort } from '../src/flows/exec.js'

const root = mkdtempSync(join(tmpdir(), 'sa-verify2-'))
console.log(`fixture root: ${root}\n`)

// ─────────────────────────────────────────────────────────────
// [1] schema v1 → v2：dangling superseded_by → CHECK 违约 → DB 打不开
// ─────────────────────────────────────────────────────────────
console.log('[1] schema v1→v2，superseded_by 指向不存在的行')
{
  const dbPath = join(root, 'v1.db')
  const db = new DatabaseSync(dbPath)
  // 手工造一个 v1 形状的表（有 superseded_by，无 superseded_by_key / 无 origin）
  db.exec(`
    CREATE TABLE memory_entries (
      id                 TEXT PRIMARY KEY,
      bucket             TEXT NOT NULL,
      entry_key          TEXT NOT NULL,
      title              TEXT NOT NULL,
      body               TEXT NOT NULL,
      extra_json         TEXT,
      status             TEXT NOT NULL DEFAULT 'active',
      superseded_by      TEXT,
      invalidated_reason TEXT,
      proof_count        INTEGER NOT NULL DEFAULT 1,
      source_refs_json   TEXT NOT NULL,
      created_at         TEXT NOT NULL,
      updated_at         TEXT NOT NULL
    );
  `)
  // 一条 superseded 行，superseded_by 指向一个根本不存在的 id
  db.prepare(
    `INSERT INTO memory_entries
       (id, bucket, entry_key, title, body, extra_json, status, superseded_by,
        invalidated_reason, proof_count, source_refs_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL, 'superseded', ?, NULL, 1, '[]', ?, ?)`,
  ).run(
    'e1',
    'calibration',
    'project-position',
    't',
    'b',
    'ghost-id-that-does-not-exist',
    '2026-01-01T00:00:00Z',
    '2026-01-01T00:00:00Z',
  )
  db.close()

  try {
    const db2 = new DatabaseSync(dbPath)
    initializeMemoryDb(db2, 'L1')
    console.log('    → 迁移成功（问题不成立）')
    db2.close()
  } catch (err) {
    console.log(`    → 迁移抛错: ${(err as Error).message}`)
    // 再试一次打开，确认是否永久打不开
    try {
      const db3 = new DatabaseSync(dbPath)
      initializeMemoryDb(db3, 'L1')
      console.log('    → 二次打开成功（可恢复）')
      db3.close()
    } catch (err2) {
      console.log(`    → 二次打开仍失败: ${(err2 as Error).message}`)
    }
  }
}

// ─────────────────────────────────────────────────────────────
// [2] rowToOpLog：payload_json 是坏 JSON → 无兜底 throw
// ─────────────────────────────────────────────────────────────
console.log('\n[2] listOpLogs 读到坏 payload_json')
{
  const dataDir = join(root, 'mem2')
  const store = new SqliteMemoryStore({ dataDir })
  const db = store.openDb('L2') // 触发建表
  db.prepare(
    `INSERT INTO memory_op_log
       (op_id, batch_id, bucket, op_type, entry_key, affected_entry_id,
        trigger_source, payload_json, before_json, created_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?)`,
  ).run(
    'op1',
    'b1',
    'user-profile',
    'add',
    'k',
    'task_lifecycle',
    'this-is-not-json{{{',
    '2026-01-01T00:00:00Z',
  )
  try {
    const logs = store.listOpLogs('L2')
    console.log(`    → 返回 ${logs.length} 条（问题不成立）`)
  } catch (err) {
    console.log(`    → 抛错: ${(err as Error).constructor.name}: ${(err as Error).message}`)
  }
  store.closeAll()
}

// ─────────────────────────────────────────────────────────────
// [3] exec.ts：spawn 不存在的命令 → TDZ 是否触发？
// ─────────────────────────────────────────────────────────────
console.log('\n[3] exec.ts spawn 不存在的命令')
{
  const port = createCommandPort({})
  const result = await port.run({
    cmd: 'definitely-not-a-real-binary-xyz',
    args: [],
    cwd: root,
    timeoutMs: 5000,
  })
  console.log(
    `    → exitCode=${result.exitCode} rejected=${result.rejected ?? '-'} timedOut=${result.timedOut}`,
  )
}

// ─────────────────────────────────────────────────────────────
// [4] 端口越界：global 配置接受 99999/-1/0/1.5，listen 时才炸
// ─────────────────────────────────────────────────────────────
console.log('\n[4] 端口越界值落到 net.listen')
{
  const { createServer } = await import('node:net')
  for (const port of [99999, -1, 0, 1.5]) {
    await new Promise<void>((resolve) => {
      const server = createServer()
      server.once('error', (err: NodeJS.ErrnoException) => {
        console.log(`    port=${port} → listen 失败: ${err.code ?? err.message}`)
        resolve()
      })
      server.listen(port, '127.0.0.1', () => {
        const addr = server.address()
        console.log(`    port=${port} → listen 成功，实际端口=${typeof addr === 'object' && addr ? addr.port : addr}`)
        server.close(() => resolve())
      })
    })
  }
}

rmSync(root, { recursive: true, force: true })
console.log('\nDONE')
