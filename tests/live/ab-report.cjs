/**
 * A/B 报告：对比两份 prompt-eval 结果 JSON。
 * 用法：node ab-report.cjs tests/live/logs/ab-b0-2026-11-27.json tests/live/logs/ab-b1-2026-11-27.json
 */
const fs = require('fs')

function load(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'))
}

function stats(rows, label) {
  const n = rows.length
  const pass = rows.filter((r) => r.pass).length
  let reps = 0
  let jsonOk = 0
  let stable = 0
  const lat = []
  for (const r of rows) {
    lat.push(r.ms)
    const rs = r.reps || []
    reps += rs.length
    jsonOk += rs.filter((x) => x.jsonOk).length
    if (new Set(rs.map((x) => x.fingerprint)).size === 1) stable++
  }
  lat.sort((a, b) => a - b)
  const reasons = rows.flatMap((r) => (r.reps || []).map((x) => x.reasonLen)).filter((n) => n >= 0)
  reasons.sort((a, b) => a - b)
  return {
    label,
    cases: n,
    pass,
    'JSON合法率%': Number(((jsonOk / reps) * 100).toFixed(1)),
    '三次一致率%': Number(((stable / n) * 100).toFixed(1)),
    '中位耗时ms': lat[Math.floor(n / 2)],
    '均耗时ms': Math.round(lat.reduce((a, b) => a + b, 0) / n),
    'reason中位': reasons.length ? reasons[Math.floor(reasons.length / 2)] : 0,
    'reason超80字%': reasons.length
      ? Number((((reasons.filter((x) => x > 80).length / reasons.length) * 100).toFixed(1)))
      : 0,
    'reason最长': reasons.length ? reasons[reasons.length - 1] : 0,
  }
}

const [p0, p1] = process.argv.slice(2)
const b0 = load(p0)
const b1 = load(p1)
console.table([stats(b0, 'B0 第二人称'), stats(b1, 'B1 第一人称')])

const d0 = new Set(b0.filter((r) => !r.pass).map((r) => r.id))
const d1 = new Set(b1.filter((r) => !r.pass).map((r) => r.id))
const regress = [...d1].filter((x) => !d0.has(x))
console.log('B0 失败:', [...d0].join(',') || '无')
console.log('B1 失败:', [...d1].join(',') || '无')
console.log('仅 B1 失败（回归）:', regress.join(',') || '无')

const unstable0 = b0.filter((r) => new Set((r.reps || []).map((x) => x.fingerprint)).size > 1).map((r) => r.id)
const unstable1 = b1.filter((r) => new Set((r.reps || []).map((x) => x.fingerprint)).size > 1).map((r) => r.id)
console.log('B0 三次不一致:', unstable0.join(',') || '无')
console.log('B1 三次不一致:', unstable1.join(',') || '无')
