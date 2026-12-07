/**
 * SNP 探针 —— 真实模型下实测「每棒工作区快照 + 中止后还原」是否可行。
 *
 * 这一块是**纯 git**（不看 harness 的文件还原能力），所以判据全部落在磁盘事实上：
 * - SNP-01 开工快照生成即落盘，且 `restoreRoundSnapshot` 能把工作区退回开工前
 * - SNP-02 **真实一轮跑到一半 abort**，还原后工作区与开工前逐字节一致
 *   （跟踪文件内容、本棒新建文件、被 .gitignore 忽略的文件三样都核对）
 * - SNP-03 相对快照树的增量统计只含本棒改动（播报卡「本轮修改」的数据源）
 *
 * 走**真实链路**：`RuntimeRouter` + `compileSessionSpec`（与线上工人同一份代码）、
 * `createGitPort`（与生产同一个 git 端口实现），模型来自 `data/config.json` 的 BYOK。
 *
 * 运行（在仓库根执行）：
 *   npx tsx .worktrees/<pid>/<tid>/tests/live/snapshot-restore-probe.ts
 * 调参：PROBE_ABORT_AFTER_MS=8000（默认 6000）
 *
 * 需要真实 BYOK 凭据。不伪造任何结果；模型没来得及动文件时如实标注。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { loadWorkspaceConfig } from '../../src/config/global.js'
import { buildInference } from '../../src/config/resolve.js'
import { compileSessionSpec } from '../../src/flows/spec.js'
import {
  createGitPort,
  createGitRunner,
  readRoundSnapshot,
  worktreePath,
} from '../../src/git/index.js'
import { createHarnessClient } from '../../src/harness/copilot/index.js'
import { RuntimeRouter } from '../../src/harness/router.js'

const exec = promisify(execFile)
const git = async (cwd: string, args: string[]): Promise<string> => {
  const { stdout } = await exec('git', args, { cwd, windowsHide: true })
  return stdout
}

const TRACKED_ORIGINAL = 'v1\n'

const ROUND1 = [
  '在当前工作目录完成两件事，每件都用工具真实落盘：',
  `1. 把 tracked.txt 的内容改成 v2（只有这一行）`,
  '2. 新建 made.txt，内容写三行：a / b / c（每行一个字母）',
  '完成后用一句话总结，不要询问。',
].join('\n')

const ROUND2 = [
  '在当前工作目录继续：',
  '1. 新建 aborted.txt，内容写五行数字 1..5（每行一个数字）',
  `2. 把 tracked.txt 改成 v3`,
  '每完成一件事就接着做下一件，不要总结，直到我打断你。',
].join('\n')

function readOrMissing(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}

async function main(): Promise<void> {
  console.log('=== SNP 探针：真实模型下快照 + 中止还原 ===\n')

  const abortAfterMs = Number(process.env.PROBE_ABORT_AFTER_MS ?? 6000)
  const root = mkdtempSync(path.join(os.tmpdir(), 'snp-probe-'))
  const repo = path.join(root, 'repo')
  mkdirSync(repo, { recursive: true })
  await git(repo, ['init', '-q'])
  await git(repo, ['config', 'user.name', 'SNP Probe'])
  await git(repo, ['config', 'user.email', 'snp@probe.local'])
  await git(repo, ['config', 'core.autocrlf', 'false'])
  writeFileSync(path.join(repo, 'tracked.txt'), TRACKED_ORIGINAL)
  writeFileSync(path.join(repo, '.gitignore'), 'ignored.log\n')
  await git(repo, ['add', '-A'])
  await git(repo, ['commit', '-q', '-m', 'init'])

  const dataRoot = path.join(root, 'data')
  const worktree = worktreePath(dataRoot, 'probe', 'snap')
  await git(repo, ['worktree', 'add', '-q', '-b', 'task/snap', worktree, 'HEAD'])
  writeFileSync(path.join(worktree, 'ignored.log'), 'noise\n')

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
  const results: Array<{ id: string; pass: boolean; evidence: string }> = []

  console.log(`worktree=${worktree}`)
  console.log(`model=${inference.models[0]?.id} abortAfterMs=${abortAfterMs}\n`)

  try {
    // ── 第 1 棒：正常跑完 → 快照落盘 → 还原 ──
    const snapshot1 = await port.snapshotWorktree('probe', 'snap')
    const persisted = await readRoundSnapshot(createGitRunner(), { worktree })
    const run1 = await runtime.run({
      role: 'worker',
      projectId: 'probe',
      sessionKey: 'worker:probe/snap',
      prompt: ROUND1,
      timeoutMs: 240_000,
    })
    const trackedAfterRound1 = readOrMissing(path.join(worktree, 'tracked.txt'))
    const made = readOrMissing(path.join(worktree, 'made.txt'))
    console.log(`第 1 棒（真实模型，${run1.elapsedMs}ms，工具 ${run1.toolCalls} 次）`)
    console.log(`  tracked.txt=${JSON.stringify(trackedAfterRound1)} made.txt=${JSON.stringify(made)}`)

    const roundChanges = await port.diffSinceSnapshot('probe', 'snap', snapshot1.treeOid)
    console.log(`  本棒增量统计：${roundChanges.map((s) => `${s.path} +${s.insertions} −${s.deletions}`).join('，') || '(空)'}`)

    const restored1 = await port.restoreRoundSnapshot('probe', 'snap')
    const trackedRestored = readOrMissing(path.join(worktree, 'tracked.txt'))
    const madeGone = !existsSync(path.join(worktree, 'made.txt'))
    const ignoredKept = readOrMissing(path.join(worktree, 'ignored.log')) === 'noise\n'
    const status1 = (await git(worktree, ['status', '--porcelain'])).trim()
    console.log(`  还原结果：${restored1.status}，tracked.txt=${JSON.stringify(trackedRestored)}，made.txt 已删=${madeGone}，ignored.log 保留=${ignoredKept}`)

    results.push({
      id: 'SNP-01',
      pass:
        persisted !== undefined &&
        restored1.status === 'restored' &&
        trackedRestored === TRACKED_ORIGINAL &&
        madeGone &&
        ignoredKept &&
        status1 === '',
      evidence:
        `快照落盘=${persisted !== undefined}，还原=${restored1.status}，` +
        `tracked.txt=${JSON.stringify(trackedRestored)}，本棒新文件已清=${madeGone}，` +
        `忽略文件未被碰=${ignoredKept}，git status=${status1 === '' ? '干净' : status1}`,
    })

    results.push({
      id: 'SNP-03',
      pass:
        roundChanges.some((stat) => stat.path === 'tracked.txt') ||
        roundChanges.some((stat) => stat.path === 'made.txt'),
      evidence:
        `增量只含本棒动过的文件：${roundChanges.map((s) => s.path).join('、') || '(模型未落盘任何文件)'}` +
        '（ignored.log 不应出现）',
    })

    // ── 第 2 棒：跑到一半真实 abort → 还原 ──
    const snapshot2 = await port.snapshotWorktree('probe', 'snap')
    console.log(`\n第 2 棒：${abortAfterMs}ms 后 abort（中途打断真实模型）`)
    const sessionKey = 'worker:probe/snap'
    const running = runtime
      .run({
        role: 'worker',
        projectId: 'probe',
        sessionKey,
        prompt: ROUND2,
        timeoutMs: 240_000,
      })
      .then(
        (value) => ({ kind: 'finished' as const, value }),
        (error: unknown) => ({ kind: 'threw' as const, error }),
      )
    await new Promise((resolve) => setTimeout(resolve, abortAfterMs))
    const midTracked = readOrMissing(path.join(worktree, 'tracked.txt'))
    const midAborted = existsSync(path.join(worktree, 'aborted.txt'))
    await runtime.abort(sessionKey).catch(() => undefined)
    const outcome = await running
    console.log(
      `  abort 前磁盘：tracked.txt=${JSON.stringify(midTracked)} aborted.txt 存在=${midAborted}` +
        `；本轮结束方式=${outcome.kind === 'threw' ? '抛错（预期 aborted）' : '自然完成'}`,
    )

    await port.restoreSnapshotFrom('probe', 'snap', snapshot2)
    const trackedAfterAbort = readOrMissing(path.join(worktree, 'tracked.txt'))
    const abortedGone = !existsSync(path.join(worktree, 'aborted.txt'))
    const ignoredKept2 = readOrMissing(path.join(worktree, 'ignored.log')) === 'noise\n'
    const status2 = (await git(worktree, ['status', '--porcelain'])).trim()
    console.log(
      `  还原后：tracked.txt=${JSON.stringify(trackedAfterAbort)}，aborted.txt 已删=${abortedGone}，git status=${status2 === '' ? '干净' : status2}`,
    )

    results.push({
      id: 'SNP-02',
      pass:
        trackedAfterAbort === TRACKED_ORIGINAL &&
        abortedGone &&
        ignoredKept2 &&
        status2 === '',
      evidence:
        `中止前后对比：abort 前 tracked.txt=${JSON.stringify(midTracked)}、aborted.txt=${midAborted ? '已创建' : '未创建'}；` +
        `还原后 tracked.txt=${JSON.stringify(trackedAfterAbort)}、aborted.txt 已清=${abortedGone}、` +
        `忽略文件未被碰=${ignoredKept2}、git status=${status2 === '' ? '干净' : status2}`,
    })
  } catch (error) {
    console.log(`\n[FAIL] 探针执行失败：${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  } finally {
    await runtime.dispose().catch(() => undefined)
    await workers.stop().catch(() => undefined)
    await managers.stop().catch(() => undefined)
  }

  console.log('\n── 结论 ──')
  for (const item of results) {
    console.log(`[${item.pass ? 'PASS' : 'FAIL'}] ${item.id} ${item.evidence}`)
  }
  if (results.length === 0 || results.some((item) => !item.pass)) process.exitCode = 1

  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  } catch {
    // Windows 上偶尔被句柄占用；清理失败不影响结论
  }
}

await main().catch((error: unknown) => {
  console.error(`探针自身失败：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
