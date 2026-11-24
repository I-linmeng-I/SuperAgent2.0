/**
 * RW 探针 —— 实测 Copilot SDK 能否「按轮回退」（rewind / truncate）。
 *
 * 背景：CLI 命令行面（`copilot --help`、`copilot sessions --help`）没有任何
 * rewind / undo / rollback / truncate 开关，`CopilotSession` 的公开方法也没有。
 * 但 `session.rpc.history` 暴露了 `listRewindPoints` / `previewRewind` /
 * `rewind` / `truncate`。本探针验证这些 RPC 在运行时是否真的可用。
 *
 * 运行：npx tsx tests/live/rewind-probe.ts
 * 只跑部分：npx tsx tests/live/rewind-probe.ts RW-01 RW-03
 * 指定模型：PROBE_MODEL=<modelId> npx tsx tests/live/rewind-probe.ts
 *
 * 需要真实 BYOK 凭据（`data/config.json` 的 providers）。不伪造任何结果：
 * 拿不到就记 UNCONFIRMED 并原样打印异常。
 *
 * 状态语义：
 * - PASS        预期行为成立
 * - FAIL        预期行为不成立
 * - UNCONFIRMED 证据不足
 * - SKIP        未被选中
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { CopilotClient, RuntimeConnection } from '@microsoft/copilot-sdk'
import type { CopilotSession } from '@microsoft/copilot-sdk'

import { loadWorkspaceConfig } from '../../src/config/global.js'
import { createHarnessClient } from '../../src/harness/copilot/index.js'
import type { InferenceSpec } from '../../src/harness/types.js'

type Status = 'PASS' | 'FAIL' | 'UNCONFIRMED' | 'SKIP'

interface Result {
  id: string
  title: string
  status: Status
  evidence: string
}

interface ProviderCfg {
  baseUrl: string
  type: string
  apiKey: string
  models: string[]
}

const results: Result[] = []
const selected = process.argv.slice(2).filter((a) => a.startsWith('RW-'))

function record(id: string, title: string, status: Status, evidence: string): void {
  results.push({ id, title, status, evidence })
  console.log(`[${status}]`.padEnd(15) + `${id}  ${title}`)
  console.log(`               ${evidence}`)
}

function errText(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    return `${error.name}: ${error.message}${code !== undefined ? ` (code=${String(code)})` : ''}`
  }
  return String(error)
}

function clip(text: string, max = 300): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

async function runCase(id: string, title: string, fn: () => Promise<void>): Promise<void> {
  if (selected.length > 0 && !selected.includes(id)) {
    record(id, title, 'SKIP', '未在命令行选中')
    return
  }
  console.log(`\n── ${id} ${title} ──`)
  try {
    await fn()
  } catch (error) {
    record(id, title, 'FAIL', `用例自身抛出 → ${clip(errText(error), 600)}`)
  }
}

async function main(): Promise<void> {
  console.log('=== Copilot SDK rewind 实测探针 ===\n')

  process.on('unhandledRejection', (reason) => {
    console.log(`[WARN] 未处理的 Promise 拒绝（已忽略）: ${clip(errText(reason), 200)}`)
  })

  const { global } = await loadWorkspaceConfig()
  const providers = (global.providers ?? {}) as Record<string, ProviderCfg>
  const providerName = Object.keys(providers)[0]
  if (!providerName) throw new Error('data/config.json 未配置任何 provider，探针无法运行')
  const provider = providers[providerName]
  if (!provider) throw new Error(`provider "${providerName}" 读不到`)
  const declared = provider.models ?? []
  if (declared.length === 0) throw new Error(`provider "${providerName}" 未列出任何模型`)
  const preferred = process.env.PROBE_MODEL
  const modelCandidates =
    preferred === undefined ? declared : [preferred, ...declared.filter((m) => m !== preferred)]
  let modelId = modelCandidates[0] ?? ''
  console.log(`provider=${providerName} candidates=${modelCandidates.join(',')}\n`)

  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'rewind-probe-'))
  console.log(`COPILOT_HOME=${tmpHome}\n`)

  const client = new CopilotClient({
    mode: 'empty',
    runtime: RuntimeConnection.forInProcess({ baseDirectory: tmpHome }),
  })

  await client.start()
  console.log('client.start() 成功\n')

  const byok = (id: string) => ({
    providers: [
      { name: providerName, type: provider.type, baseUrl: provider.baseUrl, apiKey: provider.apiKey },
    ],
    models: [{ id, provider: providerName, name: id, wireModel: id }],
    defaultProvider: providerName,
  })

  const sessionOptions = (id: string, track: boolean) => ({
    model: id,
    inference: byok(id),
    tools: { availableTools: [] as string[] },
    github: { capi: { enabled: false } },
    ...(track ? { filesystem: { trackFileChanges: true } } : {}),
  })

  // ── 选模型 ─────────────────────────────────────────────────────────
  let resolved: string | null = null
  for (const candidate of modelCandidates) {
    try {
      const probe = await client.createSession(sessionOptions(candidate, false))
      try {
        await probe.sendAndWait('只回复两个字：可用', 45_000)
        resolved = candidate
        break
      } finally {
        await probe.disconnect()
      }
    } catch (error) {
      console.log(`模型不可用: ${candidate} → ${clip(errText(error), 200)}`)
    }
  }
  if (resolved === null) {
    record('RW-00', '至少一个候选模型可用', 'FAIL', `候选全部不可用: ${modelCandidates.join(', ')}`)
    const stopErrors = await client.stop()
    for (const e of stopErrors) console.log(`  - ${errText(e)}`)
    await fs.rm(tmpHome, { recursive: true, force: true })
    process.exitCode = 1
    return
  }
  modelId = resolved
  console.log(`模型可用: ${modelId}\n`)

  // ── 共享会话：3 轮根 turn，开文件变更捕获 ──────────────────────────
  const session: CopilotSession = await client.createSession(sessionOptions(modelId, true))
  console.log(`会话: ${session.sessionId}`)

  const prompts = ['只回复：一', '只回复：二', '只回复：三']
  for (const p of prompts) {
    await session.sendAndWait(p, 120_000)
    console.log(`  已发送: ${p}`)
  }
  const eventsAfter3 = (await session.getEvents()).length
  console.log(`3 轮后事件数: ${eventsAfter3}\n`)

  try {
    // ── RW-01: listRewindPoints 是否可用 ────────────────────────────
    await runCase('RW-01', 'listRewindPoints 列出根 user turn', async () => {
      const res = await session.rpc.history.listRewindPoints()
      const n = res.points.length
      const texts = res.points.map((p) => clip(p.userMessage, 20)).join(' | ')
      record(
        'RW-01',
        'listRewindPoints 列出根 user turn',
        n === 3 ? 'PASS' : 'FAIL',
        `points=${n} unavailableReason=${res.unavailableReason ?? '(none)'} ` +
          `fileChangeTrackingEnabled=${res.fileChangeTrackingEnabled} msgs=[${texts}]`,
      )
    })

    // ── RW-02: previewRewind 返回文件预览 ───────────────────────────
    await runCase('RW-02', 'previewRewind 返回预览', async () => {
      const points = (await session.rpc.history.listRewindPoints()).points
      const last = points[points.length - 1]
      if (last === undefined) {
        record('RW-02', 'previewRewind 返回预览', 'UNCONFIRMED', '没有可回退点')
        return
      }
      const res = await session.rpc.history.previewRewind({ eventId: last.eventId })
      record(
        'RW-02',
        'previewRewind 返回预览',
        res.available ? 'PASS' : 'FAIL',
        `available=${res.available} reason=${res.reason ?? '(none)'} fileCount=${res.fileCount}`,
      )
    })

    // ── RW-03: rewind 回退到第 2 轮（conversation-only） ────────────
    await runCase('RW-03', 'rewind 回退到第 2 轮（仅会话）', async () => {
      const points = (await session.rpc.history.listRewindPoints()).points
      const second = points[1]
      if (second === undefined) {
        record('RW-03', 'rewind 回退到第 2 轮（仅会话）', 'UNCONFIRMED', `只有 ${points.length} 个回退点`)
        return
      }
      const before = (await session.getEvents()).length
      const res = await session.rpc.history.rewind({
        eventId: second.eventId,
        mode: 'conversation',
      })
      const after = (await session.getEvents()).length
      record(
        'RW-03',
        'rewind 回退到第 2 轮（仅会话）',
        res.outcome === 'success' && after < before ? 'PASS' : 'FAIL',
        `outcome=${res.outcome} eventsRemoved=${res.eventsRemoved ?? '(n/a)'} ` +
          `before=${before} after=${after} error=${res.error ?? '(none)'}`,
      )
    })

    // ── RW-04: 回退后会话仍可继续对话 ───────────────────────────────
    await runCase('RW-04', '回退后会话仍可继续', async () => {
      const pointsBefore = (await session.rpc.history.listRewindPoints()).points.length
      let ok = false
      let reply = ''
      try {
        const res = await session.sendAndWait('只回复：四', 120_000)
        reply = clip(String((res as { data?: { content?: string } } | undefined)?.data?.content ?? ''), 40)
        ok = true
      } catch (error) {
        reply = `抛错 ${clip(errText(error), 160)}`
      }
      const pointsAfter = (await session.rpc.history.listRewindPoints()).points.length
      record(
        'RW-04',
        '回退后会话仍可继续',
        ok && pointsAfter === pointsBefore + 1 ? 'PASS' : 'FAIL',
        `reply="${reply}" points ${pointsBefore} → ${pointsAfter}`,
      )
    })

    // ── RW-05: history.truncate 直接可用（不经 rewind） ─────────────
    await runCase('RW-05', 'history.truncate 直接可用', async () => {
      const points = (await session.rpc.history.listRewindPoints()).points
      const last = points[points.length - 1]
      if (last === undefined || points.length < 2) {
        record('RW-05', 'history.truncate 直接可用', 'UNCONFIRMED', `只有 ${points.length} 个回退点`)
        return
      }
      const before = (await session.getEvents()).length
      const res = await session.rpc.history.truncate({ eventId: last.eventId })
      const after = (await session.getEvents()).length
      record(
        'RW-05',
        'history.truncate 直接可用',
        res.eventsRemoved > 0 && after < before ? 'PASS' : 'FAIL',
        `eventsRemoved=${res.eventsRemoved} before=${before} after=${after} ` +
          `checkpointCleanupFailed=${res.checkpointCleanupFailed ?? false}`,
      )
    })
  } finally {
    try {
      await session.disconnect()
    } catch {
      /* 清理失败不影响判定 */
    }
  }

  // ── RW-06: 未开 trackFileChanges 的会话，会话级回退仍可用 ─────────
  await runCase('RW-06', '未开文件捕获时会话级回退仍可用', async () => {
    const plain = await client.createSession(sessionOptions(modelId, false))
    try {
      await plain.sendAndWait('只回复：甲', 120_000)
      await plain.sendAndWait('只回复：乙', 120_000)
      const res = await plain.rpc.history.listRewindPoints()
      const points = res.points
      const first = points[0]
      if (first === undefined) {
        record(
          'RW-06',
          '未开文件捕获时会话级回退仍可用',
          'FAIL',
          `points=0 trackingEnabled=${res.fileChangeTrackingEnabled} reason=${res.unavailableReason ?? '(none)'}`,
        )
        return
      }
      const rw = await plain.rpc.history.rewind({ eventId: first.eventId, mode: 'conversation' })
      record(
        'RW-06',
        '未开文件捕获时会话级回退仍可用',
        rw.outcome === 'success' ? 'PASS' : 'FAIL',
        `points=${points.length} trackingEnabled=${res.fileChangeTrackingEnabled} ` +
          `outcome=${rw.outcome} eventsRemoved=${rw.eventsRemoved ?? '(n/a)'}`,
      )
    } finally {
      await plain.disconnect()
    }
  })

  // ── RW-07: 走执行层 SessionHandle 的回退封装 ────────────────────────
  await runCase('RW-07', '执行层 SessionHandle 回退封装可用', async () => {
    const layerHome = await fs.mkdtemp(path.join(os.tmpdir(), 'rewind-probe-layer-'))
    const harness = createHarnessClient({ baseDirectory: layerHome })
    const spec = { model: modelId, availableTools: [] as string[], trackFileChanges: true }
    try {
      const handle = await harness.createSession(spec, byok(modelId) as unknown as InferenceSpec)
      for (const p of ['只回复：一', '只回复：二', '只回复：三']) {
        await handle.send(p, { timeoutMs: 120_000 })
      }
      const pts = await handle.listRewindPoints()
      const second = pts.points[1]
      if (second === undefined) {
        record(
          'RW-07',
          '执行层 SessionHandle 回退封装可用',
          'UNCONFIRMED',
          `points=${pts.points.length} trackingEnabled=${pts.fileChangeTrackingEnabled} ` +
            `reason=${pts.unavailableReason ?? '(none)'}`,
        )
        return
      }
      const rw = await handle.rewind(second.eventId)
      const reply = await handle.send('只回复：四', { timeoutMs: 120_000 })
      const ok = rw.outcome === 'success' && (rw.eventsRemoved ?? 0) > 0 && !reply.timedOut
      record(
        'RW-07',
        '执行层 SessionHandle 回退封装可用',
        ok ? 'PASS' : 'FAIL',
        `points=${pts.points.length} outcome=${rw.outcome} eventsRemoved=${rw.eventsRemoved ?? '(n/a)'} ` +
          `rewindError=${rw.error ?? '(none)'} 回退后回复="${clip(reply.text ?? '', 20)}" ` +
          `timedOut=${reply.timedOut}`,
      )
      await handle.disconnect()
    } finally {
      const stopErrors = await harness.stop()
      for (const e of stopErrors) console.log(`  - ${errText(e)}`)
      await fs.rm(layerHome, { recursive: true, force: true })
    }
  })

  // ── 汇总 ──────────────────────────────────────────────────────────
  console.log('\n=== 汇总 ===')
  for (const r of results) console.log(`[${r.status}] ${r.id} ${r.title}`)
  const failed = results.filter((r) => r.status === 'FAIL').length
  const unconfirmed = results.filter((r) => r.status === 'UNCONFIRMED').length
  console.log(`\nPASS=${results.filter((r) => r.status === 'PASS').length} FAIL=${failed} UNCONFIRMED=${unconfirmed}`)
  if (failed > 0) process.exitCode = 1

  try {
    const stopErrors = await client.stop()
    for (const e of stopErrors) console.log(`  - ${errText(e)}`)
  } catch (error) {
    console.log(`client.stop() 异常: ${errText(error)}`)
  }
  await fs.rm(tmpHome, { recursive: true, force: true })
}

await main()
