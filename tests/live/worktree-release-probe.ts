/**
 * 结单删 worktree 探针 —— 在真 Windows + 真 git 上验证「目录被占用 → 删不掉 → 释放 → 删得掉」。
 *
 * 为什么需要它：`tests/git/remove-worktree.test.ts` 里 git runner 是脚本化的，只有真机能
 * 确认 git 的报错文案真的落进 `isBlockedDelete`、重试窗口真的够、以及 SDK `disconnect()`
 * 真的会带走 MCP 子进程。
 *
 * 第一段（判定用）：真 git 仓库 + 真 worktree + 真子进程把 worktree 当 cwd
 *   → `removeWorktree` 必须失败；杀掉子进程后必须成功。
 * 第二段（判定用）：建工人会话拉起 playwright MCP → `disconnect()` 后子进程必须消失，
 *   且 worktree 删得掉。MCP 在本机可能自己崩溃重启，故进程清单只打印不判定。
 *
 * 运行：npx tsx tests/live/worktree-release-probe.ts
 */
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { loadWorkspaceConfig } from '../../src/config/global.js'
import { buildInference } from '../../src/config/resolve.js'
import { compileSessionSpec } from '../../src/flows/spec.js'
import { addWorktree, createGitRunner, removeWorktree } from '../../src/git/index.js'
import { createHarnessClient } from '../../src/harness/copilot/index.js'
import { disabledServersFor } from '../../src/harness/mcp.js'

/** 命令行含 `@playwright/mcp` 的进程 pid */
function playwrightPids(): Set<number> {
  const raw = execFileSync(
    'powershell',
    [
      '-NoProfile',
      '-Command',
      "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*@playwright/mcp*' } | ForEach-Object { $_.ProcessId }",
    ],
    { encoding: 'utf8' },
  )
  return new Set(
    raw
      .split(/\r?\n/)
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0),
  )
}

/** 各进程的当前工作目录（Windows 无公开 API，靠 psutil；仅用于打印） */
function cwdOf(pids: readonly number[]): string {
  if (pids.length === 0) return '(none)'
  const script = [
    'import sys, psutil',
    'for raw in sys.argv[1:]:',
    '    try:',
    '        print(raw, psutil.Process(int(raw)).cwd())',
    '    except Exception:',
    "        print(raw, '已退出')",
  ].join('\n')
  try {
    return execFileSync('python', ['-c', script, ...pids.map(String)], { encoding: 'utf8' }).trim()
  } catch (error) {
    return `(psutil 不可用: ${(error as Error).message.split('\n')[0]})`
  }
}

function killTree(pids: Iterable<number>): void {
  for (const pid of pids) {
    try {
      execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore' })
    } catch {
      // 已经退出
    }
  }
}

async function main(): Promise<void> {
  const config = await loadWorkspaceConfig('data')
  const project = config.defaultProject
  const inference = buildInference(config.global, project, ['worker'])
  const home = path.join(os.homedir(), '.copilot')
  const git = createGitRunner()

  const repo = mkdtempSync(path.join(os.tmpdir(), 'sa-wt-probe-'))
  const worktree = path.join(repo, '.worktrees', project.id, 't-probe-001')
  const second = path.join(repo, '.worktrees', project.id, 't-probe-002')
  let failures = 0
  const check = (ok: boolean, label: string, detail = ''): void => {
    if (!ok) failures += 1
    console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` —— ${detail}` : ''}`)
  }

  await git(['init', '-q'], { cwd: repo })
  writeFileSync(path.join(repo, 'README.md'), 'probe\n')
  await git(['add', '-A'], { cwd: repo })
  await git(
    ['-c', 'user.email=probe@example.com', '-c', 'user.name=probe', 'commit', '-q', '-m', 'init'],
    { cwd: repo },
  )
  const base = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repo })).stdout.trim()
  await addWorktree(git, { repoPath: repo, worktree, baseBranch: base, taskId: 't-probe-001' })
  console.log(`repo = ${repo}`)

  let workers: ReturnType<typeof createHarnessClient> | undefined
  let handle: Awaited<ReturnType<ReturnType<typeof createHarnessClient>['createSession']>> | undefined
  let spawned: number[] = []

  try {
    // ---- 第一段：真占用 → 真失败 → 释放 → 真成功 ----
    const blocker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], {
      cwd: worktree,
      stdio: 'ignore',
    })
    await once(blocker, 'spawn')

    const blockedError = await removeWorktree(git, { repoPath: repo, worktree }).then(
      () => undefined,
      (error: Error) => error,
    )
    check(Boolean(blockedError), 'worktree 被占用时删除失败', blockedError?.message)

    blocker.kill()
    await once(blocker, 'exit').catch(() => undefined)
    const afterKillError = await removeWorktree(git, { repoPath: repo, worktree }).then(
      () => undefined,
      (error: Error) => error,
    )
    check(!afterKillError, '占用者退出后可删除', afterKillError?.message)

    // ---- 第二段：真 SDK 会话 + 真 MCP 子进程 ----
    workers = createHarnessClient({ baseDirectory: home, mode: 'coding-agent' })
    await addWorktree(git, {
      repoPath: repo,
      worktree: second,
      baseBranch: base,
      taskId: 't-probe-002',
    })
    const all = (await workers.listMcpServers()).map((server) => server.name)
    const disabledMcpServers = disabledServersFor({
      role: 'worker',
      all,
      workerEnabled: ['playwright'],
    })
    const before = playwrightPids()
    handle = await workers.createSession(
      compileSessionSpec({
        role: 'worker',
        cwd: { projectRoot: second, worktreeRoot: second },
        ...(disabledMcpServers.length > 0 ? { disabledMcpServers } : {}),
      }),
      inference,
    )
    await new Promise((done) => setTimeout(done, 5000))
    spawned = [...playwrightPids()].filter((pid) => !before.has(pid))
    console.log(`观察：playwright 子进程 ${spawned.join(', ') || '(none)'}，cwd = ${cwdOf(spawned)}`)
    console.log(
      `观察：会话存活时删除 ${await removeWorktree(git, { repoPath: repo, worktree: second }).then(
        () => '成功（本机 MCP 未占住目录）',
        () => '失败（占用生效）',
      )}`,
    )

    await handle.disconnect().catch(() => undefined)
    await new Promise((done) => setTimeout(done, 3000))
    const alive = playwrightPids()
    const survivors = spawned.filter((pid) => alive.has(pid))
    check(survivors.length === 0, 'disconnect 带走 MCP 子进程', survivors.join(', ') || '全部退出')
    const afterReleaseError = await removeWorktree(git, { repoPath: repo, worktree: second }).then(
      () => undefined,
      (error: Error) => error,
    )
    check(!afterReleaseError, '释放后删得掉', afterReleaseError?.message)
  } catch (error) {
    failures += 1
    console.log(`FAILED: ${error instanceof Error ? error.stack : String(error)}`)
  } finally {
    await handle?.disconnect().catch(() => undefined)
    killTree(spawned)
    try {
      rmSync(repo, { recursive: true, force: true })
    } catch {
      // 留个目录不影响结论
    }
    await workers?.stop().catch(() => undefined)
    console.log(failures === 0 ? '全部 PASS' : `${failures} 项 FAIL`)
    process.exitCode = failures === 0 ? 0 : 1
  }
}

await main()
