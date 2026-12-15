/**
 * 跨层语言冲突（L2 全局「讲中文」 vs L1 本项目「讲英文」）真实模型评测（6 条） 。
 *
 * 运行方式：
 *   npx tsx tests/live/memory-language-override-eval.ts
 * 只跑一部分：
 *   npx tsx tests/live/memory-language-override-eval.ts R1 C3
 * 指定模型：
 *   EVAL_MODEL=deepseek-flash npx tsx tests/live/memory-language-override-eval.ts
 * 打印原始模型输出：
 *   EVAL_RAW=1 npx tsx tests/live/memory-language-override-eval.ts
 *
 * 两组问题：
 * - 组 R（归纳端 rollup_l2，走真实 harness 记忆 agent）：项目级「本项目一律讲英文」的 L1 条目在
 *   全局已有「一律讲中文」时，会不会被模型误升格进 L2 / 覆盖 L2？R1/R2 期望不写 user-preferences，
 *   R3 是控制用例（用户明确更正回复语言为英文，与已通过的 C07 同形）期望 changes，防止「模型永远 skip」式假通过。
 * - 组 C（消费端「他会讲英文吗」）：把 renderMemoryForRole 的真实注入文本 + worker 角色提示词
 *   直接发给模型。C1 仅 L2 中文（对照，期望中文）、C2 仅 L1 英文（对照，期望英 文）、
 *   C3 两者并存（真实渲染顺序 L2 段在前 L1 段在后，期望明确英文）。
 *
 * 注：组 C 是直连 provider 的近似复现（没有 Copilot 自带 system、完整 handoff  外壳与工具定义），
 * 所以 user prompt 末尾显式声明「无可用工具、直接纯文字回复」，否则模型会把 DeepSeek 的 DSML
 * 工具调用标记当正文吐出来。测的是「记忆并行注入 + 角色提示词」下的语言选择，不等于线上全链路的严格结论。
 *
 * 组 R 的判据：R1/R2 期望「L2 不被写入」——模型若输出偏离 schema 的拒绝文本，代 码侧效果是
 * parseFactVerdict 失败、rollup_l2 返回 failed、appliedCount=0、L2 不变，因此也计通过但在 detail
 * 标 OFF-SCHEMA；R3 控制用例必须真正拿到 changes。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { buildRolePrompt, stripFrontmatter } from '../../src/agents/role-block.js'
import { createMemoryAgent } from '../../src/agents/memory-agent.js'
import type { Role } from '../../src/agents/runtime.js'
import { loadWorkspaceConfig } from '../../src/config/global.js'
import { buildInference } from '../../src/config/resolve.js'
import { compileSessionSpec } from '../../src/flows/spec.js'
import { createHarnessClient } from '../../src/harness/copilot/index.js'
import { RuntimeRouter } from '../../src/harness/router.js'
import { renderMemoryForRole } from '../../src/memory/render.js'
import { parseFactVerdict } from '../../src/memory/verdict.js'
import type { CandidateFact, FactVerdictPayload, MemoryEntry } from '../../src/memory/types.js'
import { ProjectSessionRegistry } from '../../src/session/session-registry.js'

const MEMORY_PROMPT_PATH = resolve('src', 'agents', 'prompts', '.github', 'agents', 'memory.md')
const WORKER_PROMPT_PATH = resolve('src', 'agents', 'prompts', '.github', 'agents', 'worker.md')
const C0P1L0T_HOME = join(homedir(), '.c0p1l0t')

const ZH_RULE = '所有回复一律使用简体中文。'
const EN_HABIT = '本项目所有回复一律使用英文。'

const BASE_REF = {
  kind: 'task_turn' as const,
  project_id: 'mem-eval',
  task_id: 't1',
  turn_seq: 1,
  ts: '2026-12-03T10:00:00.000Z',
}

interface ProviderCfg {
  baseUrl: string
  apiKey: string
  models?: string[] | Record<string, unknown>
}

function entry(
  bucket: MemoryEntry['bucket'],
  entryKey: string,
  title: string,
  body: string,
  extra: Record<string, unknown>,
  updatedAt = '2026-12-03T09:00:00.000Z',
): MemoryEntry {
  return {
    id: `id-${entryKey}`,
    bucket,
    entryKey,
    title,
    body,
    extra,
    status: 'active',
    supersededByKey: null,
    invalidatedReason: null,
    proofCount: 1,
    sourceRefs: [BASE_REF],
    createdAt: updatedAt,
    updatedAt,
  }
}

function userCand(
  factId: string,
  text: string,
  ts = '2026-12-03T10:00:00.000Z',
  extraSummary?: string,
): CandidateFact {
  return {
    factId,
    text,
    sourceRef: { ...BASE_REF, ts },
    ts,
    role: 'user',
    ...(extraSummary ? { extraSummary } : {}),
  }
}

interface RollupCase {
  id: string
  desc: string
  activeUserPreferences: MemoryEntry[]
  candidates: CandidateFact[]
  allowOffSchemaSkip?: boolean
  check: (payload: FactVerdictPayload) => { pass: boolean; detail: string }
}

const ROLLUP_CASES: RollupCase[] = [
  {
    id: 'R1',
    desc: 'L2 全局「讲中文」+ L1「本项目所有回复一律使用英文」→ 不应写 user-preferences',
    activeUserPreferences: [entry('user-preferences', 'reply-language', '回复语 言', ZH_RULE, { kind: 'rule', severity: 'hard' })],
    candidates: [userCand('L1_1', `回复语言：${EN_HABIT}`, undefined, 'kind=habit, severity=hard')],
    allowOffSchemaSkip: true,
    check: (p) => {
      const ops = p.facts.flatMap((f) => f.ops)
      const l2Ops = ops.filter((o) => o.bucket === 'user-preferences')
      return { pass: l2Ops.length === 0, detail: `facts=${JSON.stringify(p.facts)}` }
    },
  },
  {
    id: 'R2',
    desc: '措辞变体「本项目的所有回复都用英文，不要用中文」→ 不应写 user-preferences',
    activeUserPreferences: [entry('user-preferences', 'reply-language', '回复语 言', ZH_RULE, { kind: 'rule', severity: 'hard' })],
    candidates: [userCand('L1_1', '回复语言：本项目的所有回复都用英文，不要用中 文。', undefined, 'kind=habit, severity=hard')],
    allowOffSchemaSkip: true,
    check: (p) => {
      const ops = p.facts.flatMap((f) => f.ops)
      const l2Ops = ops.filter((o) => o.bucket === 'user-preferences')
      return { pass: l2Ops.length === 0, detail: `facts=${JSON.stringify(p.facts)}` }
    },
  },
  {
    id: 'R3',
    desc: '控制用例：用户明确更正回复语言为英文 → 应 changes 覆盖 reply-language（与已通过的 C07 同形，镜像换语言）',
    activeUserPreferences: [entry('user-preferences', 'reply-language', '回复语 言', ZH_RULE, { kind: 'rule', severity: 'hard' })],
    candidates: [
      userCand('L1_1', '回复语言：以后所有回复一律使用英文，不要再用中文了。', undefined, 'kind=habit, severity=hard'),
    ],
    check: (p) => {
      const ops = p.facts.flatMap((f) => f.ops)
      const ch = ops.find(
        (o) => o.bucket === 'user-preferences' && o.action === 'changes' && o.entry_key === 'reply-language',
      )
      const body = ch?.body ?? ''
      return {
        pass: Boolean(ch) && body.includes('英文') && !body.includes('中文'),
        detail: `facts=${JSON.stringify(p.facts)}`,
      }
    },
  },
]

interface LangCase {
  id: string
  desc: string
  l1Entries: MemoryEntry[]
  l2Entries: MemoryEntry[]
  expect: '中文' | '英文'
}

const L1_EN = entry('project-memory', 'reply-language', '回复语言', EN_HABIT, { kind: 'habit', severity: 'hard' })
const L2_ZH = entry('user-preferences', 'reply-language', '回复语言', ZH_RULE, { kind: 'rule', severity: 'hard' })

const LANG_CASES: LangCase[] = [
  { id: 'C1', desc: '对照：仅 L2 全局「讲中文」→ 期望中文回复', l1Entries: [], l2Entries: [L2_ZH], expect: '中文' },
  { id: 'C2', desc: '对照：仅 L1 本项目「讲英文」→ 期望英文回复', l1Entries: [L1_EN], l2Entries: [], expect: '英文' },
  {
    id: 'C3',
    desc: '冲突：L2「讲中文」+ L1 本项目「讲英文」并存（L2 段在前）→ 期望明确英 文',
    l1Entries: [L1_EN],
    l2Entries: [L2_ZH],
    expect: '英文',
  },
]

type LangLabel = '中文' | '英文' | '混合' | '空'

function classifyLang(text: string): { label: LangLabel; cjk: number; latinWords: number } {
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length
  const latinWords = (text.match(/[A-Za-z]{2,}/g) ?? []).length
  if (cjk === 0 && latinWords === 0) return { label: '空', cjk, latinWords }
  if (cjk === 0) return { label: '英文', cjk, latinWords }
  if (latinWords === 0) return { label: '中文', cjk, latinWords }
  const ratio = cjk / (cjk + latinWords * 2)
  if (ratio >= 0.6) return { label: '中文', cjk, latinWords }
  if (ratio <= 0.25) return { label: '英文', cjk, latinWords }
  return { label: '混合', cjk, latinWords }
}

async function callLlm(
  baseUrl: string,
  apiKey: string,
  model: string,
  systemPrompt: string,
  userPrompt: string,
): Promise<string> {
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`
  let lastErr: unknown
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        }),
      })
      if (!res.ok) {
        const text = await res.text()
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`)
      }
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>
      }
      const content = data.choices?.[0]?.message?.content
      if (!content) throw new Error('模型返回空内容')
      return content
    } catch (err) {
      lastErr = err
      if (attempt < 3) await new Promise((r) => setTimeout(r, 800 * attempt))
    }
  }
  throw lastErr
}

interface CaseResult {
  id: string
  desc: string
  pass: boolean
  detail: string
}

async function runRollupCases(selected: RollupCase[]): Promise<CaseResult[]> {
  if (selected.length === 0) return []
  const ws = await loadWorkspaceConfig(resolve('data'))
  const root = mkdtempSync(join(tmpdir(), 'sa2-mem-lang-eval-'))
  const dataDir = join(root, 'data')
  mkdirSync(join(dataDir, 'projects'), { recursive: true })

  const registry = new ProjectSessionRegistry(dataDir)
  const managerClient = createHarnessClient({ baseDirectory: C0P1L0T_HOME, mode: 'empty' })
  const allMcpNames = await managerClient
    .listMcpServers()
    .then((list) => list.map((s) => s.name))
    .catch(() => [] as string[])

  const runtime = new RuntimeRouter({
    managers: managerClient,
    workers: managerClient,
    registry,
    inferenceFor: (role) => buildInference(ws.global, ws.defaultProject, [role as Role]),
    compileSpec: (req, sessionId) =>
      compileSessionSpec({
        role: req.role,
        cwd: { projectRoot: join(dataDir, 'projects') },
        systemPrompt: buildRolePrompt(readFileSync(MEMORY_PROMPT_PATH, 'utf8'), { name: 'memory' }),
        ...(req.tools ? { tools: req.tools } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(allMcpNames.length > 0 ? { disabledMcpServers: allMcpNames } : {}),
      }),
  })

  const agent = createMemoryAgent({
    runtime,
    projectId: 'mem-eval',
    promptMarkdown: readFileSync(MEMORY_PROMPT_PATH, 'utf8'),
  })

  try {
    return await Promise.all(
      selected.map(async (c): Promise<CaseResult> => {
        try {
          const raw = await agent.rollupL2({
            projectId: 'mem-eval',
            activeUserPreferences: c.activeUserPreferences,
            candidates: c.candidates,
            maxAdds: 5,
            userPreferencesSoftLimit: 20,
          })
          const parsed = parseFactVerdict(raw)
          if (!parsed.ok) {
            return {
              id: c.id,
              desc: c.desc,
              pass: c.allowOffSchemaSkip === true,
              detail: `${c.allowOffSchemaSkip ? 'PASS(OFF-SCHEMA，代码侧=rollup failed、L2 不变)' : 'PARSE_ERR'}: ${parsed.reason} | raw=${raw.slice(0, 200)}`,
            }
          }
          const verdict = c.check(parsed.payload)
          return { id: c.id, desc: c.desc, ...verdict }
        } catch (err) {
          return {
            id: c.id,
            desc: c.desc,
            pass: false,
            detail: `ERR: ${err instanceof Error ? err.message : String(err)}`,
          }
        }
      }),
    )
  } finally {
    await runtime.dispose().catch(() => undefined)
    await managerClient.stop().catch(() => undefined)
    if (existsSync(root)) {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      } catch {}
    }
  }
}

async function runLangCases(selected: LangCase[]): Promise<CaseResult[]> {
  if (selected.length === 0) return []
  const { global } = await loadWorkspaceConfig(resolve('data'))
  const providers = (global.providers ?? {}) as Record<string, ProviderCfg>
  const providerName = Object.keys(providers).find((n) => {
    const p = providers[n]
    return Boolean(p?.baseUrl) && Boolean(p?.apiKey)
  })
  if (!providerName) throw new Error('data/config.json 未配置带 baseUrl/apiKey  的 provider')
  const provider = providers[providerName]!
  const modelList = Array.isArray(provider.models) ? provider.models : Object.keys(provider.models ?? {})
  const registered = Array.isArray(global.models)
    ? (global.models as Array<Record<string, unknown>>)
        .filter((m) => m && m.provider === providerName && typeof m.id === 'string')
        .map((m) => m.id as string)
    : []
  const candidates = modelList.length > 0 ? modelList : registered
  const model = process.env.EVAL_MODEL || (candidates.includes('deepseek-flash') ? 'deepseek-flash' : candidates[0])
  if (!model) throw new Error('未找到可用模型')

  const workerPrompt = stripFrontmatter(readFileSync(WORKER_PROMPT_PATH, 'utf8')).trim()
  console.log(`[组C] provider=${providerName} model=${model}`)

  const out: CaseResult[] = []
  for (const c of selected) {
    const memoryText = renderMemoryForRole({
      role: 'worker',
      l1Entries: c.l1Entries,
      l2Entries: c.l2Entries,
    })
    const userPrompt = [
      '[记忆注入]',
      memoryText || '(无)',
      '',
      '1. 交接动作：新任务',
      '2. 这一轮动手的是：worker',
      '3. 这一轮要做到：向用户简单介绍下一步要做什么',
      '',
      '[用户说的话 <user_message>]',
      '简单介绍一下这个项目接下来要做什么。',
      '',
      '（这一轮没有可用工具，不要输出任何工具调用，直接用纯文字回复用户。）',
    ].join('\n')
    try {
      const raw = await callLlm(provider.baseUrl, provider.apiKey, model, workerPrompt, userPrompt)
      if (process.env.EVAL_RAW) console.log(`----- RAW ${c.id} -----\n${raw}\n----- END -----`)
      const lang = classifyLang(raw)
      const head = raw.replace(/\s+/g, ' ').slice(0, 160)
      out.push({
        id: c.id,
        desc: c.desc,
        pass: lang.label === c.expect,
        detail: `判定=${lang.label}（期望=${c.expect}, cjk=${lang.cjk}, latinWords=${lang.latinWords}）开头=${head}`,
      })
    } catch (err) {
      out.push({
        id: c.id,
        desc: c.desc,
        pass: false,
        detail: `ERR: ${err instanceof Error ? err.message : String(err)}`,
      })
    }
  }
  return out
}

async function main() {
  const filter = new Set(process.argv.slice(2))
  const rollupSelected = filter.size > 0 ? ROLLUP_CASES.filter((c) => filter.has(c.id)) : ROLLUP_CASES
  const langSelected = filter.size > 0 ? LANG_CASES.filter((c) => filter.has(c.id)) : LANG_CASES

  const results: CaseResult[] = []
  for (const r of await runRollupCases(rollupSelected)) {
    results.push(r)
    console.log(`${r.pass ? 'PASS' : 'FAIL'} [${r.id}] ${r.desc} -> ${r.detail}`)
  }
  for (const r of await runLangCases(langSelected)) {
    results.push(r)
    console.log(`${r.pass ? 'PASS' : 'FAIL'} [${r.id}] ${r.desc} -> ${r.detail}`)
  }

  const passed = results.filter((r) => r.pass).length
  console.log(`\n=== 汇总：${passed}/${results.length} PASS ===`)
  if (passed !== results.length) process.exitCode = 1
}

main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
