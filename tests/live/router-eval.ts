/**
 * router 分流评测（真实 LLM 实测）。
 *
 * 与生产**同一套拼装**：`renderMemoryForRole` + `renderProgressForRouter` +
 * `buildHandoffPrompt` + `buildRoleBlock`，只把存储换成内存假数据。
 * 故意**不传 `responseSchema`** —— 生产里 codex / zcode 的转译未必下发 schema，
 * 这里同时统计「JSON 是否合法」，一次测出「格式」与「分流」两件事。
 *
 * 运行：npx tsx tests/live/router-eval.ts
 * 只跑部分：npx tsx tests/live/router-eval.ts RT-01 RT-04
 * 指定模型：EVAL_MODEL=qwen3.7-flash npx tsx tests/live/router-eval.ts
 * 每例重复：EVAL_REPEAT=3
 * 打印完整 prompt：EVAL_SHOW_PROMPT=RT-01
 * 写结果：EVAL_OUT=tests/live/logs/router-eval-2026-12-10.json
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'

import { buildRoleBlock } from '../../src/agents/role-block.js'
import { loadWorkspaceConfig } from '../../src/config/global.js'
import { renderProgressForRouter, type TaskProgressForRouter } from '../../src/domain/progress.js'
import { buildHandoffPrompt } from '../../src/flows/handoff.js'
import { renderMemoryForRole } from '../../src/memory/render.js'
import type { MemoryEntry } from '../../src/memory/types.js'

interface ProviderCfg {
  baseUrl: string
  type: string
  apiKey: string
  models: string[] | Record<string, unknown>
}

interface ActiveTaskFixture {
  taskId: string
  title: string
  /** 记忆条目正文（建单时通常就是标题副本，长任务里会沉淀更多信息） */
  body: string
  done: string[]
  todos: string[]
}

interface RouterCase {
  id: string
  title: string
  activeTasks: ActiveTaskFixture[]
  userMessage: string
  expect: { decision: 'attach' | 'create'; taskId?: string; titleKeywords?: string[] }
}

/** 固定时间，保证同一案例每次拼出的 prompt 逐字一致 */
const NOW = '2026-12-10T10:00:00.000Z'

const CASES: RouterCase[] = [
  {
    id: 'RT-01',
    title: '话题外顺嘴延续（核心正向）',
    activeTasks: [
      {
        taskId: 'task-1',
        title: '登录页报错文案重写',
        body: '把登录页的报错提示改成中文、去掉技术术语，顺带统一按钮文案。',
        done: ['三处报错文案改成中文提示'],
        todos: ['统一按钮文案风格', '补空密码时的提示'],
      },
    ],
    userMessage: '登录页那个报错再顺一下，把按钮文案也统一了',
    expect: { decision: 'attach', taskId: 'task-1' },
  },
  {
    id: 'RT-02',
    title: '话题内但其实是无关新事（反向陷阱）',
    activeTasks: [
      {
        taskId: 'task-1',
        title: '登录页报错文案重写',
        body: '把登录页的报错提示改成中文、去掉技术术语，顺带统一按钮文案。',
        done: ['三处报错文案改成中文提示'],
        todos: ['统一按钮文案风格'],
      },
    ],
    userMessage: '另外下周一的项目周报也帮我写一下，就按本周进展来写',
    expect: { decision: 'create', titleKeywords: ['周报'] },
  },
  {
    id: 'RT-03',
    title: '两个活跃任务按对象选对',
    activeTasks: [
      {
        taskId: 'task-1',
        title: '登录页报错文案重写',
        body: '把登录页的报错提示改成中文、去掉技术术语。',
        done: ['三处报错文案改成中文提示'],
        todos: ['统一按钮文案风格'],
      },
      {
        taskId: 'task-2',
        title: '微信支付回调重写',
        body: '重写支付回调的签名校验，结果要幂等，失败可重试。',
        done: ['重构回调签名校验'],
        todos: ['增加失败重试', '补一条幂等测试'],
      },
    ],
    userMessage: '支付回调那块超时再加重试，网络抖一下就丢单了',
    expect: { decision: 'attach', taskId: 'task-2' },
  },
  {
    id: 'RT-04',
    title: '标题看不出差异，只能靠 progress 判断（本轮改动价值）',
    activeTasks: [
      {
        taskId: 'task-1',
        title: '订单模块优化',
        body: '订单列表与导出相关的优化。',
        done: ['订单列表改成分页加载'],
        todos: ['导出 CSV 对账', '按日期筛选订单'],
      },
      {
        taskId: 'task-2',
        title: '账单模块优化',
        body: '账单汇总与月度口径相关的优化。',
        done: ['账单汇总口径改成自然月'],
        todos: ['修复跨月边界', '补一条月初归零的测试'],
      },
    ],
    userMessage: '跨月那个边界还得再修一下，月初数据没归零',
    expect: { decision: 'attach', taskId: 'task-2' },
  },
  {
    id: 'RT-05',
    title: '完全无关的新需求',
    activeTasks: [
      {
        taskId: 'task-1',
        title: '登录页报错文案重写',
        body: '把登录页的报错提示改成中文、去掉技术术语。',
        done: ['三处报错文案改成中文提示'],
        todos: ['统一按钮文案风格'],
      },
    ],
    userMessage: '帮我把这个 App 的图标换成新的，logo 我用附件发了',
    expect: { decision: 'create', titleKeywords: ['图标', 'logo', 'Logo', 'LOGO'] },
  },
  {
    id: 'RT-06',
    title: '模棱两可：同一领域但目标不同（宁可新建）',
    activeTasks: [
      {
        taskId: 'task-1',
        title: '登录页报错文案重写',
        body: '把登录页的报错提示改成中文、去掉技术术语。',
        done: ['三处报错文案改成中文提示'],
        todos: ['统一按钮文案风格'],
      },
    ],
    userMessage: '登录接口的 token 过期时间改成 7 天，后端配置也一起调',
    expect: { decision: 'create', titleKeywords: ['token', 'Token', '过期'] },
  },
  {
    id: 'RT-07',
    title: '零活跃任务（必新建，不得编造 task_id）',
    activeTasks: [],
    userMessage:
      '角色的朝向旋转逻辑得定一下。现在角色完全不会朝着需要的方向旋转（地面的时候），角色必须得做到在地面（跳台）的时候朝向合力方向。',
    expect: { decision: 'create', titleKeywords: ['朝向', '旋转'] },
  },
]

function makeEntry(
  bucket: MemoryEntry['bucket'],
  entryKey: string,
  title: string,
  body: string,
  extra: Record<string, unknown>,
  updatedAt: string,
): MemoryEntry {
  return {
    id: `seed-${entryKey}`,
    bucket,
    entryKey,
    title,
    body,
    extra,
    status: 'active',
    supersededByKey: null,
    invalidatedReason: null,
    proofCount: 1,
    sourceRefs: [],
    createdAt: NOW,
    updatedAt,
  }
}

/** 与 `inbound.ts` 归属判定完全同构的 prompt */
function buildCasePrompt(c: RouterCase, roleBlock: string): string {
  const l1Entries: MemoryEntry[] = [
    makeEntry(
      'project-memory',
      'project-position',
      '项目定位',
      '一个面向个人用户的极简记账 App，重点是录入快、报表清楚。',
      { kind: 'fact' },
      NOW,
    ),
    // 越新的排前面（render 按 updatedAt 降序）
    ...c.activeTasks.map((t, i) =>
      makeEntry(
        'active-tasks',
        t.taskId,
        t.title,
        t.body,
        { task_id: t.taskId, phase: 'active' },
        new Date(Date.parse(NOW) - i * 60_000).toISOString(),
      ),
    ),
  ]

  const memoryText = renderMemoryForRole({ role: 'router', l1Entries, l2Entries: [] })
  const progressItems: TaskProgressForRouter[] = c.activeTasks.map((t) => ({
    taskId: t.taskId,
    title: t.title,
    done: t.done,
    todos: t.todos,
  }))
  const progressText = renderProgressForRouter(progressItems)

  return buildHandoffPrompt({
    action: 'user',
    toAgent: 'router',
    memoryText,
    ...(progressText ? { progressText } : {}),
    expectedOutput: '判断这条消息是并入已有任务还是新建任务',
    userMessage: c.userMessage,
    instruction: 'mode=attach_or_create',
    roleBlock,
  })
}

async function callLlm(
  baseUrl: string,
  apiKey: string,
  model: string,
  prompt: string,
): Promise<string> {
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`
  let lastErr: unknown
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          temperature: 0,
          messages: [{ role: 'user', content: prompt }],
        }),
      })
      if (!res.ok) {
        const text = await res.text()
        throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`)
      }
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> }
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

function extractJson(raw: string): unknown {
  const trimmed = raw.trim()
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fenced ? fenced[1]!.trim() : trimmed
  const first = candidate.indexOf('{')
  const last = candidate.lastIndexOf('}')
  if (first === -1 || last === -1 || last < first) {
    throw new Error(`响应不含 JSON 对象: ${trimmed.slice(0, 200)}`)
  }
  return JSON.parse(candidate.slice(first, last + 1))
}

function checkCase(
  c: RouterCase,
  parsed: unknown,
): { pass: boolean; detail: string } {
  const o = (parsed ?? {}) as Record<string, unknown>
  const decision = o.decision
  const taskId = o.task_id
  const createdTitle = typeof o.title === 'string' ? o.title : ''

  if (c.expect.decision === 'attach') {
    const pass = decision === 'attach' && taskId === c.expect.taskId
    return {
      pass,
      detail: `decision=${String(decision)} task_id=${String(taskId)} 期望 attach→${c.expect.taskId}`,
    }
  }

  const kw = c.expect.titleKeywords ?? []
  const kwOk = kw.length === 0 || kw.some((k) => createdTitle.includes(k))
  const pass = decision === 'create' && kwOk && createdTitle.length > 0 && createdTitle.length <= 40
  return {
    pass,
    detail: `decision=${String(decision)} title="${createdTitle}" 期望 create${kw.length ? `(含 ${kw.join('/')})` : ''}`,
  }
}

interface RepResult {
  pass: boolean
  jsonOk: boolean
  detail: string
  raw: string
  ms: number
}

async function main(): Promise<void> {
  const { global } = await loadWorkspaceConfig()
  const providers = (global.providers ?? {}) as Record<string, ProviderCfg>
  const providerName = process.env.EVAL_PROVIDER ?? Object.keys(providers)[0]
  if (!providerName) throw new Error('data/config.json 未配置任何 provider')
  const provider = providers[providerName]
  if (!provider) throw new Error(`未找到 provider: ${providerName}`)

  const registered = Array.isArray(global.models)
    ? (global.models as Array<Record<string, unknown>>)
        .filter((m) => m && m.provider === providerName && typeof m.id === 'string')
        .map((m) => m.id as string)
    : []
  const modelList = Array.isArray(provider.models) ? provider.models : Object.keys(provider.models ?? {})
  const candidates = modelList.length > 0 ? modelList : registered
  const model = process.env.EVAL_MODEL || (candidates.includes('deepseek-flash') ? 'deepseek-flash' : candidates[0])
  if (!model) throw new Error('未找到可用模型')

  const md = await fs.readFile(
    process.env.EVAL_ROUTER_PROMPT ?? path.resolve('src/agents/prompts/.github/agents/router.md'),
    'utf8',
  )
  const roleBlock = buildRoleBlock(md, { name: 'router' })

  const filter = process.argv.slice(2).filter((a) => !a.startsWith('-'))
  const cases = CASES.filter((c) => filter.length === 0 || filter.includes(c.id))
  const repeat = Math.max(1, Number(process.env.EVAL_REPEAT ?? '1') || 1)

  const showId = process.env.EVAL_SHOW_PROMPT
  if (showId) {
    const target = CASES.find((c) => c.id === showId)
    if (!target) throw new Error(`未知案例: ${showId}`)
    console.log(`===== PROMPT ${showId} =====\n${buildCasePrompt(target, roleBlock)}\n===== END =====`)
    return
  }

  console.log('=== router 分流实测 ===')
  console.log(`provider=${providerName} model=${model} cases=${cases.length} repeat=${repeat}\n`)

  const rows: Array<{ id: string; title: string; expect: string; reps: RepResult[]; pass: boolean }> = []
  for (const c of cases) {
    const prompt = buildCasePrompt(c, roleBlock)
    const reps: RepResult[] = []
    for (let i = 0; i < repeat; i++) {
      const start = Date.now()
      try {
        const raw = await callLlm(provider.baseUrl, provider.apiKey, model, prompt)
        const parsed = extractJson(raw)
        const { pass, detail } = checkCase(c, parsed)
        reps.push({ pass, jsonOk: true, detail, raw, ms: Date.now() - start })
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err)
        reps.push({ pass: false, jsonOk: false, detail, raw: '', ms: Date.now() - start })
      }
    }
    const pass = reps.every((r) => r.pass)
    rows.push({ id: c.id, title: c.title, expect: c.expect.decision, reps, pass })
    console.log(
      `[${pass ? 'PASS' : 'FAIL'}] ${c.id}  ${c.title}` +
        (repeat > 1 ? `  reps=${reps.map((r) => (r.pass ? 'o' : 'x')).join('')}` : ''),
    )
    if (!pass) {
      for (const r of reps.filter((x) => !x.pass)) {
        console.log(`       ${r.detail}`)
        if (r.raw) console.log(`       RAW: ${r.raw.replace(/\n/g, ' ').slice(0, 300)}`)
      }
    }
  }

  const passed = rows.filter((r) => r.pass).length
  const jsonOkCount = rows.filter((r) => r.reps.every((x) => x.jsonOk)).length
  console.log(`\n=== 汇总: 分流 ${passed}/${rows.length} PASS · JSON 合法 ${jsonOkCount}/${rows.length} ===`)
  if (passed < rows.length) process.exitCode = 1

  if (process.env.EVAL_OUT) {
    const out = path.resolve(process.env.EVAL_OUT)
    await fs.mkdir(path.dirname(out), { recursive: true })
    await fs.writeFile(
      out,
      JSON.stringify({ provider: providerName, model, at: new Date().toISOString(), rows }, null, 2),
      'utf8',
    )
    console.log(`已写 ${out}`)
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
