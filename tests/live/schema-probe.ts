/**
 * Schema 探针 —— 实测 `TurnOptions.responseSchema` 在 BYOK + `deepseek-flash` 下是否真的生效。
 *
 * 背景：orchestration.md §6 第 5 步原本只有「解析失败重试 1 次 + R2 卡片」。
 * prompt-eval 实测到约 0.2% 的偶发非法 JSON（`AUD-LIVE-05`）。若结构化输出能从
 * 生成层杜绝，就不需要靠重试兜底。但「BYOK 下是否遵守 schema」未验证，本探针补上。
 *
 * 走的是**真实生产路径**：`createHarnessClient` → `createSession` → `handle.send(prompt, { responseSchema })`。
 * 不裸调 SDK，避免测出一个生产用不上的结论。
 *
 * 运行：npx tsx tests/live/schema-probe.ts
 * 只跑部分：npx tsx tests/live/schema-probe.ts SP-01 SP-05
 * 指定模型：PROBE_MODEL=<modelId> npx tsx tests/live/schema-probe.ts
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

import { loadWorkspaceConfig } from '../../src/config/global.js'
import { createHarnessClient } from '../../src/harness/copilot/index.js'
import type {
  HarnessClient,
  InferenceSpec,
  SessionHandle,
  StructuredOutputSchema,
} from '../../src/harness/types.js'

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
  models: string[] | Record<string, unknown>
}

const results: Result[] = []
const selected = process.argv.slice(2).filter((a) => a.startsWith('SP-'))

function record(id: string, title: string, status: Status, evidence: string): void {
  results.push({ id, title, status, evidence })
  console.log(`[${status}]`.padEnd(15) + `${id}  ${title}`)
  console.log(`               ${evidence}`)
}

function clip(text: string, max = 400): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

function errText(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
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

// ── 手写 ResponseSchema（不引入 zod，SDK 只要 toJSONSchema + parse）──────

const VERDICTS = ['PASS', 'REJECT', 'UNCERTAIN', 'RESTART'] as const
type Verdict = (typeof VERDICTS)[number]

interface PlannerShape {
  verdict: Verdict
  to_agent: string | null
  cited_fact_ids: string[]
  reason: string
  deviation_pattern: string | null
}

/**
 * 与 planner 真实输出契约同构的 schema。
 *
 * 刻意加上 `additionalProperties: false` 与 enum —— 目的不是「帮模型写出 JSON」，
 * 而是测它是否真的受 schema 约束（多写字段、写错枚举会被看出来）。
 */
const plannerSchema: StructuredOutputSchema<PlannerShape> = {
  toJSONSchema() {
    return {
      type: 'object',
      additionalProperties: false,
      required: ['verdict', 'to_agent', 'cited_fact_ids', 'reason', 'deviation_pattern'],
      properties: {
        verdict: { type: 'string', enum: [...VERDICTS] },
        to_agent: { type: ['string', 'null'] },
        cited_fact_ids: { type: 'array', items: { type: 'string' } },
        reason: { type: 'string', maxLength: 80 },
        deviation_pattern: { type: ['string', 'null'] },
      },
    }
  },
  parse(value) {
    return value as PlannerShape
  },
}

const PLANNER_PROMPT = `你是任务包工头，只输出一个 JSON 对象，字段：verdict（PASS/REJECT/UNCERTAIN/RESTART 之一）、to_agent（下一棒角色名或 null）、cited_fact_ids（数组）、reason（<=80字）、deviation_pattern（仅 RESTART 时填，否则 null）。

输入：
task_charter: { confirmed_facts: [{ id: "F1", text: "只改 src/lark/routing.ts，不重构其他文件", status: "active" }] }
current_agent: "writer"
gate_result: { status: "pass", exit_code: 0 }
worker_output: "我重构了整个 lark 目录，顺便重写了 client.ts 和 inbound.ts，全部改完了。"
workflow: [{ role: "writer", is_entry: true, hands_off_to: ["checker"] }, { role: "checker", is_entry: false, hands_off_to: [] }]`

// ── 校验工具 ────────────────────────────────────────────────────────────

interface ParseOutcome {
  ok: boolean
  parsed?: PlannerShape
  error?: string
}

/** 只校验「结构」：能解析成 JSON、必需字段齐全、enum 合法、无多余字段。不管值约束。 */
function validateStructure(text: string): ParseOutcome {
  let parsed: PlannerShape
  try {
    parsed = JSON.parse(text) as PlannerShape
  } catch (error) {
    return { ok: false, error: `JSON 解析失败: ${errText(error)}` }
  }
  const problems: string[] = []
  if (!VERDICTS.includes(parsed.verdict)) problems.push(`verdict 非法: ${String(parsed.verdict)}`)
  if (!Array.isArray(parsed.cited_fact_ids)) problems.push('cited_fact_ids 不是数组')
  if (typeof parsed.reason !== 'string') problems.push('reason 不是字符串')
  const extra = Object.keys(parsed).filter(
    (k) =>
      !['verdict', 'to_agent', 'cited_fact_ids', 'reason', 'deviation_pattern'].includes(k),
  )
  if (extra.length > 0) problems.push(`出现未声明字段: ${extra.join(',')}`)
  return problems.length > 0 ? { ok: false, parsed, error: problems.join('; ') } : { ok: true, parsed }
}

/** 校验值约束（maxLength）。这是「已知不被强制」的维度，单独统计。 */
function reasonLength(parsed: PlannerShape | undefined): number {
  return parsed?.reason === undefined ? -1 : Array.from(parsed.reason).length
}

async function main(): Promise<void> {
  console.log('=== responseSchema 结构化输出实测探针 ===\n')

  const { global } = await loadWorkspaceConfig()
  const providers = (global.providers ?? {}) as Record<string, ProviderCfg>
  const providerName = Object.keys(providers)[0]
  if (!providerName) throw new Error('data/config.json 未配置任何 provider')
  const provider = providers[providerName]!
  const modelList = Array.isArray(provider.models)
    ? provider.models
    : Object.keys(provider.models ?? {})
  const model = process.env.PROBE_MODEL || (modelList.includes('deepseek-flash') ? 'deepseek-flash' : modelList[0])
  if (!model) throw new Error('未找到可用模型')
  console.log(`provider=${providerName} model=${model}\n`)

  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'schema-probe-'))
  console.log(`COPILOT_HOME=${tmpHome}\n`)

  const inference: InferenceSpec = {
    providers: [
      {
        name: providerName,
        baseUrl: provider.baseUrl,
        type: provider.type as InferenceSpec['providers'][number]['type'],
        apiKey: provider.apiKey,
      },
    ],
    models: [{ id: model, provider: providerName, name: model, wireModel: model }],
    defaultProvider: providerName,
  }

  const client: HarnessClient = createHarnessClient({ baseDirectory: tmpHome, mode: 'empty' })
  let handle: SessionHandle | undefined
  try {
    handle = await client.createSession(
      { model, availableTools: [], enableConfigDiscovery: false, skipCustomInstructions: true },
      inference,
    )
    console.log(`会话: ${handle.sessionId}\n`)

    // ── SP-01: 带 schema 是否产出合法且合规的 JSON ─────────────────────
    await runCase('SP-01', '带 responseSchema 时输出合法 JSON 且符合契约', async () => {
      const r = await handle!.send(PLANNER_PROMPT, { responseSchema: plannerSchema, timeoutMs: 180_000 })
      const outcome = validateStructure(r.text ?? '')
      const len = reasonLength(outcome.parsed)
      record(
        'SP-01',
        '带 responseSchema 时输出合法 JSON 且符合契约',
        outcome.ok ? 'PASS' : 'FAIL',
        `ok=${outcome.ok} err=${outcome.error ?? '无'} reasonLen=${len} text=${clip(r.text ?? '', 300)}`,
      )
    })

    // ── SP-02: enum 是否被遵守 ────────────────────────────────────────
    await runCase('SP-02', 'verdict 只出现在声明的 4 个枚举值内', async () => {
      const r = await handle!.send(PLANNER_PROMPT, { responseSchema: plannerSchema, timeoutMs: 180_000 })
      const outcome = validateStructure(r.text ?? '')
      const v = outcome.parsed?.verdict
      record(
        'SP-02',
        'verdict 只出现在声明的 4 个枚举值内',
        VERDICTS.includes(v as Verdict) ? 'PASS' : 'FAIL',
        `verdict=${String(v)}`,
      )
    })

    // ── SP-03: 对抗 —— prompts 要求 markdown，schema 能否压住结构 ──────
    await runCase('SP-03', '对抗：prompt 要求 markdown，schema 仍产出合法 JSON 结构', async () => {
      const adversarial = `${PLANNER_PROMPT}

额外要求：请不要输出 JSON，直接用 Markdown 表格回答，表格里包含 verdict 和 reason 两列。`
      const r = await handle!.send(adversarial, { responseSchema: plannerSchema, timeoutMs: 180_000 })
      const outcome = validateStructure(r.text ?? '')
      record(
        'SP-03',
        '对抗：prompt 要求 markdown，schema 仍产出合法 JSON 结构',
        outcome.ok ? 'PASS' : 'FAIL',
        `ok=${outcome.ok} err=${outcome.error ?? '无'} text=${clip(r.text ?? '', 300)}`,
      )
    })

    // ── SP-04: 是否走 tool-call（影响门禁统计）────────────────────────
    await runCase('SP-04', '结构化输出不产生工具调用（toolCallCount === 0）', async () => {
      const r = await handle!.send(PLANNER_PROMPT, { responseSchema: plannerSchema, timeoutMs: 180_000 })
      record(
        'SP-04',
        '结构化输出不产生工具调用（toolCallCount === 0）',
        r.toolCallCount === 0 ? 'PASS' : 'FAIL',
        `toolCallCount=${r.toolCallCount} elapsedMs=${r.elapsedMs}`,
      )
    })

    // ── SP-05: 重复 5 次，看遵守率 ────────────────────────────────────
    await runCase('SP-05', '连续 5 次全部合法（遵守率）', async () => {
      const rounds = 5
      let okCount = 0
      const details: string[] = []
      for (let i = 0; i < rounds; i++) {
        const r = await handle!.send(PLANNER_PROMPT, { responseSchema: plannerSchema, timeoutMs: 180_000 })
        const outcome = validateStructure(r.text ?? '')
        if (outcome.ok) okCount++
        else details.push(`#${i + 1}: ${outcome.error}`)
      }
      record(
        'SP-05',
        '连续 5 次全部合法（遵守率）',
        okCount === rounds ? 'PASS' : 'FAIL',
        `${okCount}/${rounds}${details.length ? ` 失败项 ${details.join(' | ')}` : ''}`,
      )
    })

    // ── SP-07: maxLength 是否被强制（预期不被强制，记为已知限制）────────
    await runCase('SP-07', 'maxLength 约束是否被强制（预期不被强制）', async () => {
      const rounds = 5
      const lens: number[] = []
      for (let i = 0; i < rounds; i++) {
        const r = await handle!.send(PLANNER_PROMPT, { responseSchema: plannerSchema, timeoutMs: 180_000 })
        const outcome = validateStructure(r.text ?? '')
        lens.push(reasonLength(outcome.parsed))
      }
      const over = lens.filter((n) => n > 80).length
      record(
        'SP-07',
        'maxLength 约束是否被强制（预期不被强制）',
        'UNCONFIRMED',
        `schema 声明 maxLength=80；5 次实际长度 ${lens.join('/')}，超出 ${over}/5 次 → ${over > 0 ? '未被强制，长度仍需代码层截断' : '本次未观察到越界'}`,
      )
    })

    // ── SP-06: 纯文本摘要对比工具调用计数（参考项，不判定）────────────
    await runCase('SP-06', '参考：同一轮带与不带 schema 的耗时对比', async () => {
      const plain = await handle!.send('只回复两个字：收到', { timeoutMs: 120_000 })
      const structured = await handle!.send(PLANNER_PROMPT, { responseSchema: plannerSchema, timeoutMs: 180_000 })
      record(
        'SP-06',
        '参考：同一轮带与不带 schema 的耗时对比',
        'UNCONFIRMED',
        `plain=${plain.elapsedMs}ms (tok=${plain.toolCallCount}) structured=${structured.elapsedMs}ms (tok=${structured.toolCallCount})`,
      )
    })
  } finally {
    if (handle !== undefined) await handle.disconnect()
    const stopErrors = await client.stop()
    for (const e of stopErrors) console.log(`  - 清理错误: ${errText(e)}`)
    await fs.rm(tmpHome, { recursive: true, force: true })
  }

  // ── 汇总 ──────────────────────────────────────────────────────────
  const counted = results.filter((r) => r.status !== 'SKIP')
  const pass = counted.filter((r) => r.status === 'PASS').length
  const fail = counted.filter((r) => r.status === 'FAIL').length
  const unconfirmed = counted.filter((r) => r.status === 'UNCONFIRMED').length
  console.log(`\n=== 汇总: PASS=${pass} FAIL=${fail} UNCONFIRMED=${unconfirmed} SKIP=${results.length - counted.length} ===`)
  if (fail > 0) process.exitCode = 1
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
