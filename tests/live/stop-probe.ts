/**
 * STOP 探针 —— 用真实 Copilot harness 验证 `runtime.abort()`（`/stop` 的底层动作）
 * 是否真的能停住正在跑的一轮工人输出。
 *
 * 走**真实生产链路**：`RuntimeRouter` + `runWorker`（`agents/worker.ts`），
 * 也就是线上 `/stop` 触发的同一份中止代码。
 *
 * 判据（全部基于时间与磁盘事实，不看模型自述）：
 * - STOP-LIVE-01 `abort()` 返回后 `runWorker` 在限定时间内以 `aborted` 结束
 * - STOP-LIVE-02 结束后 `runtime.progress()` 不再报告该会话在跑
 * - STOP-LIVE-03 中止后工作区文件数不再增长（模型真的停住，没有继续写）
 *
 * 运行：npx tsx tests/live/stop-probe.ts
 * 需要真实 BYOK 凭据（`data/config.json`）。不伪造任何结果。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { runWorker } from '../../src/agents/worker.js'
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
  '5. 创建 notes/step-5.txt，内容只有一行：step 5',
  '6. 创建 notes/step-6.txt，内容只有一行：step 6',
  '7. 创建 notes/step-7.txt，内容只有一行：step 7',
  '8. 创建 notes/step-8.txt，内容只有一行：step 8',
  '',
  '每完成一个文件立即做下一个，不要停顿、不要询问。全部完成后用一句话总结。',
].join('\n')

function listFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else out.push(path.relative(root, full).replace(/\\/g, '/'))
    }
  }
  walk(root)
  return out.sort()
}

async function main(): Promise<void> {
  console.log('=== STOP 探针：真实 harness 上 abort() 是否真的停住工人轮 ===\n')

  const config = await loadWorkspaceConfig('data')
  const project = config.defaultProject
  const worktree = mkdtempSync(path.join(os.tmpdir(), 'stop-probe-'))
  mkdirSync(path.join(worktree, 'notes'), { recursive: true })
  console.log(`worktree=${worktree}`)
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

  const key = 'worker:probe/stop'
  let abortAt = 0
  let abortElapsed = -1
  let filesAtAbort: string[] = []

  const runPromise = runWorker(runtime, {
    projectId: 'probe',
    taskId: 'stop',
    prompt: TASK,
    watchdog: { maxElapsedMs: 10 * 60_000, maxToolCalls: 200, maxIdenticalToolCalls: 10 },
    nudgeLimit: 0,
  })

  type Outcome =
    | { kind: 'rejected'; code?: string; message: string; elapsedMs: number }
    | { kind: 'resolved'; text: string; elapsedMs: number }
    | { kind: 'timeout'; elapsedMs: number }
  // 先挂上拒绝处理，避免 abort 后 runPromise 的 rejection 变成未处理异常
  const outcomePromise = runPromise.then(
    (result): Outcome => ({
      kind: 'resolved',
      text: result.text.slice(0, 120),
      elapsedMs: Date.now() - abortAt,
    }),
    (error: unknown): Outcome => ({
      kind: 'rejected',
      ...(error && typeof error === 'object' && 'code' in error
        ? { code: String((error as { code?: unknown }).code) }
        : {}),
      message: error instanceof Error ? error.message : String(error),
      elapsedMs: Date.now() - abortAt,
    }),
  )

  // 等待模型真的开始落盘（至少写出 1 个文件）后再按 `/stop` 的同一动作中止，
  // 这样「中止后不再继续写文件」才是可验证的事实
  const waitStarted = Date.now()
  while (Date.now() - waitStarted < 180_000) {
    const progress = runtime.progress(key)
    const files = listFiles(worktree)
    if (progress && files.length > 0) {
      filesAtAbort = files
      console.log(
        `触发中止：elapsed=${progress.elapsedMs}ms toolCalls=${progress.toolCalls} 磁盘文件=${filesAtAbort.length}`,
      )
      abortAt = Date.now()
      const t0 = Date.now()
      await runtime.abort(key)
      abortElapsed = Date.now() - t0
      console.log(`abort() 返回：${abortElapsed}ms`)
      break
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  if (abortAt === 0) {
    console.log('[FAIL] STOP-LIVE-00 180s 内没有观察到落盘活动，无法测试中止')
    await workers.stop().catch(() => undefined)
    await managers.stop().catch(() => undefined)
    rmSync(worktree, { recursive: true, force: true })
    process.exitCode = 1
    return
  }

  const settleTimeoutMs = 20_000
  const outcome = await Promise.race<Outcome>([
    outcomePromise,
    new Promise<Outcome>((resolve) => {
      setTimeout(() => resolve({ kind: 'timeout', elapsedMs: Date.now() - abortAt }), settleTimeoutMs)
    }),
  ])

  console.log(
    `runWorker 结果：${outcome.kind} elapsedSinceAbort=${outcome.elapsedMs}ms` +
      (outcome.kind === 'rejected'
        ? ` code=${outcome.code ?? '-'} message=${outcome.message.slice(0, 160)}`
        : outcome.kind === 'resolved'
          ? ` text=${JSON.stringify(outcome.text)}`
          : ''),
  )

  const progressAfter = runtime.progress(key)
  console.log(`abort 后 runtime.progress=${progressAfter ? JSON.stringify(progressAfter) : 'undefined'}`)

  // 再等 8 秒，观察模型是否还在后台继续写文件
  const beforeWait = listFiles(worktree)
  await new Promise((resolve) => setTimeout(resolve, 8_000))
  const afterWait = listFiles(worktree)
  const added = afterWait.filter((file) => !beforeWait.includes(file))
  console.log(
    `磁盘：abort 时 ${filesAtAbort.length} 个 → 收尾时 ${beforeWait.length} 个 → 再等 8s 后 ${afterWait.length} 个` +
      (added.length > 0 ? `（新增：${added.join(', ')}）` : '（无新增）'),
  )

  // 停止后再给同一会话发一条新消息：必须正常发送并得到回复（对应「已 stop 后正常发送」）
  let followText = ''
  let followError = ''
  try {
    const follow = await runWorker(runtime, {
      projectId: 'probe',
      taskId: 'stop',
      prompt: '只回复两个字：收到。不要调用任何工具。',
      watchdog: { maxElapsedMs: 120_000, maxToolCalls: 10, maxIdenticalToolCalls: 10 },
      nudgeLimit: 0,
    })
    followText = follow.text.trim()
  } catch (error) {
    followError = error instanceof Error ? error.message : String(error)
  }
  const followStopped = runtime.wasStopped(key)
  console.log(
    `停止后新消息：${followText ? `reply=${JSON.stringify(followText.slice(0, 60))}` : `失败=${followError.slice(0, 160)}`} wasStopped=${followStopped}`,
  )

  const results = [
    {
      id: 'STOP-LIVE-01',
      pass:
        outcome.kind === 'rejected' &&
        outcome.code === 'aborted' &&
        outcome.elapsedMs <= settleTimeoutMs,
      evidence:
        outcome.kind === 'rejected'
          ? `runWorker 以 code=${outcome.code ?? '-'} 在 abort 后 ${outcome.elapsedMs}ms 结束`
          : `runWorker ${outcome.kind}（abort 后 ${outcome.elapsedMs}ms），未以 aborted 结束`,
    },
    {
      id: 'STOP-LIVE-02',
      pass: progressAfter === undefined,
      evidence:
        progressAfter === undefined
          ? 'abort 后 runtime.progress 为 undefined（running 已清理）'
          : `abort 后 runtime.progress 仍存在：${JSON.stringify(progressAfter)}`,
    },
    {
      id: 'STOP-LIVE-03',
      pass: added.length === 0,
      evidence:
        added.length === 0
          ? '中止后再等 8 秒工作区文件数没有增长（模型已停住）'
          : `中止后仍新增 ${added.length} 个文件：${added.join(', ')}`,
    },
    {
      id: 'STOP-LIVE-04',
      pass: followText.length > 0 && !followStopped,
      evidence:
        followText.length > 0
          ? `停止后同一会话正常回复 ${JSON.stringify(followText.slice(0, 60))}，wasStopped=${followStopped}`
          : `停止后发新消息失败：${followError || '(空回复)'}`,
    },
  ]

  console.log('\n── 结论 ──')
  for (const item of results) {
    console.log(`[${item.pass ? 'PASS' : 'FAIL'}] ${item.id} ${item.evidence}`)
  }

  await workers.stop().catch(() => undefined)
  await managers.stop().catch(() => undefined)
  rmSync(worktree, { recursive: true, force: true })
  if (results.some((item) => !item.pass)) process.exitCode = 1
}

void main().catch((error: unknown) => {
  console.error(`探针自身失败：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
