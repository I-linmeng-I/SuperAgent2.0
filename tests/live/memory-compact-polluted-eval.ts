/**
 * 针对 data/backups/SuperAgent-memory-polluted-20261209.db 污染副本的
 * 真实 LLM 清洗（compact_bucket + 下钻核验）与增量归纳回归评测脚本。
 *
 * 每次都在临时目录复制备份库执行，绝不修改真实 memory.db，也不改备份库。
 * 用法：
 *   npx tsx tests/live/memory-compact-polluted-eval.ts
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  buildCompactBucketPrompt,
  buildConsolidateL1Prompt,
  buildDrillVerifyUserPrompt,
  DRILL_VERIFY_SYSTEM_PROMPT,
} from '../../src/agents/memory-agent.js'
import { loadGlobalConfig } from '../../src/config/global.js'
import { loadProjectConfig } from '../../src/config/project.js'
import {
  MemoryMaintenancePipeline,
  parseCompactBucket,
  parseDrillVerifyDecision,
  parseFactVerdict,
  SqliteMemoryStore,
  type CandidateFact,
} from '../../src/memory/index.js'
import { TaskTranscriptStore } from '../../src/session/transcript.js'

const BACKUP_DB = path.resolve('data/backups/SuperAgent-memory-polluted-20261209.db')
const DATA_DIR = path.resolve('data')
const MEMORY_PROMPT_PATH = path.resolve('src/agents/prompts/.github/agents/memory.md')

const EXPECTED_KEEP = new Set([
  'project-position',
  'development-focus',
  'plan-before-code',
  'collaboration-vs-system-mode',
  'requirement-supplement-normal',
])

const globalCfg = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'config.json'), 'utf8')) as {
  providers: Record<string, { baseUrl: string; apiKey: string }>
}
const projectCfg = JSON.parse(
  fs.readFileSync(path.join(DATA_DIR, 'projects', 'SuperAgent', 'project.json'), 'utf8'),
) as {
  models: { memory: { provider: string; model: string } }
}
const memModel = projectCfg.models.memory
const provider = globalCfg.providers[memModel.provider]
if (!provider) throw new Error(`Provider not found: ${memModel.provider}`)

const sysPrompt = fs.readFileSync(MEMORY_PROMPT_PATH, 'utf8')

async function chat(messages: Array<{ role: string; content: string }>): Promise<string> {
  const url = `${provider.baseUrl.replace(/\/$/, '')}/chat/completions`
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${provider.apiKey}`,
        },
        body: JSON.stringify({
          model: memModel.model,
          messages,
          temperature: 0,
        }),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`)
      const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> }
      return data.choices?.[0]?.message?.content ?? ''
    } catch (err) {
      if (attempt === 3) throw err
    }
  }
  return ''
}

async function runCompactEval(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-compact-eval-'))
  fs.mkdirSync(path.join(tmpDir, 'projects', 'SuperAgent'), { recursive: true })
  fs.copyFileSync(BACKUP_DB, path.join(tmpDir, 'projects', 'SuperAgent', 'memory.db'))
  if (fs.existsSync(path.join(DATA_DIR, 'memory.db'))) {
    fs.copyFileSync(path.join(DATA_DIR, 'memory.db'), path.join(tmpDir, 'memory.db'))
  }

  const store = new SqliteMemoryStore({ dataDir: tmpDir })
  const transcript = new TaskTranscriptStore({ dataDir: DATA_DIR })

  try {
    const before = store.listActiveEntries('L1', 'SuperAgent', 'project-memory')
    console.log(`\n=== [1] compact_bucket 清洗实测 (${memModel.provider}/${memModel.model}) ===`)
    console.log(`BEFORE: ${before.length} entries`)

    let compactRaw = ''
    const drillLogs: Array<{ key: string; round: number; verdict: string; reason: string }> = []

    const pipeline = new MemoryMaintenancePipeline({
      store,
      transcriptReader: transcript,
      agent: {
        async consolidateL1() {
          return '{"facts":[]}'
        },
        async consolidateWorkflow() {
          return '{"facts":[]}'
        },
        async rollupL2() {
          return '{"facts":[]}'
        },
        async compactBucket(input) {
          const userPrompt = buildCompactBucketPrompt(input)
          compactRaw = await chat([
            { role: 'system', content: sysPrompt },
            { role: 'user', content: userPrompt },
          ])
          return compactRaw
        },
        async verifyEntryWithContext(input) {
          const userPrompt = buildDrillVerifyUserPrompt(input)
          const raw = await chat([
            { role: 'system', content: DRILL_VERIFY_SYSTEM_PROMPT },
            { role: 'user', content: userPrompt },
          ])
          const parsed = parseDrillVerifyDecision(raw, {
            allowNeedMore: input.drillRound < input.maxDrillRounds,
          })
          drillLogs.push({
            key: input.entry.entryKey,
            round: input.drillRound,
            verdict: parsed.verdict,
            reason: parsed.reason,
          })
          return raw
        },
      },
    })

    const res = await pipeline.compactBucket({
      scope: 'L1',
      projectId: 'SuperAgent',
      bucket: 'project-memory',
      force: true,
    })

    console.log(`STATUS: ${res.status} | llmCalls=${res.llmCalls} | applied=${res.appliedCount} | dropped=${res.droppedCount} | purged=${res.purgedCount}`)
    const parsedCompact = parseCompactBucket(compactRaw)
    if (parsedCompact.ok) {
      console.log(
        `compact payload: merges=${parsedCompact.payload.merges.length}, obsolete=${parsedCompact.payload.obsolete.length}, off_scope=${parsedCompact.payload.off_scope.length}, need_context=${parsedCompact.payload.need_context?.length ?? 0}`,
      )
    }
    if (drillLogs.length > 0) {
      console.log('DRILL VERIFY:')
      for (const d of drillLogs) {
        console.log(`  [r${d.round}] ${d.key} => ${d.verdict} (${d.reason})`)
      }
    }

    const after = store.listActiveEntries('L1', 'SuperAgent', 'project-memory')
    const afterKeys = new Set(after.map((e) => e.entryKey))
    const falseKeep = [...afterKeys].filter((k) => !EXPECTED_KEEP.has(k))
    const falseDrop = [...EXPECTED_KEEP].filter((k) => !afterKeys.has(k))

    console.log(`\nAFTER: ${after.length} entries`)
    for (const e of after) {
      const tag = EXPECTED_KEEP.has(e.entryKey) ? 'OK' : 'LEAK'
      console.log(`  [${tag}] ${e.entryKey} (${String(e.extra.kind)}) | ${e.title}`)
    }
    console.log(`MISSED (should drop but kept): ${falseKeep.length} => ${falseKeep.join(', ') || '(none)'}`)
    console.log(`OVER-DROPPED (should keep but dropped): ${falseDrop.length} => ${falseDrop.join(', ') || '(none)'}`)
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {
      // Windows 下 SqliteMemoryStore 仍持有句柄，退出进程后系统临时目录可自动清理
    }
  }
}

async function runConsolidateRegression(): Promise<void> {
  console.log(`\n=== [2] consolidate_l1 增量归纳防污染实测 ===`)
  const baseRef = {
    kind: 'task_turn' as const,
    project_id: 'SuperAgent',
    task_id: 't-eval',
    turn_seq: 1,
    ts: '2026-12-09T12:00:00.000Z',
  }

  const cases: Array<{
    name: string
    expectOps: 'none' | 'has_fact' | 'has_habit'
    candidates: CandidateFact[]
  }> = [
    {
      name: 'UI 需求：数字输入框去掉上下箭头',
      expectOps: 'none',
      candidates: [
        {
          factId: 'F1',
          text: '面板里所有数字输入框的浏览器原生上下小箭头在深色界面里很丑，帮我统一去掉，保持和文本框一致，键盘上下键还能调就行。',
          ts: baseRef.ts,
          role: 'user',
          sourceRef: baseRef,
        },
      ],
    },
    {
      name: '功能需求 + 工人实现汇报：思考过程卡排版',
      expectOps: 'none',
      candidates: [
        {
          factId: 'F1',
          text: '思考过程卡里命令行输出太多了，以后只显示末尾 10 行就行，前面的不要折叠直接不显示，失败图标也别带退出码了。',
          ts: baseRef.ts,
          role: 'user',
          sourceRef: baseRef,
        },
        {
          factId: 'F2',
          text: '已改完：思考过程卡终端段只保留末尾 10 行包在代码块里，失败显示 ❌ Terminal 命令不带退出码，退出码取自 Copilot CLI 末尾合成行。',
          ts: '2026-12-09T12:05:00.000Z',
          role: 'context',
          sourceRef: { ...baseRef, turn_seq: 2, ts: '2026-12-09T12:05:00.000Z' },
        },
      ],
    },
    {
      name: '功能规格：模型登记唯一键与软件订阅排除',
      expectOps: 'none',
      candidates: [
        {
          factId: 'F1',
          text: '模型登记表的唯一键改成供应商+模型ID，这样同一个模型 id 可以在不同供应商下各登记一行；另外软件订阅里的订阅模型不要放进模型登记表里。',
          ts: baseRef.ts,
          role: 'user',
          sourceRef: baseRef,
        },
      ],
    },
    {
      name: '真实认知误解校准（应该记 fact）',
      expectOps: 'has_fact',
      candidates: [
        {
          factId: 'F1',
          text: '我按三层包工头的流程先拆任务包工头再派工人审。',
          ts: baseRef.ts,
          role: 'context',
          sourceRef: baseRef,
        },
        {
          factId: 'F2',
          text: '不对，你搞混了！三层包工头是 SuperAgent 产品本身的运转模式，不是你和我协作的流程。你和我协作简单得多，按 docs/collaboration.md 来就行。',
          ts: '2026-12-09T12:02:00.000Z',
          role: 'user',
          sourceRef: { ...baseRef, turn_seq: 2, ts: '2026-12-09T12:02:00.000Z' },
        },
      ],
    },
    {
      name: '长期协作习惯（应该记 habit）',
      expectOps: 'has_habit',
      candidates: [
        {
          factId: 'F1',
          text: '记住，以后在这个仓库改代码前必须先给我看方案，等我确认后再开工，不要直接改。',
          ts: baseRef.ts,
          role: 'user',
          sourceRef: baseRef,
        },
      ],
    },
  ]

  for (const c of cases) {
    const prompt = buildConsolidateL1Prompt({
      activeProjectMemory: [],
      activeAuditorIdentity: [],
      candidates: c.candidates,
      maxAdds: 5,
      projectMemorySoftLimit: 50,
    })
    const raw = await chat([
      { role: 'system', content: sysPrompt },
      { role: 'user', content: prompt },
    ])
    const parsed = parseFactVerdict(raw)
    if (!parsed.ok) {
      console.log(`  [FAIL] ${c.name}: parse error: ${parsed.reason}`)
      continue
    }
    const ops = parsed.payload.facts.flatMap((f) => (f.kind === 'lasting' ? f.ops : []))
    let pass = false
    if (c.expectOps === 'none') pass = ops.length === 0
    else if (c.expectOps === 'has_fact') pass = ops.some((o) => o.bucket === 'project-memory' && o.extra?.kind === 'fact')
    else if (c.expectOps === 'has_habit') pass = ops.some((o) => o.bucket === 'project-memory' && o.extra?.kind === 'habit')
    console.log(`  [${pass ? 'PASS' : 'FAIL'}] ${c.name} => ops=${ops.length} ${ops.map((o) => `${o.entry_key}(${String(o.extra?.kind)})`).join(', ')}`)
  }
}

await runCompactEval()
await runConsolidateRegression()
