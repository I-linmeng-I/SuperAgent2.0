/**
 * Codex 上下文压缩 A/B 探针（真实外部连接，不进离线测试）。
 *
 * 目的：验证 BYOK 下 Codex 的自动压缩走「远程压缩 v2」还是「本地压缩」。
 *  - bug 情形：不注入 provider 覆盖（= 修复前的行为）→ 期望复现
 *    `Error running remote compact task: ... exactly one compaction output item ...`
 *  - fix 情形：注入 `buildCodexProviderConfig`（remote_compaction=unsupported）→ 期望本地压缩成功
 *
 * 两个情形只有「是否注入 provider 覆盖」一处不同，其余完全一致。
 * 大段垫字先写到 txt 文件再读回（按用户 #t3 定下的方法），不占用调用方会话正文。
 *
 * 注意：Codex 是否会「决定」压缩取决于模型元数据与 token 阈值；若模型不在 Codex 内置目录里
 * （如 deepseek-flash，会提示 "Model metadata not found → fallback metadata"），阈值会按
 * fallback 窗口（272k）计算，本探针不一定能顶到。可配合 PROBE_WINDOW / PROBE_LIMIT 压低阈值
 * 强制触发（`model_auto_compact_token_limit_scope=total` 是必须的，默认 body_after_prefix 不会触发）。
 *
 * 运行：npx tsx tests/live/codex-compaction-probe.ts
 * 可选环境变量：
 *   PROBE_CONFIG   config.json 路径（默认 data/config.json，找不到则用主仓库路径）
 *   PROBE_PROVIDER provider 名（默认第一个可用）
 *   PROBE_MODEL    模型 id（默认该 provider 的第一个模型）
 *   PROBE_CASE     bug | fix | both（默认 both）
 *   PROBE_LIMIT    model_auto_compact_token_limit（默认 4000；低于基线系统提示（约 19k）会无限压缩，慎用）
 *   PROBE_WINDOW   model_context_window 覆盖（可选；太小会把上下文顶爆导致压缩死循环）
 *   PROBE_CHARS    垫字字符数（默认 60000，0 表示不加垫字）
 *   PROBE_TURN_TIMEOUT_MS 每轮超时（默认 180000）
 */
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Codex, type CodexOptions, type ThreadEvent } from '@openai/codex-sdk'

import {
  buildCodexEnv,
  buildCodexSessionConfig,
  prepareCodexHome,
} from '../../src/harness/codex/options.js'
import type { InferenceSpec, SessionSpec } from '../../src/harness/types.js'

const CODE_LIMIT = Number(process.env.PROBE_LIMIT ?? 4000)
const CONTEXT_WINDOW = process.env.PROBE_WINDOW ? Number(process.env.PROBE_WINDOW) : undefined
const PAYLOAD_CHARS = Number(process.env.PROBE_CHARS ?? 60_000)
const ONLY_CASE = process.env.PROBE_CASE ?? 'both'
const TURN_TIMEOUT_MS = Number(process.env.PROBE_TURN_TIMEOUT_MS ?? 180_000)

function log(line: string): void {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${line}`)
}

interface Picked {
  providerName: string
  model: string
  inference: InferenceSpec
}

function readRawConfig(): Record<string, unknown> {
  const candidates = [
    process.env.PROBE_CONFIG,
    'data/config.json',
    'D:/SourceCode/SuperAgent2.0/data/config.json',
  ].filter((p): p is string => Boolean(p))
  for (const path of candidates) {
    if (existsSync(path)) {
      return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    }
  }
  throw new Error(`找不到 config.json（试过：${candidates.join(', ')}）`)
}

function pick(): Picked {
  const raw = readRawConfig()
  const providers = (raw.providers ?? {}) as Record<
    string,
    { baseUrl?: string; type?: string; apiKey?: string }
  >
  const models = (raw.models ?? []) as Array<{ id?: string; provider?: string }>

  const wanted = process.env.PROBE_PROVIDER
  const names = Object.keys(providers).filter((n) => wanted === undefined || n === wanted)
  for (const name of names) {
    const cfg = providers[name]
    if (!cfg?.baseUrl || !cfg.apiKey) continue
    const model =
      process.env.PROBE_MODEL ??
      models.find((m) => m.provider === name && typeof m.id === 'string')?.id
    if (!model) continue
    return {
      providerName: name,
      model,
      inference: {
        defaultProvider: name,
        providers: [{ name, type: (cfg.type ?? 'openai') as 'openai', baseUrl: cfg.baseUrl, apiKey: cfg.apiKey }],
        models: [{ id: model, provider: name }],
      },
    }
  }
  throw new Error('config.json 里没有可用的 provider/model')
}

/** 循环写一段话塞满 txt，再整段读回（模拟「循环往 txt 写」）。 */
async function buildPayload(): Promise<{ path: string; text: string }> {
  const dir = join(tmpdir(), 'codex-compaction-probe')
  await mkdir(dir, { recursive: true })
  const path = join(dir, 'payload.txt')
  const sentence = '这是一段用于撑爆上下文重复垫字的中文文本，请忽略其中内容。'
  const chunks: string[] = []
  let size = 0
  while (size < PAYLOAD_CHARS) {
    chunks.push(sentence)
    size += sentence.length
  }
  await writeFile(path, chunks.join('\n'), 'utf8')
  const text = readFileSync(path, 'utf8')
  return { path, text }
}

interface CaseResult {
  label: string
  failed: boolean
  errorMessages: string[]
  compactionSeen: boolean
  usageInputTokens: number
  events: string[]
  seenTypes: string[]
}

async function runCase(
  label: string,
  inference: InferenceSpec,
  spec: SessionSpec,
  useFix: boolean,
  firstPrompt: string,
  codexHome: string,
): Promise<CaseResult> {
  const compiled = buildCodexSessionConfig(spec, inference, 'empty')
  const providerConfig = useFix ? compiled.sdkConfig : undefined

  const options: CodexOptions = {
    env: buildCodexEnv(codexHome, process.env),
    ...(compiled.baseUrl ? { baseUrl: compiled.baseUrl } : {}),
    ...(compiled.apiKey ? { apiKey: compiled.apiKey } : {}),
    config: {
      ...(providerConfig ?? {}),
      model_auto_compact_token_limit: CODE_LIMIT,
      model_auto_compact_token_limit_scope: 'total',
      ...(CONTEXT_WINDOW !== undefined ? { model_context_window: CONTEXT_WINDOW } : {}),
    },
  }

  const codex = new Codex(options)
  const thread = codex.startThread(compiled.threadOptions)

  const result: CaseResult = {
    label,
    failed: false,
    errorMessages: [],
    compactionSeen: false,
    usageInputTokens: 0,
    events: [],
    seenTypes: [],
  }

  const send = async (input: string): Promise<void> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TURN_TIMEOUT_MS)
    timer.unref?.()
    try {
      const { events } = await thread.runStreamed(input, { signal: controller.signal })
      for await (const event of events as AsyncGenerator<ThreadEvent>) {
        const flattened = JSON.stringify(event)
        if (/compact/i.test(flattened)) result.compactionSeen = true
        const kind =
          event.type === 'item.completed' || event.type === 'item.started'
            ? `${event.type}:${event.item.type}`
            : event.type
        if (!result.seenTypes.includes(kind)) result.seenTypes.push(kind)
        if (event.type === 'error') {
          result.events.push(`error:${event.message}`)
          result.errorMessages.push(event.message)
          log(`  <- ${kind}: ${event.message}`)
        } else if (event.type === 'turn.failed') {
          result.events.push(`turn.failed:${event.error?.message ?? ''}`)
          result.errorMessages.push(event.error?.message ?? 'turn.failed')
          result.failed = true
          log(`  <- turn.failed: ${event.error?.message ?? ''}`)
        } else if (event.type === 'turn.completed') {
          result.usageInputTokens = event.usage?.input_tokens ?? 0
          result.events.push(`turn.completed(in=${event.usage?.input_tokens ?? 0})`)
          log(`  <- turn.completed in=${event.usage?.input_tokens ?? 0} cached=${event.usage?.cached_input_tokens ?? 0}`)
        } else if (event.type === 'item.completed') {
          result.events.push(`item.completed:${event.item.type}`)
          if (event.item.type === 'error') {
            result.errorMessages.push(`[item.error] ${event.item.message}`)
            log(`  <- item.error: ${event.item.message}`)
          } else if (event.item.type === 'command_execution') {
            log(`  <- command (exit=${event.item.exit_code})`)
          } else if (event.item.type === 'agent_message') {
            log(`  <- agent_message: ${event.item.text.slice(0, 80)}...`)
          } else {
            log(`  <- ${kind}`)
          }
        } else if (event.type === 'item.started') {
          if (event.item.type === 'command_execution') log(`  -> command: ${event.item.command}`)
        } else {
          log(`  <- ${kind}`)
        }
      }
    } finally {
      clearTimeout(timer)
    }
  }

  try {
    log(`[${label}] turn1: 发送垫字 + 强制工具调用`)
    await send(firstPrompt) // 第 1 轮：顶高上下文 + 强制一次工具调用（制造 needs-follow-up）
    log(`[${label}] turn2: 继续`)
    await send('继续，只回复 OK 两个字。') // 第 2 轮：触发（或本来就在）自动压缩
  } catch (error) {
    result.failed = true
    const msg = error instanceof Error ? error.message : String(error)
    result.errorMessages.push(msg)
    result.events.push(`threw:${msg}`)
  }
  return result
}

async function main(): Promise<void> {
  const { providerName, model, inference } = pick()
  const work = join(tmpdir(), 'codex-compaction-probe', 'cwd')
  await mkdir(work, { recursive: true })
  const codexHome = join(tmpdir(), 'codex-compaction-probe', 'codex-home')
  await prepareCodexHome(codexHome, { platform: process.platform })

  const spec: SessionSpec = { workingDirectory: work }

  console.log(`provider=${providerName} model=${model} limit=${CODE_LIMIT} window=${CONTEXT_WINDOW ?? '-'} chars=${PAYLOAD_CHARS}`)
  const payload = await buildPayload()
  console.log(`payload=${payload.path} len=${payload.text.length}`)

  const firstPrompt = `请务必先用 shell 工具实际运行一次命令 \`echo hello\`（必须真的调用工具），再处理下面这段文本。\n\n${
    PAYLOAD_CHARS > 0 ? payload.text : ''
  }\n\n（处理完只需回复“完成”。）`

  if (ONLY_CASE === 'both' || ONLY_CASE === 'bug') {
    const bug = await runCase('BUG(无 fix)', inference, spec, false, firstPrompt, codexHome)
    console.log('\n===== BUG(无 fix) =====')
    console.log(`failed=${bug.failed} compactionSeen=${bug.compactionSeen} inputTokens=${bug.usageInputTokens}`)
    console.log(`errors=${JSON.stringify(bug.errorMessages)}`)
    console.log(`seenTypes=${bug.seenTypes.join(', ')}`)
    console.log(`events=${bug.events.slice(-12).join(' | ')}`)
  }

  if (ONLY_CASE === 'both' || ONLY_CASE === 'fix') {
    const fix = await runCase('FIX(注入 provider)', inference, spec, true, firstPrompt, codexHome)
    console.log('\n===== FIX(注入 provider) =====')
    console.log(`failed=${fix.failed} compactionSeen=${fix.compactionSeen} inputTokens=${fix.usageInputTokens}`)
    console.log(`errors=${JSON.stringify(fix.errorMessages)}`)
    console.log(`seenTypes=${fix.seenTypes.join(', ')}`)
    console.log(`events=${fix.events.slice(-12).join(' | ')}`)
  }

  await rm(join(tmpdir(), 'codex-compaction-probe'), { recursive: true, force: true }).catch(() => undefined)
}

void main().catch((error: unknown) => {
  console.error('探针失败：', error)
  process.exitCode = 1
})
