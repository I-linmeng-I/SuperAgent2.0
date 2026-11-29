/**
 * 记忆增长速率探针（真实 LLM + 真实 SQLite 管道）。
 *
 * 目的：回答「走 N 个会话会不会把用户画像堆到 100 条」。
 * 与 `prompt-eval.ts` 的区别：它测单点判定正确性，这里测**跨会话累积速率**。
 *
 * 运行：
 *   npx tsx tests/live/memory-growth-probe.ts
 *   SESSIONS=5 TURNS=3 npx tsx tests/live/memory-growth-probe.ts
 *   EVAL_MODEL=deepseek-flash npx tsx tests/live/memory-growth-probe.ts
 *
 * 输出：每会话结束后各桶的 active 条数增量 + 最终分布 + 渲染体积。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { loadWorkspaceConfig } from '../../src/config/global.js'
import { stripFrontmatter } from '../../src/agents/role-block.js'
import { MemoryMaintenancePipeline } from '../../src/memory/maintenance.js'
import { renderMemoryForRole } from '../../src/memory/render.js'
import { SqliteMemoryStore } from '../../src/memory/store.js'
import { BUCKET_MISSIONS, type CandidateFact, type MemoryAgentPort } from '../../src/memory/types.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'

interface ProviderCfg {
  baseUrl: string
  type: string
  apiKey: string
  models: string[] | Record<string, unknown>
}

function wire(
  input: Parameters<MemoryAgentPort['consolidate']>[0],
): string {
  return JSON.stringify(
    {
      mode: input.mode,
      bucket: input.bucket,
      mission: `记什么：${input.mission.recordWhat}。禁止记什么：${input.mission.forbidWhat}。`,
      capacity_note: `当前 ${input.capacityHint}`,
      max_adds: input.maxAdds ?? null,
      existing_entries: input.activeEntries.map((e) => ({
        entry_key: e.entryKey,
        title: e.title,
        body: e.body,
        extra: e.extra,
        updated_at: e.updatedAt,
      })),
      global_entries: (input.globalEntries ?? []).map((e) => ({
        entry_key: e.entryKey,
        title: e.title,
        body: e.body,
      })),
      new_facts: input.candidates.map((c) => ({
        fact_id: c.factId,
        text: c.text,
        ts: c.ts,
        speaker_role: c.speakerRole ?? 'user',
      })),
    },
    null,
    2,
  )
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
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model, temperature: 0, messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ] }),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`)
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> }
      const content = data.choices?.[0]?.message?.content
      if (!content) throw new Error('模型返回空内容')
      return content
    } catch (err) {
      lastErr = err
      if (attempt < 3) await new Promise((r) => setTimeout(r, 1500 * attempt))
    }
  }
  throw lastErr
}

/** 模拟对话：同一个项目、连续多个会话，每轮 3 句用户发言 */
const SESSION_SCRIPTS: string[][] = [
  [
    '我们要做一个公司内部的周报系统，前端用 Vue3，后端 FastAPI，数据库先上 SQLite 就够。',
    '以后所有代码注释都用中文写，变量名保持英文。',
    '我不喜欢过度设计，能跑通的最小实现优先。',
    '接口统一返回 {code, data, msg} 这种结构，别用 RESTful 的状态码表达业务错误。',
    '每次改完代码，先自己跑一遍 lint 再告诉我。',
    '周报的自动汇总先别做 AI 摘要，纯模板拼装就行。',
  ],
  [
    '补充一下，周报系统要支持导出 Word，不要 PDF。',
    '前端组件库用 Element Plus，别自己造轮子。',
    '所有时间字段统一存 UTC，展示时转北京时间。',
    '部署走内网 Docker，不用上云。',
    '日志打印要带上请求 ID，方便排查。',
    '这个项目不要做权限系统，所有人都是管理员。',
  ],
  [
    '再说一遍，注释必须中文，这个很重要。',
    '数据库迁移用 Alembic，别手改表结构。',
    '周报的提交截止时间是每周五 18 点，后端要校验。',
    '前端表格超过 500 行要分页，别一次渲染完。',
    '不要引入 Redis，缓存先用内存字典。',
  ],
  [
    '这个项目的前端路由用 vue-router，别引入别的。',
    '接口文档用 OpenAPI 自动生成，别手写。',
    '所有金额字段用 decimal，不要用 float。',
    '定时任务用 APScheduler，别自己写 cron 解析。',
    '还是那句，改完代码先跑 lint 再说。',
    '不确定的地方先问我，不要自己拍脑袋定。',
  ],
  [
    '周报的模板字段就按我给的 Excel 来，别改结构。',
    '单元测试用 pytest，覆盖率要过 80%。',
    '配置统一走 .env，不要硬编码。',
    '日志级别默认 INFO，调试才开 DEBUG。',
    '任务排期这块，你先出个方案我看看再动手。',
    '导出 Word 的时候记得保留中文字体。',
  ],
  [
    '前端状态管理用 Pinia，别用 Vuex。',
    '后端的异常统一捕获，别让原始堆栈返回给前端。',
    '数据库连接池大小先设 10。',
    '部署脚本要能做健康检查。',
    '每次提 PR 前先自己 review 一遍。',
    '代码注释必须中文，最后强调一次。',
  ],
]

async function main(): Promise<void> {
  const sessions = Number(process.env.SESSIONS ?? SESSION_SCRIPTS.length)
  const { global } = await loadWorkspaceConfig()
  const providers = (global.providers ?? {}) as Record<string, ProviderCfg>
  const providerName = Object.keys(providers)[0]
  if (!providerName) throw new Error('data/config.json 未配置任何 provider')
  const provider = providers[providerName]!
  const modelList = Array.isArray(provider.models)
    ? provider.models
    : Object.keys(provider.models ?? {})
  const model = process.env.EVAL_MODEL || (modelList.includes('deepseek-flash') ? 'deepseek-flash' : modelList[0])
  if (!model) throw new Error('未找到可用模型')

  const systemPrompt = stripFrontmatter(
    await fs.readFile(path.resolve('src/agents/prompts/.github/agents/memory.md'), 'utf8'),
  ).trim()

  const tmpDir = mkdtempSync(join(tmpdir(), 'superagent-mem-growth-'))
  const transcript = new TaskTranscriptStore(tmpDir)
  const store = new SqliteMemoryStore({ dataDir: tmpDir, transcriptReader: transcript })

  let llmCalls = 0
  const agent: MemoryAgentPort = {
    async consolidate(input) {
      llmCalls++
      return callLlm(provider.baseUrl, provider.apiKey, model, systemPrompt, wire(input))
    },
    async adjudicateDedup(input) {
      llmCalls++
      const userPrompt = JSON.stringify({
        mode: input.mode,
        bucket: input.bucket,
        left: { entry_key: input.left.entryKey, title: input.left.title, body: input.left.body, extra: input.left.extra },
        right: { entry_key: input.right.entryKey, title: input.right.title, body: input.right.body, extra: input.right.extra },
      }, null, 2)
      return callLlm(provider.baseUrl, provider.apiKey, model, systemPrompt, userPrompt)
    },
  }

  const pipeline = new MemoryMaintenancePipeline({
    store,
    transcriptReader: transcript,
    agent,
    maxAddsPerCall: 5,
    l2WorkerEntryLimit: 10,
  })

  console.log(`=== 记忆增长速率探针 ===`)
  console.log(`provider=${providerName} model=${model} sessions=${sessions}\n`)

  const history: Array<Record<string, number>> = []

  for (let s = 0; s < sessions; s++) {
    const script = SESSION_SCRIPTS[s % SESSION_SCRIPTS.length]!
    const projectId = 'probe-project'
    const taskId = `t_${s + 1}`

    for (const [i, content] of script.entries()) {
      transcript.appendTurn(projectId, taskId, {
        sessionId: `sess_${s + 1}`,
        speakerRole: 'user',
        content,
        createdAt: new Date(Date.UTC(2026, 10, 20 + s, 1, i * 5)).toISOString(),
      })
    }

    const label = `会话${s + 1}`

    // 触发顺序（2026-11-26 定稿）：rollup 在 update 之前。
    // 目的：先把已知的 L1 条目提升为全局，再归纳新轮次，使 global_entries 尽量非空。
    const l2Results: string[] = []
    for (const target of ['user-profile', 'collaboration-habits'] as const) {
      const r = await pipeline.rollupL1ToL2({
        projectId,
        sourceL1Buckets: ['calibration', 'collaboration-preferences'],
        targetL2Bucket: target,
      })
      l2Results.push(
        `${target}:+${r.appliedCount}(drop${r.droppedCount}` +
          `${r.boundEnforced ? `,bound${r.boundEnforced}` : ''}` +
          `${r.l1Invalidated ? `,L1 invalidated${r.l1Invalidated}` : ''})`,
      )
    }

    const l1Results: string[] = []
    for (const bucket of ['calibration', 'collaboration-preferences'] as const) {
      const r = await pipeline.updateL1FromTask({
        projectId,
        taskId,
        bucket,
        triggerSource: 'task_lifecycle',
      })
      l1Results.push(`${bucket}:+${r.appliedCount}(drop${r.droppedCount})`)
    }

    const snapshot: Record<string, number> = {}
    for (const bucket of ['calibration', 'collaboration-preferences', 'user-profile', 'collaboration-habits'] as const) {
      const isL2 = bucket === 'user-profile' || bucket === 'collaboration-habits'
      snapshot[bucket] = isL2
        ? store.listActiveEntries('L2', undefined, bucket).length
        : store.listActiveEntries('L1', projectId, bucket).length
    }
    history.push(snapshot)

    console.log(`${label}  L1[${l1Results.join(' ')}]  L2[${l2Results.join(' ')}]`)
    console.log(`        累计 ${JSON.stringify(snapshot)}`)
  }

  // 全部条目来源分布
  const allL2 = [
    ...store.listActiveEntries('L2', undefined, 'user-profile'),
    ...store.listActiveEntries('L2', undefined, 'collaboration-habits'),
  ]
  const userCount = allL2.filter((e) => e.origin === 'user').length
  const workerCount = allL2.filter((e) => e.origin === 'worker').length

  const rendered = renderMemoryForRole({
    role: 'planner',
    l1Entries: [
      ...store.listActiveEntries('L1', 'probe-project', 'calibration'),
      ...store.listActiveEntries('L1', 'probe-project', 'collaboration-preferences'),
    ],
    l2Entries: allL2,
    currentTaskId: 't_1',
  })

  console.log(`\n=== 汇总 ===`)
  console.log(`LLM 调用: ${llmCalls}`)
  console.log(`L2 条目来源: user=${userCount} worker=${workerCount}`)
  console.log(`最终渲染字符数: ${rendered.length}（约 ${Math.round(rendered.length / 2)} token 量级）`)
  console.log(`\n--- 渲染全文 ---\n${rendered}`)

  store.closeAll()
  transcript.closeAll()
  rmSync(tmpDir, { recursive: true, force: true })
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
