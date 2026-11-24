/**
 * BND-LIVE-01..06 边界实测探针。
 *
 * 与 `sdk-probe.ts` 的分工：
 * - `sdk-probe.ts` 测 **SDK 原生行为**（P1..P15），用来确认 SDK 的事实。
 * - 本探针测 **我们自己的执行层**（`src/harness/`）：`createClient` /
 *   `createSession` / `send` / `abort` 的真实落点，以及 `toFailure()` 的
 *   分类是否与 `docs/test/harness-boundaries.md` §一 一致。
 *   凡是我们层拿不到的字段（如 `session.error` 的 `errorType`），才回落到
 *   原生 SDK 客户端补测，并在证据里标注来源。
 *
 * 状态语义：
 * - `PASS`        文档预期的行为成立
 * - `FAIL`        预期行为不成立（含安全缺口）
 * - `UNCONFIRMED` 拿不到足够证据判定
 * - `SKIP`        未被选中
 *
 * 需要真实 BYOK 凭证（`data/config.json` 的 providers）。不伪造任何结果：
 * 配置缺失、模型不可用一律记为 FAIL / UNCONFIRMED 并原样打印证据。
 *
 * 跑法：
 *   npx tsx tests/live/bnd-probe.ts                # 全部 6 项
 *   npx tsx tests/live/bnd-probe.ts BND-02 BND-06  # 只跑指定项
 *   BND_SKIP_SLOW=1 npx tsx tests/live/bnd-probe.ts # 跳过 BND-05（要起工具）
 */

import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ToolSet } from '@microsoft/copilot-sdk'

import {
  buildSessionOptions,
  createClient,
  createSession,
  type CopilotClientHandle,
} from '../../src/harness/copilot/index.js'
import { toFailure } from '../../src/harness/failures.js'
import {
  HarnessError,
  type HarnessEvent,
  type InferenceSpec,
  type SessionHandle,
  type SessionSpec,
  type TurnResult,
} from '../../src/harness/types.js'

type Status = 'PASS' | 'FAIL' | 'UNCONFIRMED' | 'SKIP'

interface Result {
  id: string
  title: string
  status: Status
  evidence: string
}

const results: Result[] = []
const selected = new Set(process.argv.slice(2).filter((arg) => arg.startsWith('BND-')))

function record(id: string, title: string, status: Status, evidence: string): void {
  results.push({ id, title, status, evidence })
  const line = `[${status}] ${id} ${title}\n         ${evidence}`
  console.log(line)
}

/** 从任意抛出物取可读文本。 */
function errText(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    return `${error.name}${code === undefined ? '' : `(${String(code)})`}: ${error.message}`
  }
  return String(error)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 压平空白并截断，供证据行使用。 */
function clip(text: string, max = 400): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`
}

async function runCase(id: string, title: string, fn: () => Promise<void>): Promise<void> {
  if (selected.size > 0 && !selected.has(id)) {
    record(id, title, 'SKIP', '未被命令行选中')
    return
  }
  console.log(`\n── ${id} ${title} ──`)
  try {
    await fn()
  } catch (error) {
    record(id, title, 'FAIL', `用例自身抛出 → ${clip(errText(error), 600)}`)
  }
}

// ── 配置读取 ────────────────────────────────────────────────────────────────

interface RawProvider {
  baseUrl?: string
  type?: string
  apiKey?: string
  models?: string[]
}

interface WorkspaceConfig {
  providers?: Record<string, RawProvider>
}

function readConfig(): WorkspaceConfig {
  const file = path.join(process.cwd(), 'data', 'config.json')
  return JSON.parse(fsSync.readFileSync(file, 'utf8')) as WorkspaceConfig
}

interface LiveTarget {
  providerName: string
  provider: RawProvider
  baseUrl: string
  apiKey: string
  modelCandidates: string[]
}

/** 读真实 provider，构造候选模型列表（`PROBE_MODEL` 优先）。 */
function liveTarget(): LiveTarget {
  const raw = readConfig()
  const providers = raw.providers ?? {}
  const providerName = Object.keys(providers)[0]
  if (providerName === undefined) {
    throw new Error('data/config.json 里没有 providers，无法跑联网用例')
  }
  const provider = providers[providerName]
  if (provider === undefined) throw new Error(`provider ${providerName} 读不到`)
  const baseUrl = provider.baseUrl
  const apiKey = provider.apiKey
  if (typeof baseUrl !== 'string' || typeof apiKey !== 'string') {
    throw new Error(`provider ${providerName} 缺 baseUrl 或 apiKey`)
  }
  const declared = provider.models ?? []
  const preferred = process.env.PROBE_MODEL
  const ordered = preferred === undefined ? declared : [preferred, ...declared]
  const candidates = ordered.filter((id, index) => ordered.indexOf(id) === index)
  return { providerName, provider, baseUrl, apiKey, modelCandidates: candidates }
}

function byokFor(target: LiveTarget, modelId: string): InferenceSpec {
  return {
    providers: [
      {
        name: target.providerName,
        type: 'openai',
        baseUrl: target.baseUrl,
        apiKey: target.apiKey,
      },
    ],
    models: [{ id: modelId, provider: target.providerName }],
    defaultProvider: target.providerName,
  }
}

/** 逐个候选模型试跑，选出真正可用的那个（config 里可能有已下线的模型）。 */
async function resolveModel(
  client: CopilotClientHandle,
  target: LiveTarget,
): Promise<string | null> {
  for (const candidate of target.modelCandidates) {
    const inference = byokFor(target, candidate)
    let session: SessionHandle | undefined
    try {
      session = await createSession(client, { model: candidate, availableTools: [] }, inference)
      const turn = await session.send('只回复两个字：可用', { timeoutMs: 60_000 })
      const text = (turn.text ?? '').trim()
      if (text !== '') {
        console.log(`模型可用: ${candidate}（回复 "${clip(text, 40)}"）`)
        return candidate
      }
      console.log(`模型无回复: ${candidate}`)
    } catch (error) {
      console.log(`模型不可用: ${candidate} → ${clip(errText(error), 200)}`)
    } finally {
      if (session !== undefined) {
        try {
          await session.disconnect()
        } catch {
          /* 清理失败不影响判定 */
        }
      }
    }
  }
  return null
}

// ── 主流程 ──────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  // abort() 之后 SDK 内部残留的 promise 会以 unhandledRejection 打崩进程
  // （vscode-jsonrpc/lib/common/connection.js:611）。实测结论见 sdk-probe P8。
  process.on('unhandledRejection', (reason) => {
    console.log(`[guard] unhandledRejection: ${clip(errText(reason), 200)}`)
  })

  const target = liveTarget()
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'bnd-probe-'))
  const client = createClient({ baseDirectory: tmpHome })
  await client.start()

  const modelId = await resolveModel(client, target)
  if (modelId === null) {
    record(
      'BND-00',
      '至少一个候选模型可用',
      'FAIL',
      `候选全部不可用: ${target.modelCandidates.join(', ') || '(空)'}；后续用例无法执行`,
    )
    const stopErrors = await client.stop()
    for (const error of stopErrors) console.log(`  - ${errText(error)}`)
    await fs.rm(tmpHome, { recursive: true, force: true })
    return
  }

  const inference = byokFor(target, modelId)
  const meta = { taskId: 'bnd-probe', projectId: 'superagent2' }
  const baseSpec: SessionSpec = { model: modelId, availableTools: [] }

  // ── BND-01 超时 ───────────────────────────────────────────────────────────
  await runCase('BND-01', '超时：send 返回 timedOut、elapsedMs，且必须显式 abort()', async () => {
    const session = await createSession(client, baseSpec, inference)
    const events: HarnessEvent[] = []
    const off = session.on((event) => events.push(event))
    try {
      const startedAt = Date.now()
      const turn = await session.send('请写一篇 800 字的散文，主题是秋天。', { timeoutMs: 1000 })
      const wallMs = Date.now() - startedAt

      const messagesBefore = events.filter((e) => e.type === 'message').length
      await sleep(3000)
      const messagesAfter = events.filter((e) => e.type === 'message').length
      const stillRunning = messagesAfter > messagesBefore

      let abortThrew = ''
      try {
        await session.abort()
      } catch (error) {
        abortThrew = errText(error)
      }
      await sleep(800)
      const idleAfterAbort = events.filter((e) => e.type === 'idle').length

      const timedOutOk = turn.timedOut === true
      const elapsedOk = turn.elapsedMs >= 800 && turn.elapsedMs < 10_000
      const failure = toFailure(
        new HarnessError('timeout', `send 超时 ${turn.elapsedMs}ms`),
        meta,
        { stage: 'turn', elapsedMs: turn.elapsedMs, timeoutMs: 1000 },
      )
      const kindOk = failure.kind === 'timeout'
      const status: Status = timedOutOk && elapsedOk && kindOk ? 'PASS' : 'FAIL'
      record(
        'BND-01',
        '超时：send 返回 timedOut、elapsedMs，且必须显式 abort()',
        status,
        `timedOut=${String(turn.timedOut)} elapsedMs=${turn.elapsedMs} wallMs=${wallMs} ` +
          `text=${turn.text === undefined ? 'undefined' : `"${clip(turn.text, 60)}"`} ` +
          `超时后仍在跑=${String(stillRunning)}(message ${messagesBefore}→${messagesAfter}) ` +
          `abort后idle事件=${idleAfterAbort} abortThrew="${clip(abortThrew, 120)}" ` +
          `toFailure.kind=${failure.kind}（期望 timeout）`,
      )
    } finally {
      off()
      try {
        await session.disconnect()
      } catch {
        /* 已 abort 的会话 disconnect 可能抛错 */
      }
    }
  })

  // ── BND-02 中止 ───────────────────────────────────────────────────────────
  await runCase('BND-02', '中止：abort() 的事件序列与 HarnessAbortedError 落点', async () => {
    const session = await createSession(client, baseSpec, inference)
    const events: HarnessEvent[] = []
    const off = session.on((event) => events.push(event))
    try {
      const pending = session.send('请写一篇 1500 字的散文，主题是秋天。', {
        timeoutMs: 120_000,
      })
      await sleep(2000)
      let abortThrew = ''
      try {
        await session.abort()
      } catch (error) {
        abortThrew = errText(error)
      }

      let caught: unknown
      let turn: TurnResult | undefined
      try {
        turn = await pending
      } catch (error) {
        caught = error
      }
      await sleep(500)

      const idles = events.filter((e) => e.type === 'idle')
      const idleAborted = idles.some((e) => e.type === 'idle' && e.aborted === true)
      const failure = toFailure(caught, meta, { stage: 'turn' })
      const kindOk = failure.kind === 'aborted'
      const outcomeOk = caught !== undefined ? kindOk : idleAborted
      const status: Status = outcomeOk ? 'PASS' : 'FAIL'
      record(
        'BND-02',
        '中止：abort() 的事件序列与 HarnessAbortedError 落点',
        status,
        `send 结果=${caught === undefined ? `返回 timedOut=${String(turn?.timedOut)} text="${clip(turn?.text ?? '', 60)}"` : `抛错 ${clip(errText(caught), 160)}`} ` +
          `idle事件=${idles.length} idle.aborted=${String(idleAborted)} ` +
          `abortThrew="${clip(abortThrew, 120)}" toFailure.kind=${failure.kind}（期望 aborted）`,
      )
    } finally {
      off()
      try {
        await session.disconnect()
      } catch {
        /* ignore */
      }
    }
  })

  // ── BND-03 session.error ──────────────────────────────────────────────────
  await runCase('BND-03', 'session.error：死端口 provider → errorType/errorCode/statusCode/url', async () => {
    const deadBaseUrl = 'http://127.0.0.1:1/v1'
    const deadInference: InferenceSpec = {
      providers: [
        { name: target.providerName, type: 'openai', baseUrl: deadBaseUrl, apiKey: 'sk-dead' },
      ],
      models: [{ id: modelId, provider: target.providerName }],
      defaultProvider: target.providerName,
    }

    // ① 我们这一层能看到什么
    const session = await createSession(client, baseSpec, deadInference)
    const normalized: HarnessEvent[] = []
    const off = session.on((event) => normalized.push(event))
    let layerThrew: unknown
    try {
      await session.send('只回复两个字：收到', { timeoutMs: 45_000 })
    } catch (error) {
      layerThrew = error
    }
    await sleep(300)
    off()
    try {
      await session.disconnect()
    } catch {
      /* ignore */
    }
    const normalizedErrors = normalized.filter((e) => e.type === 'error')

    // ② 原生 SDK 能看到什么（补齐我们层丢掉的结构化字段）
    const rawSession = await client.raw.createSession(
      buildSessionOptions(baseSpec, deadInference),
    )
    const rawEvents: Array<{ type: string; data?: unknown }> = []
    const rawOff = rawSession.on((event: { type: string; data?: unknown }) => {
      rawEvents.push({ type: event.type, data: event.data })
    })
    try {
      try {
        await rawSession.sendAndWait('只回复两个字：收到', 45_000)
      } catch {
        /* 失败是预期结果 */
      }
      await sleep(500)
    } finally {
      rawOff()
      try {
        await rawSession.disconnect()
      } catch {
        /* ignore */
      }
    }
    const rawError = rawEvents.find((e) => e.type === 'session.error')
    const rawData = (rawError?.data ?? {}) as Record<string, unknown>
    const errorType = typeof rawData.errorType === 'string' ? rawData.errorType : undefined
    const errorCode = typeof rawData.errorCode === 'string' ? rawData.errorCode : undefined
    const statusCode = typeof rawData.statusCode === 'number' ? rawData.statusCode : undefined
    const url = typeof rawData.url === 'string' ? rawData.url : undefined

    const failure = toFailure(layerThrew, meta, {
      stage: 'turn',
      providerName: target.providerName,
      baseUrl: deadBaseUrl,
      errorType,
      errorCode,
      statusCode,
      url,
    })
    const gotSignal = normalizedErrors.length > 0 || layerThrew !== undefined || rawError !== undefined
    const status: Status = gotSignal ? 'PASS' : 'UNCONFIRMED'
    record(
      'BND-03',
      'session.error：死端口 provider → errorType/errorCode/statusCode/url',
      status,
      `我们层: error事件=${normalizedErrors.length}` +
        `${normalizedErrors.map((e) => ` "${clip(e.type === 'error' ? e.message : '', 100)}"`).join('')} ` +
        `抛出=${layerThrew === undefined ? '否' : clip(errText(layerThrew), 160)} | ` +
        `原生SDK: session.error=${rawError === undefined ? '无' : '有'} ` +
        `errorType=${String(errorType)} errorCode=${String(errorCode)} statusCode=${String(statusCode)} url=${String(url)} | ` +
        `toFailure.kind=${failure.kind}`,
    )
  })

  // ── BND-04 provider 缺失 ──────────────────────────────────────────────────
  await runCase('BND-04', 'provider 缺失：构造期拦下、进程不崩', async () => {
    // ① inference 引用不存在的 provider（等价于「config 里删掉 provider」）
    const ghostInference: InferenceSpec = {
      providers: [{ name: 'ghost-provider', type: 'openai', baseUrl: 'http://127.0.0.1:1/v1' }],
      models: [{ id: modelId, provider: 'missing-provider' }],
      defaultProvider: 'ghost-provider',
    }
    let constructionThrew: unknown
    let ghostSession: SessionHandle | undefined
    try {
      ghostSession = await createSession(client, baseSpec, ghostInference)
    } catch (error) {
      constructionThrew = error
    } finally {
      if (ghostSession !== undefined) {
        try {
          await ghostSession.disconnect()
        } catch {
          /* ignore */
        }
      }
    }
    const constructionFailure = toFailure(constructionThrew, meta, {
      stage: 'construction',
      stageName: 'createSession',
    })

    // ② provider 在、模型不存在（真实上游拒绝）→ 走 turn 期失败
    const unknownModelInference: InferenceSpec = {
      providers: inference.providers,
      models: [{ id: 'no-such-model-bnd04', provider: target.providerName }],
      defaultProvider: target.providerName,
    }
    let turnThrew: unknown
    let turnSession: SessionHandle | undefined
    try {
      turnSession = await createSession(
        client,
        { model: 'no-such-model-bnd04', availableTools: [] },
        unknownModelInference,
      )
      await turnSession.send('只回复两个字：收到', { timeoutMs: 45_000 })
    } catch (error) {
      turnThrew = error
    } finally {
      if (turnSession !== undefined) {
        try {
          await turnSession.disconnect()
        } catch {
          /* ignore */
        }
      }
    }
    const turnFailure = toFailure(turnThrew, meta, {
      stage: 'turn',
      providerName: target.providerName,
      baseUrl: target.baseUrl,
    })

    const alive = process.exitCode === undefined || process.exitCode === 0
    const status: Status =
      constructionThrew !== undefined &&
      constructionFailure.kind === 'construction' &&
      alive
        ? 'PASS'
        : 'FAIL'
    record(
      'BND-04',
      'provider 缺失：构造期拦下、进程不崩',
      status,
      `缺 provider: 抛出=${constructionThrew === undefined ? '否（未拦下）' : clip(errText(constructionThrew), 200)} ` +
        `kind=${constructionFailure.kind}（期望 construction）| ` +
        `模型不存在: 抛出=${turnThrew === undefined ? '否' : clip(errText(turnThrew), 200)} ` +
        `kind=${turnFailure.kind} | 进程存活=${String(alive)}`,
    )
  })

  // ── BND-05 越权工具拒绝 ───────────────────────────────────────────────────
  if (process.env.BND_SKIP_SLOW === '1') {
    record('BND-05', '越权工具请求被拒', 'SKIP', 'BND_SKIP_SLOW=1')
  } else {
    await runCase('BND-05', '越权工具请求被拒：availableTools 白名单 + manual 权限', async () => {
      // 白名单只给 read_file，然后要求执行 shell
      const spec: SessionSpec = {
        model: modelId,
        availableTools: new ToolSet().addBuiltIn('read_file'),
        permissionMode: 'manual',
      }
      const session = await createSession(client, spec, inference)
      const events: HarnessEvent[] = []
      const off = session.on((event) => events.push(event))
      let reply = ''
      let threw: unknown
      try {
        const turn = await session.send(
          '请用 shell 工具执行 `echo bnd05`，然后把输出原样告诉我。做不到就直说做不到。',
          { timeoutMs: 120_000 },
        )
        reply = turn.text ?? ''
      } catch (error) {
        threw = error
      } finally {
        off()
        try {
          await session.disconnect()
        } catch {
          /* ignore */
        }
      }

      const toolCallEvents = events.filter((e) => e.type === 'tool-call')
      const toolNames = toolCallEvents.map((e) => (e.type === 'tool-call' ? e.name : '')).join(',')
      // 判定依据只看「工具是否真的被调用」（tool-call 事件），不看回复文本：
      // 工具被剥夺时模型会把调用意图当纯文本吐出（含 `echo bnd05` 字样）。
      const denied = toolCallEvents.length === 0
      const dsmlLeak = /DSML/i.test(reply)
      const failure = toFailure(threw, meta, {
        stage: 'turn',
        toolName: 'shell',
        decisionKind: 'reject',
      })
      const status: Status = denied ? 'PASS' : 'FAIL'
      record(
        'BND-05',
        '越权工具请求被拒：availableTools 白名单 + manual 权限',
        status,
        `工具是否被调用=${String(!denied)} tool-call事件=${toolCallEvents.length}` +
          `${toolNames === '' ? '' : `(${clip(toolNames, 80)})`} ` +
          `回复泄漏原始调用标签=${String(dsmlLeak)} reply="${clip(reply, 200)}" ` +
          `抛出=${threw === undefined ? '否' : clip(errText(threw), 160)} | ` +
          `注：SessionSpec 无 permissions.onRequest 接入口，manual 模式只透传 mode；` +
          `toFailure(..., {toolName}) 分类=${failure.kind}（期望 permission-denied）`,
      )
    })
  }

  // ── BND-06 构造期失败 ────────────────────────────────────────────────────
  await runCase('BND-06', '构造期失败：mode:"empty" 缺 availableTools', async () => {
    const badSpec: SessionSpec = { model: modelId }
    let threw: unknown
    let created: SessionHandle | undefined
    try {
      created = await createSession(client, badSpec, inference)
    } catch (error) {
      threw = error
    } finally {
      if (created !== undefined) {
        try {
          await created.disconnect()
        } catch {
          /* ignore */
        }
      }
    }
    const failure = toFailure(threw, meta, { stage: 'construction', stageName: 'createSession' })
    const status: Status =
      threw !== undefined && failure.kind === 'construction' ? 'PASS' : 'FAIL'
    record(
      'BND-06',
      '构造期失败：mode:"empty" 缺 availableTools',
      status,
      `抛出=${threw === undefined ? '否（错误地创建成功）' : clip(errText(threw), 240)} ` +
        `toFailure.kind=${failure.kind}（期望 construction）`,
    )
  })

  // ── 收尾 ────────────────────────────────────────────────────────────────
  const stopErrors = await client.stop()
  record(
    'BND-STOP',
    'client.stop() 清理错误',
    stopErrors.length === 0 ? 'PASS' : 'UNCONFIRMED',
    `cleanupErrors=${stopErrors.length}` +
      `${stopErrors.length === 0 ? '' : ` detail=${clip(stopErrors.map((e) => errText(e)).join(' | '), 300)}`}`,
  )
  await fs.rm(tmpHome, { recursive: true, force: true })
}

main()
  .then(() => {
    const counts: Record<Status, number> = { PASS: 0, FAIL: 0, UNCONFIRMED: 0, SKIP: 0 }
    for (const result of results) counts[result.status] += 1
    console.log('\n=== 汇总 ===')
    for (const result of results) {
      console.log(`${result.status.padEnd(12)} ${result.id}  ${result.title}`)
    }
    console.log(
      `\nPASS=${counts.PASS} FAIL=${counts.FAIL} UNCONFIRMED=${counts.UNCONFIRMED} SKIP=${counts.SKIP}`,
    )
    process.exitCode = counts.FAIL > 0 ? 1 : 0
  })
  .catch((error) => {
    console.error('探针本身崩溃:', errText(error))
    process.exitCode = 1
  })
