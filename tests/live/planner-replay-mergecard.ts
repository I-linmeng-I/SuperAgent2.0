/**
 * 真实事故回放：`t-mxn2wz2d-003` 第 1 棒被判 `PASS + to_agent=null` → 弹合并卡。
 *
 * 输入全部来自落盘事实（`raw_turn.db` / `memory.db` / `progress.json`），
 * 提示词用生产同一函数 `buildHandoffPrompt` 拼，只把 system 换成 `planner.md` 正文
 * （与 `prompt-eval.ts` 同口径；生产链路里 planner 正文以 role_block 形式在 user 末尾）。
 *
 * 用法：
 *   npx tsx tests/live/planner-replay-mergecard.ts [taskId]
 *   EVAL_REASONING=high npx tsx ...   # 额外请求思考档位，尝试拿思维链
 *
 * 输出：终端 + `tests/live/logs/planner-replay-<taskId>-<ts>.md`
 */

import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { loadWorkspaceConfig } from '../../src/config/global.js'
import { renderTaskChecklist } from '../../src/domain/progress.js'
import { buildHandoffPrompt, localTimeText } from '../../src/flows/handoff.js'
import { renderMemoryForRole } from '../../src/memory/render.js'
import { isL1Bucket, type MemoryEntry } from '../../src/memory/types.js'

const ROOT = path.resolve(import.meta.dirname, '../..')
const OUT: string[] = []
function log(line = ''): void {
  OUT.push(line)
  console.log(line)
}

interface TurnRow {
  turn_seq: number
  speaker_role: 'user' | 'worker'
  worker_name: string | null
  session_id: string
  content: string
  created_at: string
}

/** WAL 里的内容 `readOnly` 读不到：先连同 `-wal`/`-shm` 复制，再以读写模式打开。 */
function copyDb(dir: string, name: string): string {
  const dstDir = path.join(ROOT, 'tempdata', 'replay')
  fs.mkdirSync(dstDir, { recursive: true })
  const dst = path.join(dstDir, name)
  for (const suffix of ['', '-wal', '-shm']) {
    const src = path.join(dir, name + suffix)
    if (fs.existsSync(src)) fs.copyFileSync(src, dst + suffix)
  }
  return dst
}

function readTurns(dir: string): TurnRow[] {
  const db = new DatabaseSync(copyDb(dir, 'raw_turn.db'))
  try {
    return db
      .prepare(
        'SELECT turn_seq, speaker_role, worker_name, session_id, content, created_at FROM raw_turns ORDER BY turn_seq',
      )
      .all() as unknown as TurnRow[]
  } finally {
    db.close()
  }
}

function readMemory(dir: string): MemoryEntry[] {
  const db = new DatabaseSync(copyDb(dir, 'memory.db'))
  try {
    const rows = db
      .prepare(
        `SELECT id, bucket, entry_key, title, body, extra_json, status, proof_count, created_at, updated_at
         FROM memory_entries WHERE status = 'active'`,
      )
      .all() as unknown as Array<Record<string, unknown>>
    return rows.map((row) => ({
      id: String(row.id),
      bucket: String(row.bucket) as MemoryEntry['bucket'],
      entryKey: String(row.entry_key),
      title: String(row.title),
      body: String(row.body),
      extra: JSON.parse(String(row.extra_json ?? '{}')) as Record<string, unknown>,
      status: 'active' as const,
      proofCount: Number(row.proof_count ?? 0),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }))
  } finally {
    db.close()
  }
}

/** 照 `renderCharterText`（src/flows/worker-report.ts:600）的逐行格式手拼。 */
function charterTextOf(entry: MemoryEntry | undefined): string {
  if (!entry) throw new Error('memory.db 里找不到本任务的 active-tasks 条目')
  const extra = entry.extra as Record<string, unknown>
  const facts = Array.isArray(extra.confirmed_facts)
    ? (extra.confirmed_facts as Array<Record<string, unknown>>).filter((f) => f.status === 'active')
    : []
  const factText =
    facts.length > 0
      ? facts.map((f) => `${String(f.id)}: ${String(f.text)}（来源 #t${String(f.source_turn)}）`).join('；')
      : '(无)'
  const nonGoals = Array.isArray(extra.non_goals) ? (extra.non_goals as string[]) : []
  const deviations = Array.isArray(extra.deviation_patterns)
    ? (extra.deviation_patterns as string[])
    : []
  return [
    `任务：${entry.title}`,
    `目标：${entry.body}`,
    `阶段：${String(extra.phase ?? 'active')} · 当前角色：${String(extra.current_agent ?? '') || '(未定)'}`,
    `已确认事实：${factText}`,
    `非目标：${nonGoals.length > 0 ? nonGoals.join('；') : '(无)'}`,
    `下一轮：${String(extra.next_step ?? '') || '(未定)'}`,
    `偏离模式：${deviations.length > 0 ? deviations.join('；') : '(无)'}`,
  ].join('\n')
}

function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)
  const body = fenced?.[1] ?? text
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start === -1 || end <= start) throw new Error(`模型返回不是 JSON：${text.slice(0, 200)}`)
  return JSON.parse(body.slice(start, end + 1))
}

async function callModel(
  cfg: { baseUrl: string; apiKey: string; model: string },
  systemPrompt: string,
  userPrompt: string,
  reasoningEffort: string | undefined,
): Promise<{ content: string; reasoning: string; messageKeys: string[]; note: string }> {
  const url = `${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`
  const attemptOnce = async (effort: string | undefined) => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({
        model: cfg.model,
        temperature: 0,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        ...(effort ? { reasoning_effort: effort } : {}),
      }),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`)
    const data = (await res.json()) as {
      choices?: Array<{ message?: Record<string, unknown> }>
    }
    const message = data.choices?.[0]?.message ?? {}
    return {
      content: String(message.content ?? ''),
      reasoning: String(message.reasoning_content ?? message.reasoning ?? ''),
      messageKeys: Object.keys(message),
      note: effort ? `reasoning_effort=${effort}` : '未带 reasoning_effort',
    }
  }

  try {
    return await attemptOnce(reasoningEffort)
  } catch (err) {
    if (!reasoningEffort) throw err
    log(`[warn] 带 reasoning_effort 的请求失败，回退不带：${err instanceof Error ? err.message : String(err)}`)
    const fallback = await attemptOnce(undefined)
    return { ...fallback, note: `回退（${reasoningEffort} 不被支持）` }
  }
}

async function main(): Promise<void> {
  const taskId = process.argv[2] ?? 't-mxn2wz2d-003'
  const projectId = 'SkiAdventure'
  const taskDir = path.join(ROOT, 'data', 'projects', projectId, taskId)

  const turns = readTurns(taskDir)
  const userTurn = turns.find((t) => t.speaker_role === 'user')
  const workerTurn = [...turns].reverse().find((t) => t.speaker_role === 'worker')
  if (!userTurn || !workerTurn) throw new Error('raw_turn.db 里缺用户轮或工人轮')

  const entries = readMemory(path.join(ROOT, 'data', 'projects', projectId))
  const charterEntry = entries.find(
    (e) => e.bucket === 'active-tasks' && (e.entryKey === taskId || e.extra.task_id === taskId),
  )
  const workflowPlan = entries.find((e) => e.bucket === 'workflow' && e.entryKey === 'plan')
  const expectedOutput = String(workflowPlan?.extra.expected_output ?? '')

  const memoryText = renderMemoryForRole({
    role: 'planner',
    l1Entries: entries.filter((e) => isL1Bucket(e.bucket)),
    l2Entries: entries.filter((e) => !isL1Bucket(e.bucket)),
    currentTaskId: taskId,
  })

  const progressJson = JSON.parse(
    fs.readFileSync(path.join(taskDir, 'progress.json'), 'utf8'),
  ) as { done?: string[]; todos?: string[] }
  const progressText = renderTaskChecklist({
    done: progressJson.done ?? [],
    todos: progressJson.todos ?? [],
  })

  const prompt = buildHandoffPrompt({
    action: 'normal',
    audience: 'audit',
    fromAgent: 'plan',
    toAgent: 'plan',
    charterText: charterTextOf(charterEntry),
    memoryText,
    expectedOutput,
    userMessage: userTurn.content,
    workerOutput: workerTurn.content,
    progressText,
    instruction: '这一轮是工人干完交回来的常规判定',
    currentTime: localTimeText(),
  })

  const plannerMd = fs
    .readFileSync(path.join(ROOT, 'src/agents/prompts/.github/agents/planner.md'), 'utf8')
    .replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n?/, '')
    .trim()

  const { global } = await loadWorkspaceConfig()
  const providers = (global.providers ?? {}) as Record<string, { baseUrl: string; apiKey: string }>
  const providerName = process.env.EVAL_PROVIDER ?? Object.keys(providers)[0]!
  const provider = providers[providerName]
  if (!provider) throw new Error(`provider ${providerName} 不存在`)
  const model = process.env.EVAL_MODEL ?? 'deepseek-flash'

  const ts = new Date().toISOString().replace(/[:.]/g, '-')
  log(`=== 回放 ${projectId}/${taskId} ===`)
  log(`provider=${providerName} model=${model} reasoning=${process.env.EVAL_REASONING ?? '(不请求)'}`)
  log(
    `user_turn=#t${userTurn.turn_seq} worker_turn=#t${workerTurn.turn_seq} (@${workerTurn.worker_name ?? '?'})`,
  )
  log(`worker_output 原文字数=${[...workerTurn.content].length} prompt 总字数=${[...prompt].length}`)
  log('')
  log('----- 回放输入：user prompt -----')
  log(prompt)
  log('----- END -----')
  log('')

  const result = await callModel(
    { baseUrl: provider.baseUrl, apiKey: provider.apiKey, model },
    plannerMd,
    prompt,
    process.env.EVAL_REASONING,
  )

  log(`message 字段=${result.messageKeys.join(',')}（${result.note}）`)
  log('')
  log('----- 思维链 -----')
  log(result.reasoning.trim() || '(模型未返回 reasoning_content：本条为「未验证」)')
  log('----- END -----')
  log('')
  log('----- 模型正文 -----')
  log(result.content.trim())
  log('----- END -----')
  log('')

  let decision: Record<string, unknown> | null = null
  try {
    decision = extractJson(result.content) as Record<string, unknown>
  } catch (err) {
    log(`[fail] 解析失败：${err instanceof Error ? err.message : String(err)}`)
  }
  if (decision) {
    log(
      `判定：verdict=${String(decision.verdict)} action=${String(decision.action)} ` +
        `to_agent=${decision.to_agent === null ? 'null' : String(decision.to_agent)}`,
    )
    log(`reason：${String(decision.reason ?? '')}`)
    log('')
    // 复刻 src/flows/inbound.ts PASS 分支的唯一收尾判据
    const toAgent = decision.to_agent ?? null
    log(
      decision.verdict === 'PASS' && toAgent === null
        ? '代码后果：PASS 且 to_agent=null → 走合并卡出口（notify.sendMergeCard），卡片显示「提议合并」'
        : `代码后果：不在合并卡分支（verdict=${String(decision.verdict)}, to_agent=${String(toAgent)}）`,
    )
  }

  const outFile = path.join(ROOT, 'tests', 'live', 'logs', `planner-replay-${taskId}-${ts}.md`)
  fs.mkdirSync(path.dirname(outFile), { recursive: true })
  fs.writeFileSync(outFile, OUT.join('\n'), 'utf8')
  console.log(`\n[已写入] ${outFile}`)
}

await main()
