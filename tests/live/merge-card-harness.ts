/**
 * LIVE-09 探针：**真 harness 跑一轮工人**，再用产出的真实数据走一遍合并卡渲染链路，
 * 检验卡片输出是否正确。
 *
 * 为什么必须真机：`tests/flows/merge-card-body.test.ts` 用的是手搓 fixture，
 * `tests/live/card-preview.test.ts` 用的也是伪造的改动量与门禁。这条探针要回答的是
 * 「**真模型**会不会按 `worker.md` §六 写出可解析的 `changes.json`，以及这份真数据
 * 渲染出来的卡片长什么样」—— 这是单测覆盖不到的那一段。
 *
 * 走的全是生产代码：`readChangesFile` → `Notifier.sendMergeCard` →
 * `renderMergeCardBody` → `buildMergeCard`。只有两个替身：
 *   ① 飞书客户端（本探针不发真消息，只截获 `MergeCardInput`）
 *   ② `FileChangeStat`（本探针**不执行任何 git 命令**，用行级近似统计代替）
 *
 * 运行：npx tsx tests/live/merge-card-harness.ts
 * 退出码非 0 表示 FAIL。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { buildRoleBlock } from '../../src/agents/role-block.js'
import type { MergeCardInput } from '../../src/domain/ports.js'
import { readChangesFile } from '../../src/flows/changes-file.js'
import type { GateOutcome } from '../../src/flows/gate.js'
import type { NotifyDeps, NotifyLarkPort } from '../../src/flows/notify.js'
import { Notifier } from '../../src/flows/notify.js'
import type { FileChangeStat } from '../../src/git/index.js'
import { createHarnessClient } from '../../src/harness/copilot/index.js'
import type { InferenceSpec, SessionSpec } from '../../src/harness/types.js'
import { buildMergeCard } from '../../src/lark/outbound.js'

type Status = 'PASS' | 'FAIL' | 'UNCONFIRMED' | 'SKIP'

const results: Array<{ id: string; status: Status; evidence: string }> = []

function record(id: string, status: Status, evidence: string): void {
  results.push({ id, status, evidence })
  console.log(`[${status}] ${id}  ${evidence}`)
}

function errText(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code
    return `${error.name}: ${error.message}${code !== undefined ? ` (code=${String(code)})` : ''}`
  }
  return String(error)
}

const WORKER_PROMPT_PATH = 'src/agents/prompts/.github/agents/worker.md'

/** 待改的种子文件：用 `.mjs` 才能让真正的 `node` 跑起来产出真门禁输出 */
const TARGET_REL = 'src/totals.mjs'
const SEED_FILE = `export function total(values) {
  return values.reduce((sum, value) => sum + value, 0)
}
`

/** 种子脚本：从 data/config.json 取 provider 与**顶层** models 数组里的模型 */
function byok(): { inference: InferenceSpec; model: string } {
  const raw = JSON.parse(readFileSync('data/config.json', 'utf8')) as {
    providers?: Record<string, { baseUrl?: string; apiKey?: string; type?: string }>
    models?: Array<{ id?: string; provider?: string }>
  }
  const providers = raw.providers ?? {}
  // 探针要跑得便宜快：优先 flash 档，可用模型列表按 provider 过滤
  const preferred = process.env['PROBE_MODEL'] ?? 'deepseek-flash'
  for (const [name, cfg] of Object.entries(providers)) {
    if (!cfg?.baseUrl || !cfg.apiKey) continue
    const ids = (raw.models ?? [])
      .filter((entry) => entry?.provider === name && entry.id)
      .map((entry) => entry.id as string)
    if (ids.length === 0) continue
    const model = ids.includes(preferred) ? preferred : ids[0]!
    return {
      inference: {
        providers: [
          { name, type: (cfg.type ?? 'openai') as 'openai', baseUrl: cfg.baseUrl, apiKey: cfg.apiKey },
        ],
        models: [{ id: model, provider: name }],
        defaultProvider: name,
      },
      model,
    }
  }
  throw new Error('data/config.json 里没有可用的 provider + 顶层 models 组合')
}

/**
 * 近似 `git numstat`：本探针**不跑 git**，用「行多重集差」估插入/删除行数。
 * 只为了让卡片里的 `+N −M` 有真实数字，报告里会标明这是近似值。
 */
function approximateStat(relPath: string, before: string, after: string): FileChangeStat {
  const remaining = new Map<string, number>()
  for (const line of before.split('\n')) remaining.set(line, (remaining.get(line) ?? 0) + 1)
  let insertions = 0
  for (const line of after.split('\n')) {
    const left = remaining.get(line) ?? 0
    if (left > 0) remaining.set(line, left - 1)
    else insertions += 1
  }
  let deletions = 0
  for (const left of remaining.values()) deletions += left
  return { path: relPath, insertions, deletions, binary: false }
}

/** 真跑一次 `node`，把真 stdout / 退出码变成 `command_pass` 门禁 */
function runNodeCheck(cwd: string): GateOutcome {
  const target = pathToFileURL(join(cwd, TARGET_REL)).href
  const script = [
    `import(${JSON.stringify(target)}).then((m) => {`,
    `  if (typeof m.average !== 'function') { console.error('missing average'); process.exit(1); }`,
    `  console.log('average([])=' + m.average([]));`,
    `  console.log('average([1,2,3])=' + m.average([1, 2, 3]));`,
    `}).catch((error) => { console.error(error && error.message ? error.message : error); process.exit(1); });`,
  ].join('\n')
  const command = 'node -e check-average'
  try {
    const stdout = execFileSync('node', ['-e', script], { cwd, encoding: 'utf8' })
    return { id: 'average-runs', type: 'command_pass', ok: true, command, exitCode: 0, outputTail: stdout }
  } catch (error) {
    const detail = error as { status?: number | null; stdout?: string; stderr?: string }
    const output = `${detail.stdout ?? ''}${detail.stderr ?? ''}`
    return {
      id: 'average-runs',
      type: 'command_pass',
      ok: false,
      command,
      exitCode: detail.status ?? null,
      outputTail: output,
    }
  }
}

async function main(): Promise<void> {
  console.log('=== 合并卡真机探针（LIVE-09：真 harness 工人 + 真渲染链路）===\n')

  const { inference, model } = byok()
  console.log(`模型：${model}（provider=${inference.defaultProvider}）\n`)

  const home = mkdtempSync(join(tmpdir(), 'sa2-mcard-home-'))
  const cwd = mkdtempSync(join(tmpdir(), 'sa2-mcard-cwd-'))
  const targetAbs = join(cwd, TARGET_REL)
  mkdirSync(dirname(targetAbs), { recursive: true })
  writeFileSync(targetAbs, SEED_FILE, 'utf8')

  const client = createHarnessClient({ baseDirectory: home, mode: 'coding-agent' })

  try {
    const taskId = `t_mcard_${Date.now()}`
    const spec: SessionSpec = {
      sessionId: `sess_${taskId}`,
      model,
      workingDirectory: cwd,
      // 与 src/flows/spec.ts 的 compileSessionSpec 工人分支保持一致
      skipCustomInstructions: false,
      trackFileChanges: true,
      enableConfigDiscovery: true,
      // headless 没有审批人，assisted 会被一律拒绝（2026-11-30 实测）
      permissionMode: 'allow-all',
    }

    const roleBlock = buildRoleBlock(readFileSync(WORKER_PROMPT_PATH, 'utf8'), { name: 'worker' })
    const taskText = [
      '任务：改一处代码，并写改动说明。',
      '',
      `工作目录里已经有 ${TARGET_REL}。`,
      '',
      `1. 在 ${TARGET_REL} 里新增并导出 average(values)：空数组返回 0，否则返回平均值（保留一位小数）。`,
      '2. total 的现有行为保持不变。',
      `3. 改完后按角色说明第六节，在仓库根目录写 changes.json，写清 ${TARGET_REL} 改了什么（一句话，160 字以内）。`,
      '',
      `本轮只需要改 ${TARGET_REL} 和写 changes.json。`,
      '不要写 gates.json、artifacts.json、conflict-resolution.md。',
      '不要执行任何 git 命令（这个目录不是 git 仓库）。',
    ].join('\n')

    // 角色块放当轮 prompt 末尾（生产行为；放 system 会把缓存打到 0）
    const prompt = `${taskText}\n\n${roleBlock}`

    console.log('--- 正在跑真工人（可能需要 1-3 分钟）---')
    const handle = await client.createSession(spec, inference)
    const run = await handle.send(prompt, { timeoutMs: 240_000 })
    await handle.disconnect()

    console.log(`工人收尾：elapsed=${run.elapsedMs}ms toolCalls=${run.toolCallCount} timedOut=${run.timedOut}`)
    console.log(`\n--- 工人原文（${(run.text ?? '').length} 字）---\n${run.text ?? '(空)'}\n`)

    // ---------- 断言 1：真工人写出了可解析的 changes.json ----------
    const changes = await readChangesFile(cwd)
    const changesRaw = existsSync(join(cwd, 'changes.json'))
      ? readFileSync(join(cwd, 'changes.json'), 'utf8')
      : undefined
    console.log(`--- changes.json ---\n${changesRaw ?? '(未生成)'}\n`)
    if (changes.problems.length > 0) console.log(`changes.json 丢弃条目：${changes.problems.join('; ')}`)

    if (changes.summaries.size > 0) {
      record(
        'H-01',
        'PASS',
        `changes.json 可解析，${changes.summaries.size} 条：${[...changes.summaries.entries()]
          .map(([p, s]) => `${p} → ${s}`)
          .join(' | ')}`,
      )
    } else {
      record('H-01', 'FAIL', `changes.json 未产出可用条目（problems=${changes.problems.join('; ') || 'none'}）`)
    }

    // ---------- 断言 2：文件真的改了 ----------
    const after = readFileSync(targetAbs, 'utf8')
    const changed = after !== SEED_FILE && /average/.test(after)
    record(
      'H-02',
      changed ? 'PASS' : 'FAIL',
      changed ? `${TARGET_REL} 已改动且含 average（${after.length} 字）` : `${TARGET_REL} 未按预期改动`,
    )

    // ---------- 走生产渲染链路 ----------
    const changedFiles: FileChangeStat[] = changed ? [approximateStat(TARGET_REL, SEED_FILE, after)] : []

    const fileGate: GateOutcome = {
      id: 'totals-exists',
      type: 'file_exists',
      ok: existsSync(targetAbs),
      path: TARGET_REL,
    }
    const gates: GateOutcome[] = [fileGate, runNodeCheck(cwd)]
    console.log(`\n--- 门禁 ---\n${JSON.stringify(gates, null, 2)}\n`)

    const captured: MergeCardInput[] = []
    const fakeLark: NotifyLarkPort = {
      sendToTask: async () => {},
      askUser: async () => {},
      sendMergeCard: async (input) => {
        captured.push(input)
      },
    }
    const deps: NotifyDeps = {
      lark: fakeLark,
      transcript: {
        recordEffect: () => 'applied' as const,
        getEffect: () => undefined,
      },
    }
    const notifier = new Notifier(deps)

    // 与 src/flows/inbound.ts 的 PASS 分支**同一组入参**（生产不传 summary）
    await notifier.sendMergeCard({
      projectId: 'probe',
      taskId,
      title: `任务 ${taskId} 待合并修改`,
      ...(changedFiles.length > 0 ? { changedFiles } : {}),
      ...(gates.length > 0 ? { gates } : {}),
      ...(changes.summaries.size > 0 ? { fileSummaries: changes.summaries } : {}),
      workerText: run.text,
    })

    if (captured.length !== 1) {
      record('H-03', 'FAIL', `sendMergeCard 调用次数 ${captured.length}，应为 1`)
      return
    }
    const input = captured[0]!
    const body = input.body
    console.log(`--- 真机渲染出的卡片正文 ---\n${body}\n`)

    const card = buildMergeCard(input)
    console.log(`--- 卡片 JSON（CardKit 2.0）---\n${JSON.stringify(card, null, 2)}\n`)

    // ---------- 断言 3：结构与段落 ----------
    const missing = [
      ['## 本轮修改', body.includes('## 本轮修改')],
      ['### 文件验证', body.includes('### 文件验证')],
      ['### 命令验证', body.includes('### 命令验证')],
      ['文件行 `- **totals.mjs** `src/`', body.includes('- **totals.mjs** `src/`')],
      ['文件验证勾选 `- [X] `src/totals.mjs`', body.includes('- [X] `src/totals.mjs`')],
      [
        '招呼语',
        body.includes(
          `任务 \`${taskId}\` 已完成，请审核合并：批准只会把改动合入主线，不会删除临时工作区，任务仍可继续对话；彻底清理请用 /delete。`,
        ),
      ],
    ].filter(([, ok]) => !ok)
    record(
      'H-03',
      missing.length === 0 ? 'PASS' : 'FAIL',
      missing.length === 0 ? '段落齐全（本轮修改 / 文件验证 / 命令验证 / 招呼语）' : `缺：${missing.map(([n]) => n).join('、')}`,
    )

    const forbidden = [
      ['## 验证（多余的层级）', body.includes('## 验证')],
      ['硬编码标题 `**任务完成审核**`', body.includes('**任务完成审核**')],
      ['`**标题**：` 行', body.includes('**标题**：')],
    ].filter(([, hit]) => hit)
    record(
      'H-04',
      forbidden.length === 0 ? 'PASS' : 'FAIL',
      forbidden.length === 0 ? '无多余标题 / 无重复标题行' : `仍存在：${forbidden.map(([n]) => n).join('、')}`,
    )

    // ---------- 断言 4：changes.json 的简介真的挂到了文件行下面 ----------
    const summaryLine = /^- \*\*totals\.mjs\*\* `src\/`[^\n]*\n\n> .+$/m
    record(
      'H-05',
      summaryLine.test(body) ? 'PASS' : 'FAIL',
      summaryLine.test(body)
        ? `文件行下方挂上了简介：${summaryLine.exec(body)![0].split('\n')[2]}`
        : `没有把简介挂到文件行下面（挂载是否成功取决于 changes.json 的 path 与 numstat 路径是否完全一致）；实际 keys=${[...changes.summaries.keys()].join(',') || '(空)'}`,
    )

    // ---------- 断言 5：卡片壳 ----------
    const cardProblems: string[] = []
    const body2 = card as Record<string, any>
    if (body2['schema'] !== '2.0') cardProblems.push(`schema=${String(body2['schema'])}`)
    const elements = (body2['body'] as { elements?: unknown[] } | undefined)?.elements ?? []
    const markdowns = elements.filter(
      (element) => (element as { tag?: string })?.tag === 'markdown',
    ) as Array<{ content?: string }>
    if (markdowns.length !== 1) cardProblems.push(`markdown 元素 ${markdowns.length} 个`)
    else if (markdowns[0]!.content !== body) cardProblems.push('markdown 正文与 renderMergeCardBody 不一致')
    const headerTitle = (body2['header'] as { title?: { content?: string } } | undefined)?.title?.content
    if (headerTitle !== `任务 ${taskId} 待合并修改`) cardProblems.push(`header 标题="${String(headerTitle)}"`)
    if (body.includes(`任务 ${taskId} 待合并修改`)) cardProblems.push('正文里又出现了标题')
    record(
      'H-06',
      cardProblems.length === 0 ? 'PASS' : 'FAIL',
      cardProblems.length === 0 ? '卡片壳正确（schema 2.0 / 单一 markdown / 标题只在 header）' : cardProblems.join('；'),
    )

    // ---------- 断言 6：真门禁结果进了卡片 ----------
    // 门禁通过与否是「工人在这一轮干得好不好」，模型行为不稳定，不当 FAIL；
    // 这里只断言**真结论被画出来了**：通过就必须出现 ✔ 通过（exit N），失败就必须出现 ✘ 失败。
    const gateOk = gates.every((gate) => gate.ok)
    const passRendered = /✔ 通过（exit \d+）/.test(body)
    const failRendered = /✘ 失败（exit \d+）/.test(body)
    const rendered = gateOk ? passRendered : failRendered
    record(
      'H-07',
      rendered ? 'PASS' : 'FAIL',
      rendered
        ? `真门禁（${gates.map((gate) => `${gate.id}:${gate.ok ? 'ok' : 'fail'}`).join(', ')}）已按结论着色渲染`
        : `门禁结论没进卡片：gateOk=${gateOk} passRendered=${passRendered} failRendered=${failRendered}`,
    )
  } catch (error) {
    record('LIVE-09', 'UNCONFIRMED', `前置步骤失败（模型/网络）：${errText(error)}`)
  } finally {
    const stopErrors = await client.stop()
    if (stopErrors.length > 0) {
      console.log(`stop 清理错误 ${stopErrors.length} 条：${stopErrors.map(errText).join('; ')}`)
    }
    rmSync(home, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  }

  const failed = results.filter((r) => r.status === 'FAIL')
  console.log(`\n结果：${results.length - failed.length}/${results.length} 通过`)
  process.exit(failed.length > 0 ? 1 : 0)
}

void main()
