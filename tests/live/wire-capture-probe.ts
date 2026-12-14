/**
 * Wire 抓包探针：起一个本地 http 中转，把 baseUrl 指过来，记录**真实请求体**。
 *
 * 目的（用户要求实测，猜测不算）：
 * 1. copilot 每轮请求是否都带 system？角色正文在历史里是否只有 1 份？
 * 2. codex / zcode 只拼首轮正文后，历史里正文份数是否随轮次线性增长（=每轮随历史重发）？
 *
 * 做法：不装证书、不做 MITM。三者都通过 `inference.providers[].baseUrl` 注入端点，
 * 改成 `http://127.0.0.1:<port>`，中转落盘请求体后原样转发到真实 baseUrl，响应（含 SSE）直接 pipe。
 *
 * 运行：npx tsx tests/live/wire-capture-probe.ts [copilot|codex]
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { createCodexClient } from '../../src/harness/codex/index.js'
import { createHarnessClient } from '../../src/harness/copilot/index.js'
import type { InferenceSpec, SessionSpec } from '../../src/harness/types.js'

const CANARY = `WIRECAP-${randomBytes(3).toString('hex')}`
/** 用接近真实角色正文的体量（~1.5KB），确保可识别且不会因太短被模型省略 */
const ROLE_BODY = `${CANARY}\n\n` + '你是 planner，逐条执行以下规则，不得改写。\n'.repeat(35)

const OUT_DIR = join(process.cwd(), 'tests', 'live', 'logs', `wire-capture-${new Date().toISOString().replace(/[:.]/g, '-')}`)

function byok(): { name: string; baseUrl: string; apiKey: string; type: 'openai'; model: string } {
  const raw = JSON.parse(readFileSync('data/config.json', 'utf8')) as {
    providers?: Record<string, { baseUrl?: string; type?: string; apiKey?: string }>
    models?: Array<{ id?: string; provider?: string }>
  }
  const preferred = process.env.PROBE_PROVIDER?.trim()
  const usable = (raw.models ?? []).filter((m) => {
    const cfg = m.provider ? raw.providers?.[m.provider] : undefined
    return Boolean(m.id && cfg?.baseUrl && cfg.apiKey)
  })
  const picked = (preferred && usable.find((m) => m.provider === preferred)) || usable[0]
  if (!picked?.id || !picked.provider) throw new Error('data/config.json 里没有可用 provider/model 组合')
  const cfg = raw.providers![picked.provider]!
  return {
    name: picked.provider,
    baseUrl: cfg.baseUrl!,
    apiKey: cfg.apiKey!,
    type: (cfg.type ?? 'openai') as 'openai',
    model: process.env.PROBE_MODEL ?? picked.id,
  }
}

interface Captured {
  seq: number
  method: string
  url: string
  body: unknown
  upstreamStatus?: number
}

const captured: Captured[] = []

/** 中转：落盘请求体 → 转发真实端点 → 响应原样 pipe */
async function startRelay(realBaseUrl: string, apiKey: string): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const target = new URL(realBaseUrl)
  const upstreamBase = `${target.origin}${target.pathname.replace(/\/$/, '')}`

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks)
      const seq = captured.length + 1
      let parsed: unknown = raw.toString('utf8')
      try {
        parsed = JSON.parse(raw.toString('utf8'))
      } catch {
        // 非 JSON（少见）就留原文
      }
      const record: Captured = { seq, method: req.method ?? 'GET', url: req.url ?? '/', body: parsed }
      captured.push(record)
      if ((req.url ?? '').includes('chat/completions') || (req.url ?? '').includes('responses')) {
        console.log(`[capture #${seq}] ${req.method} ${req.url}\n  ${inspect(parsed).split('\n').join('\n  ')}`)
      }

      const upstreamPath = `${upstreamBase}${req.url ?? '/'}`
      const upstreamUrl = new URL(upstreamPath)
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(req.headers)) {
        if (v === undefined) continue
        if (k === 'host' || k === 'content-length' || k === 'connection') continue
        headers[k] = Array.isArray(v) ? v.join(', ') : v
      }
      // 中转到真实端点时必须换成真 key：codex 的 BYOK 假 key 会被上游拒（401）
      if (apiKey) headers.authorization = `Bearer ${apiKey}`
      // 禁用上游压缩：中转要原样转发，不能把压缩字节当明文返回
      headers['accept-encoding'] = 'identity'
      headers['content-length'] = String(raw.length)

      const isHttps = upstreamUrl.protocol === 'https:'
      const requestImpl = isHttps ? httpsRequest : httpRequest
      const up = requestImpl(
        { hostname: upstreamUrl.hostname, port: upstreamUrl.port || (isHttps ? 443 : 80), path: `${upstreamUrl.pathname}${upstreamUrl.search}`, method: req.method, headers },
        (upRes) => {
          record.upstreamStatus = upRes.statusCode
          const outHeaders: Record<string, string | string[]> = {}
          for (const [k, v] of Object.entries(upRes.headers)) {
            if (v === undefined) continue
            if (k === 'transfer-encoding' || k === 'content-length' || k === 'connection') continue
            outHeaders[k] = v
          }
          res.writeHead(upRes.statusCode ?? 502, outHeaders)
          upRes.pipe(res)
        },
      )
      up.on('error', (error) => {
        console.log(`[relay] upstream error ${String(error)}`)
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: String(error) } }))
      })
      up.end(raw)
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/** 从请求体里数出：system 条数、system 是否含 canary、非 system 消息条数与 canary 份数 */
function inspect(body: unknown): string {
  if (body === null || typeof body !== 'object') return `非 JSON body: ${String(body).slice(0, 120)}`
  const b = body as Record<string, unknown>
  const lines: string[] = []

  // openai chat/completions 形态
  if (Array.isArray(b.messages)) {
    const msgs = b.messages as Array<{ role?: string; content?: unknown }>
    const count = (c: unknown): number => {
      const text = typeof c === 'string' ? c : JSON.stringify(c ?? '')
      let n = 0
      let i = text.indexOf(CANARY)
      while (i !== -1) {
        n += 1
        i = text.indexOf(CANARY, i + 1)
      }
      return n
    }
    const systems = msgs.filter((m) => m.role === 'system' || m.role === 'developer')
    const others = msgs.filter((m) => m.role !== 'system' && m.role !== 'developer')
    const sysHits = systems.reduce((n, m) => n + count(m.content), 0)
    const otherHits = others.reduce((n, m) => n + count(m.content), 0)
    lines.push(`messages=${msgs.length} system=${systems.length} sysCanary=${sysHits} 非systemCanary=${otherHits}`)
    lines.push(`  roles=${msgs.map((m) => m.role).join(',')}`)
    return lines.join('\n')
  }

  // openai responses 形态（codex）
  const instructions = typeof b.instructions === 'string' ? b.instructions : ''
  const input = Array.isArray(b.input) ? b.input : []
  const countAny = (v: unknown): number => {
    const text = typeof v === 'string' ? v : JSON.stringify(v ?? '')
    let n = 0
    let i = text.indexOf(CANARY)
    while (i !== -1) {
      n += 1
      i = text.indexOf(CANARY, i + 1)
    }
    return n
  }
  const instrHits = countAny(instructions)
  const inputHits = countAny(input)
  lines.push(`responses形态: instructions=${instructions.length}字 instrCanary=${instrHits} input条目=${input.length} inputCanary=${inputHits}`)
  lines.push(`  inputRoles=${input.map((i) => (i as { role?: string; type?: string }).role ?? (i as { type?: string }).type ?? '?').join(',')}`)
  return lines.join('\n')
}

async function runCopilot(): Promise<void> {
  const p = byok()
  console.log(`provider=${p.name} model=${p.model} 真实baseUrl=${p.baseUrl}`)
  const relay = await startRelay(p.baseUrl, p.apiKey)
  console.log(`中转=${relay.baseUrl}  canary=${CANARY}\n`)

  const inference: InferenceSpec = {
    providers: [{ name: p.name, type: p.type, baseUrl: relay.baseUrl, apiKey: p.apiKey }],
    models: [{ id: p.model, provider: p.name }],
    defaultProvider: p.name,
  }
  const spec: SessionSpec = {
    workingDirectory: process.cwd(),
    model: p.model,
    systemMessage: { mode: 'append', content: ROLE_BODY },
  }

  const client = createHarnessClient({ baseDirectory: join(homedir(), '.copilot'), mode: 'coding-agent' })
  const session = await client.createSession(spec, inference)
  try {
    for (const [i, prompt] of ['只回复 1', '只回复 2', '只回复 3'].entries()) {
      const before = captured.length
      const result = await session.send(prompt, { timeoutMs: 180_000 })
      const turns = captured.slice(before).filter((c) => c.url.includes('chat/completions') || c.url.includes('responses'))
      console.log(`=== copilot 第 ${i + 1} 轮 === 请求数=${captured.length - before} 主线请求=${turns.length}`)
      for (const t of turns) {
        console.log(`  #${t.seq} ${t.method} ${t.url} status=${t.upstreamStatus}`)
        console.log(`    ${inspect(t.body).split('\n').join('\n    ')}`)
      }
      console.log(`  model text=${JSON.stringify((result.text ?? '').slice(0, 60))}\n`)
    }
  } finally {
    await session.disconnect().catch(() => undefined)
    await client.stop().catch(() => undefined)
    await relay.close()
  }
}

async function runCodex(): Promise<void> {
  const p = byok()
  console.log(`provider=${p.name} model=${p.model} 真实baseUrl=${p.baseUrl}`)
  const relay = await startRelay(p.baseUrl, p.apiKey)
  console.log(`中转=${relay.baseUrl}  canary=${CANARY}\n`)

  const baseDir = join(process.cwd(), `tmp-wire-codex-${randomBytes(4).toString('hex')}`)
  const workdir = join(baseDir, 'work')
  mkdirSync(workdir, { recursive: true })

  // codex 只在「provider 同时给 apiKey 与 baseUrl」时才走 BYOK（`codex/options.ts`），
  // 因此这里用假 key 把端点抬到中转；上游能力不够不影响“抓请求体”这个目的。
  const inference: InferenceSpec = {
    defaultProvider: 'byok',
    providers: [{ name: 'byok', type: 'openai', baseUrl: relay.baseUrl, apiKey: 'probe-key' }],
    models: [{ id: p.model, provider: 'byok' }],
  }
  const spec: SessionSpec = {
    workingDirectory: workdir,
    model: p.model,
    availableTools: [],
    permissionMode: 'allow-all',
    systemMessage: { mode: 'append', content: ROLE_BODY },
  }

  const client = createCodexClient({ baseDirectory: baseDir, mode: 'coding-agent', baseEnv: { ...process.env } })
  const session = await client.createSession(spec, inference)
  try {
    for (const [i, prompt] of ['只回复 1', '只回复 2', '只回复 3'].entries()) {
      const before = captured.length
      const result = await session.send(prompt, { timeoutMs: 180_000 })
      console.log(`=== codex 第 ${i + 1} 轮 === 请求数=${captured.length - before}`)
      console.log(`  model text=${JSON.stringify((result.text ?? '').slice(0, 60))}\n`)
    }
  } finally {
    await session.disconnect().catch(() => undefined)
    await client.stop().catch(() => undefined)
    await relay.close()
  }
}

async function main(): Promise<void> {
  mkdirSync(OUT_DIR, { recursive: true })
  const which = process.argv[2] ?? 'copilot'
  try {
    if (which === 'copilot') await runCopilot()
    else if (which === 'codex') await runCodex()
    else throw new Error(`暂未实现: ${which}`)
  } finally {
    writeFileSync(join(OUT_DIR, 'capture.json'), JSON.stringify({ canary: CANARY, which, captured }, null, 2))
    console.log(`抓包落盘: ${join(OUT_DIR, 'capture.json')}  共 ${captured.length} 个请求`)
  }
}

void main().catch((error: unknown) => {
  console.error('探针失败：', error)
  process.exitCode = 1
})
