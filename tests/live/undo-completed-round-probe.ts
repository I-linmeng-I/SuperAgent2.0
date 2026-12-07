/**
 * UNDO-LIVE —— 真实模型下实测「已完成的轮次也能回退」。
 *
 * 模拟用户的场景：
 *   1. 第 1 棒让模型记住一个暗号 + 在工作区写一个文件（真实完成、已输出）；
 *   2. 第 2 棒问暗号 → 模型答得出（证明上下文里有）；
 *   3. 发 /undo 等价的 rewind：退到第 1 棒开始前，并还原工作区快照；
 *   4. 第 3 棒再问暗号 → 应回答「不知道」，等于前面的提问从会话上下文里消失。
 *
 * 判据：
 * - UNDO-LIVE-01：回退前第 2 棒答出暗号（上下文确实带着第 1 棒）
 * - UNDO-LIVE-02：rewind 返回 success 且 eventsRemoved > 0
 * - UNDO-LIVE-03：工作区里的 undo-proof.txt 被快照还原清掉
 * - UNDO-LIVE-04：回退后第 3 棒答「不知道」（已完成轮次的回答不再留在上下文）
 *
 * 运行（在仓库根执行）：
 *   npx tsx .worktrees/<pid>/<tid>/tests/live/undo-completed-round-probe.ts
 *
 * 需要真实 BYOK 凭据；不伪造结果，模型没按格式回答时如实标 FAIL/UNCONFIRMED。
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { buildInference } from '../../src/config/resolve.js'
import { loadWorkspaceConfig } from '../../src/config/global.js'
import { createGitPort, createGitRunner, worktreePath } from '../../src/git/index.js'
import { createHarnessClient } from '../../src/harness/copilot/index.js'
import { RuntimeRouter } from '../../src/harness/router.js'
import { compileSessionSpec } from '../../src/flows/spec.js'

const exec = promisify(execFile)
const git = async (cwd: string, args: string[]): Promise<string> => {
  const { stdout } = await exec('git', args, { cwd, windowsHide: true })
  return stdout
}

const SECRET = '蓝鲸七号'

function readIfExists(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}

function clip(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

const results: Array<{ id: string; pass: boolean; evidence: string }> = []

function record(id: string, pass: boolean, evidence: string): void {
  results.push({ id, pass, evidence })
  console.log(`[${pass ? 'PASS' : 'FAIL'}] ${id} ${evidence}`)
}

async function main(): Promise<void> {
  console.log('=== UNDO-LIVE 探针：已完成的轮次能否回退 ===\n')

  const root = mkdtempSync(path.join(os.tmpdir(), 'undo-live-'))
  const repo = path.join(root, 'repo')
  mkdirSync(repo, { recursive: true })
  await git(repo, ['init', '-q'])
  await git(repo, ['config', 'user.name', 'UNDO Probe'])
  await git(repo, ['config', 'user.email', 'undo@probe.local'])
  await git(repo, ['config', 'core.autocrlf', 'false'])
  writeFileSync(path.join(repo, 'keep.txt'), 'keep\n')
  await git(repo, ['add', '-A'])
  await git(repo, ['commit', '-q', '-m', 'init'])

  const dataRoot = path.join(root, 'data')
  const projectId = 'probe'
  const taskId = 'undo'
  const worktree = worktreePath(dataRoot, projectId, taskId)
  await git(repo, ['worktree', 'add', '-q', '-b', 'task/undo', worktree, 'HEAD'])

  const config = await loadWorkspaceConfig('data')
  const project = config.defaultProject
  const inference = buildInference(config.global, project, ['worker'])
  const home = path.join(os.homedir(), '.copilot')
  const workers = createHarnessClient({ baseDirectory: home, mode: 'coding-agent' })
  const managers = createHarnessClient({ baseDirectory: home, mode: 'empty' })
  const runtime = new RuntimeRouter({
    managers,
    workers,
    registry: { find: () => undefined, save: () => undefined },
    inferenceFor: () => inference,
    compileSpec: (_req, sessionId) =>
      compileSessionSpec({
        role: 'worker',
        cwd: { projectRoot: worktree, worktreeRoot: worktree },
        ...(sessionId ? { sessionId } : {}),
      }),
    transientRetryDelayMs: 0,
  })
  const port = createGitPort({
    runner: createGitRunner(),
    dataRoot,
    repoPathFor: () => repo,
  })
  const sessionKey = `worker:${projectId}/${taskId}`

  console.log(`worktree=${worktree}`)
  console.log(`model=${inference.models[0]?.id}\n`)

  try {
    await port.snapshotWorktree(projectId, taskId)

    const run1 = await runtime.run({
      role: 'worker',
      projectId,
      sessionKey,
      prompt: [
        `请记住这个暗号：${SECRET}。`,
        '另外在当前工作目录新建文件 undo-proof.txt，内容只写 undo。',
        '完成后只回复：完成。',
      ].join('\n'),
      timeoutMs: 240_000,
    })
    const fileAfterRound1 = readIfExists(path.join(worktree, 'undo-proof.txt'))
    console.log(
      `第 1 棒（${run1.elapsedMs}ms，工具 ${run1.toolCalls} 次）：reply="${clip(run1.text, 60)}" file=${JSON.stringify(fileAfterRound1)}`,
    )

    const run2 = await runtime.run({
      role: 'worker',
      projectId,
      sessionKey,
      prompt: '暗号是什么？只回复暗号本身。',
      timeoutMs: 240_000,
    })
    const remembered = run2.text.includes(SECRET)
    record('UNDO-LIVE-01', remembered, `回退前第 2 棒回答="${clip(run2.text)}"`)

    const points = await runtime.listRewindPoints(projectId, sessionKey)
    const first = points.points[0]
    if (first === undefined) {
      record('UNDO-LIVE-02', false, `没有可回退点：${points.unavailableReason ?? '(unknown)'}`)
      return
    }
    const eventsBefore = (await runtime.listRewindPoints(projectId, sessionKey)).points.length
    const rewind = await runtime.rewind(projectId, sessionKey, first.eventId, 'conversation')
    record(
      'UNDO-LIVE-02',
      rewind.outcome === 'success' && (rewind.eventsRemoved ?? 0) > 0,
      `outcome=${rewind.outcome} eventsRemoved=${rewind.eventsRemoved ?? '(n/a)'} points=${eventsBefore} → ${(await runtime.listRewindPoints(projectId, sessionKey)).points.length}`,
    )

    const restored = await port.restoreRoundSnapshot(projectId, taskId)
    const fileGone = !existsSync(path.join(worktree, 'undo-proof.txt'))
    record(
      'UNDO-LIVE-03',
      restored.status === 'restored' && fileGone,
      `快照还原=${restored.status}，undo-proof.txt 已清=${fileGone}，git status=${(await git(worktree, ['status', '--porcelain'])).trim() || '干净'}`,
    )

    const run3 = await runtime.run({
      role: 'worker',
      projectId,
      sessionKey,
      prompt: `我刚让你记的暗号是什么？只回复暗号；如果不知道就只回复：不知道。`,
      timeoutMs: 240_000,
    })
    const forgotten = !run3.text.includes(SECRET) && /不知道|不清楚|没有|未/.test(run3.text)
    record('UNDO-LIVE-04', forgotten, `回退后第 3 棒回答="${clip(run3.text)}"`)
  } finally {
    await runtime.dispose().catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }

  const failed = results.filter((r) => !r.pass)
  console.log(`\n${failed.length === 0 ? '[PASS]' : '[FAIL]'} UNDO-LIVE 汇总：${results.length - failed.length}/${results.length} 通过`)
  process.exit(failed.length === 0 ? 0 : 1)
}

main().catch((error) => {
  console.error(`[FAIL] UNDO-LIVE 探针执行失败：${error instanceof Error ? error.stack : String(error)}`)
  process.exit(1)
})
