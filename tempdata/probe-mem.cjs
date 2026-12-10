// 一次性取证：打印 SkiAdventure 记忆库里所有 active 条目
const { DatabaseSync } = require('node:sqlite')
const db = new DatabaseSync('data/projects/SkiAdventure/memory.db', { readOnly: true })
const rows = db.prepare(
  "select bucket, entry_key, title, status, extra_json, updated_at from memory_entries where status = 'active' order by bucket, entry_key",
).all()
console.log(JSON.stringify(rows, null, 1))
const hist = db.prepare(
  "select bucket, entry_key, title, status, invalidated_reason, updated_at from memory_entries where bucket = 'active-tasks' order by updated_at",
).all()
console.log('--- all active-tasks history ---')
console.log(JSON.stringify(hist, null, 1))
