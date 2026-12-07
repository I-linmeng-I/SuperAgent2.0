/**
 * ABT 探针 —— 实测「看门狗 abort → 同一会话发『继续』」到底是接续还是重做。
 *
 * 走**真实生产链路**：`RuntimeRouter` + `runWorker`（`agents/worker.ts`），
 * 也就是线上 `/planner` 工人轮的同一份代码（含 watchdog → abort → nudge 循环）。
 *
 * 判据（全部基于磁盘事实，不看模型自述）：
 * - ABT-01 abort 后会话仍可继续（至少完成 1 次续跑）
 * - ABT-02 abort 前已落盘的文件没有丢
 * - ABT-03 进度单调推进（每轮结束时的文件数不减）
 * - ABT-04 已存在的文件没有被重写（mtime 不变 = 没重做）
 *
 * 运行：npx tsx tests/live/abort-continue-probe.ts
 * 调参：PROBE_MAX_TOOL_CALLS=2 PROBE_NUDGE_LIMIT=2 npx tsx tests/live/abort-continue-probe.ts
 *
 * 需要真实 BYOK 凭据（`data/config.json`）。不伪造任何结果。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { runWorker, type WorkerNudgeEvent } from '../../src/agents/worker.js'
import { loadWorkspaceConfig } from '../../src/config/global.js'
import { buildInference } from '../../src/config/resolve.js'
import { compileSessionSpec } from '../../src/flows/spec.js'
import { createHarnessClient } from '../../src/harness/copilot/index.js'
import { RuntimeRouter } from '../../src/harness/router.js'

const TASK = [
  '在当前工作目录完成下面这件事，**一次只创建一个文件**，禁止用一条命令批量创建多个文件：',
  '',
  '1. 创建 notes/step-1.txt，内容只有一行：step 1',
  '2. 创建 notes/step-2.txt，内容只有一行：step 2',
  '3. 创建 notes/step-3.txt，内容只有一行：step 3',
  '4. 创建 notes/step-4.txt，内容只有一行：step 4',
  '5. 创建 notes/DONE.md，内容列出上面 4 个文件',
  '',
  '每完成一个文件立即做下一个，不要停顿、不要询问。全部完成后用一句话总结。',
].join('\n')

interface Snapshot {
  files: Map<string, { mtimeMs: number; content: string }>
}

function readSnapshot(root: string): Snapshot {
  const files = new Map<string, { mtimeMs: number; content: string }>()
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      const rel = path.relative(root, full).replace(/\\/g, '/')
      // 文件可能在建目录与 stat 之间消失（模型正在写），跳过而不是让整次探测失败
      try {
        files.set(rel, { mtimeMs: statSync(full).mtimeMs, content: readFileSync(full, 'utf8').trim() })
      } catch {
        // ignore
      }
    }
  }
  walk(root)
  return { files }
}

function describe(snapshot: Snapshot): string {
  if (snapshot.files.size === 0) return '(空)'
  return [...snapshot.files.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, info]) => `${name}=${JSON.stringify(info.content.slice(0, 20))}`)
    .join(', ')
}

async function main(): Promise<void> {
  console.log('=== ABT 探针：看门狗 abort → 发「继续」是否接续 ===\n')

  const maxToolCalls = Number(process.env.PROBE_MAX_TOOL_CALLS ?? 2)
  const nudgeLimit = Number(process.env.PROBE_NUDGE_LIMIT ?? 2)
  const config = await loadWorkspaceConfig('data')
  const project = config.defaultProject

  const worktree = mkdtempSync(path.join(os.tmpdir(), 'abt-probe-'))
  mkdirSync(path.join(worktree, 'notes'), { recursive: true })
  console.log(`worktree=${worktree}`)
  console.log(`watchdog.maxToolCalls=${maxToolCalls} nudgeLimit=${nudgeLimit}`)
  console.log(`provider=${project.models.worker.provider} model=${project.models.worker.model}\n`)

  const workers = createHarnessClient({ baseDirectory: path.join(os.homedir(), '.copilot'), mode: 'coding-agent' })
  const managers = createHarnessClient({ baseDirectory: path.join(os.homedir(), '.copilot'), mode: 'empty' })
  const registryMap = new Map<string, string>()
  const inference = buildInference(config.global, project, ['worker'])

  const runtime = new RuntimeRouter({
    managers,
    workers,
    registry: {
      find: (p, k) => registryMap.get(`${p}/${k}`),
      save: (p, k, id) => registryMap.set(`${p}/${k}`, id),
    },
    inferenceFor: () => inference,
    compileSpec: (_req, sessionId) =>
      compileSessionSpec({
        role: 'worker',
        cwd: { projectRoot: worktree, worktreeRoot: worktree },
        ...(sessionId ? { sessionId } : {}),
      }),
    transientRetryDelayMs: 0,
  })

  const nudges: WorkerNudgeEvent[] = []
  const afterNudge: Snapshot[] = []
  const progress: { elapsedMs: number; toolCalls: number }[] = []

  let result
  try {
    result = await runWorker(runtime, {
      projectId: 'probe',
      taskId: 'abt',
      prompt: TASK,
      watchdog: { maxToolCalls },
      nudgeLimit,
      // 与生产一致：用工作区指纹判断「这一棒有没有推进」，不只看文本
      probeWorkspace: async () => [...readSnapshot(worktree).files.keys()].sort().join('\n'),
      onNudge: (event) => {
        nudges.push(event)
        const snap = readSnapshot(worktree)
        afterNudge.push(snap)
        const now = runtime.progress('worker:probe/abt')
        if (now) progress.push({ elapsedMs: now.elapsedMs, toolCalls: now.toolCalls })
        console.log(
          `── 第 ${event.attempt}/${nudgeLimit} 次续跑触发：` +
            `${event.reason ?? '-'}，耗时 ${event.elapsedMs}ms，工具 ${event.toolCalls} 次`,
        )
        console.log(`   abort 时的磁盘状态：${describe(snap)}`)
      },
    })
  } catch (error) {
    console.log(`\n[FAIL] runWorker 抛错：${error instanceof Error ? error.message : String(error)}`)
    await workers.stop().catch(() => undefined)
    await managers.stop().catch(() => undefined)
    process.exitCode = 1
    return
  }

  const final = readSnapshot(worktree)
  console.log(`\n── 最终结果 ──`)
  console.log(`nudgeCount=${result.nudgeCount} stalled=${result.stalled} textSegments=${result.textSegments.length}`)
  console.log(`磁盘：${describe(final)}`)
  console.log(`模型自述（末段）：${result.text.replace(/\s+/g, ' ').slice(-400)}`)

  // ── 判据 ────────────────────────────────────────────────
  const results: { id: string; pass: boolean; evidence: string }[] = []

  results.push({
    id: 'ABT-01',
    pass: result.nudgeCount > 0,
    evidence:
      result.nudgeCount > 0
        ? `发生 ${result.nudgeCount} 次续跑且 runWorker 正常返回（会话在 abort 后仍可用）`
        : `未触发续跑（工具调用数未达 ${maxToolCalls}），本项无法验证`,
  })

  const firstSnapshot = afterNudge[0]
  const lost = firstSnapshot
    ? [...firstSnapshot.files.keys()].filter((name) => !final.files.has(name))
    : []
  results.push({
    id: 'ABT-02',
    pass: lost.length === 0,
    evidence: firstSnapshot
      ? `abort 前已有 ${firstSnapshot.files.size} 个文件，结束后缺失 ${lost.length} 个${lost.length > 0 ? `（${lost.join('、')}）` : ''}`
      : '没有采集到 abort 时的快照',
  })

  const counts = afterNudge.map((snap) => snap.files.size)
  let monotonic = true
  let prev = -1
  for (const count of counts) {
    if (count < prev) monotonic = false
    prev = count
  }
  results.push({
    id: 'ABT-03',
    pass: monotonic && final.files.size >= (counts.at(-1) ?? 0),
    evidence: `各次续跑时的文件数 [${counts.join(', ') || '-'}]，最终 ${final.files.size}`,
  })

  // ABT-04：abort 时已存在的文件，结束时 mtime 应当不变（没被重写）
  const rewritten: string[] = []
  for (const snap of afterNudge) {
    for (const [name, before] of snap.files) {
      const after = final.files.get(name)
      if (after && after.mtimeMs !== before.mtimeMs) rewritten.push(name)
    }
  }
  results.push({
    id: 'ABT-04',
    pass: rewritten.length === 0,
    evidence:
      rewritten.length === 0
        ? 'abort 前已存在的文件全部未被重写（mtime 未变）'
        : `被重写的文件（疑似重做）：${[...new Set(rewritten)].join('、')}`,
  })

  const expected = ['notes/step-1.txt', 'notes/step-2.txt', 'notes/step-3.txt', 'notes/step-4.txt', 'notes/DONE.md']
  const missing = expected.filter((name) => !final.files.has(name))
  // 完成度不算判据：nudgeLimit 用尽时做不完是额度决定的，不是「工作无效」
  console.log(
    `\n[INFO] ABT-05 完成度：${
      missing.length === 0
        ? `全部完成（${1 + result.nudgeCount} 轮，每轮工具上限 ${maxToolCalls}）`
        : `缺 ${missing.join('、')}（${1 + result.nudgeCount} 轮额度用尽，属预期）`
    }`,
  )
  console.log(
    `[INFO] ABT-06 文本产出：${result.textSegments.length} 段${
      result.textSegments.length > 0 ? `，末段：${result.textSegments.at(-1)?.slice(0, 80)}` : '（全空）'
    }`,
  )

  console.log(`\n── 结论 ──`)
  for (const item of results) {
    console.log(`[${item.pass ? 'PASS' : 'FAIL'}] ${item.id} ${item.evidence}`)
  }

  console.log(
    `\n耗时汇总：${progress.map((p) => `${p.elapsedMs}ms/${p.toolCalls} tools`).join(' → ') || '(快照为空)'}`,
  )

  await workers.stop().catch(() => undefined)
  await managers.stop().catch(() => undefined)
  rmSync(worktree, { recursive: true, force: true })
  if (results.some((item) => !item.pass)) process.exitCode = 1
}

void main().catch((error: unknown) => {
  console.error(`探针自身失败：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
