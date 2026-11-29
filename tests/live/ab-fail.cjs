/** 打印指定文件中所有失败用例的 rep 明细（UTF-8 安全）。
 * 用法：node ab-fail.cjs <json 路径> [id...]
 */
const fs = require('fs')
const file = process.argv[2]
const ids = process.argv.slice(3)
const rows = JSON.parse(fs.readFileSync(file, 'utf8'))
const targets = rows.filter((r) => (ids.length ? ids.includes(r.id) : !r.pass))
for (const r of targets) {
  console.log(`\n=== ${r.id} pass=${r.pass} ${r.title}`)
  console.log(`detail: ${r.detail}`)
  for (const [i, rep] of (r.reps || []).entries()) {
    console.log(`  rep${i + 1} pass=${rep.pass} jsonOk=${rep.jsonOk} reasonLen=${rep.reasonLen}`)
    console.log(`    fp=${rep.fingerprint}`)
    if (!rep.pass) console.log(`    dt=${rep.detail}`)
  }
}
