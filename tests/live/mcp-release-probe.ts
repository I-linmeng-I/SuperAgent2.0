/**
 * 会话释放探针 —— 验证「`session.disconnect()` 是否连带终止它拉起的 MCP 子进程」。
 *
 * 为什么需要它：合并卡要删 worktree，而工人会话的 MCP 子进程 cwd 就是 worktree，
 * Windows 上目录被当 cwd 占用时 `git worktree remove --force` 也删不掉。方案 A
 * （删 worktree 前先释放工人会话）成立的前提就是 disconnect 能把子进程带走。
 *
 * 判据：临时目录里建一个**只放行 playwright** 的工人会话 → 记录新增的 MCP 进程 pid
 * → disconnect → 这些 pid 是否消失 → 临时目录是否可删。
 *
 * 运行：npx tsx tests/live/mcp-release-probe.ts
 */
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { loadWorkspaceConfig } from '../../src/config/global.js'
import { buildInference } from '../../src/config/resolve.js'
import { compileSessionSpec } from '../../src/flows/spec.js'
import { createHarnessClient } from '../../src/harness/copilot/index.js'
import { disabledServersFor } from '../../src/harness/mcp.js'

/** 命令行含 `@playwright/mcp` 的进程 pid（本机所有宿主，靠 pid 差集定位自己的） */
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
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
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'sa-release-'))
  console.log(`temp cwd = ${cwd}`)

  const workers = createHarnessClient({ baseDirectory: home, mode: 'coding-agent' })
  let spawned: number[] = []

  try {
    const all = (await workers.listMcpServers()).map((server) => server.name)
    const disabledMcpServers = disabledServersFor({ role: 'worker', all, workerEnabled: ['playwright'] })
    const spec = compileSessionSpec({
      role: 'worker',
      cwd: { projectRoot: cwd, worktreeRoot: cwd },
      ...(disabledMcpServers.length > 0 ? { disabledMcpServers } : {}),
    })
    console.log(`discovered ${all.length}: ${all.join(', ')}`)
    console.log(`disabled(MCP) = ${disabledMcpServers.join(', ') || '(none)'}`)

    const before = playwrightPids()
    console.log(`playwright 进程（建会话前）: ${[...before].join(', ') || '(none)'}`)

    const startedAt = Date.now()
    const handle = await workers.createSession(spec, inference)
    console.log(`createSession = ${Date.now() - startedAt}ms`)

    spawned = [...playwrightPids()].filter((pid) => !before.has(pid))
    console.log(`本次新增 playwright 进程: ${spawned.join(', ') || '(none)'}`)
    if (spawned.length === 0) {
      console.log('结论：无法判定（MCP 未在建会话时启动），探针不足')
      await handle.disconnect().catch(() => undefined)
      return
    }

    await handle.disconnect()
    console.log('disconnect() 已返回，等 3s 观察子进程…')
    await sleep(3000)

    const alive = spawned.filter((pid) => playwrightPids().has(pid))
    console.log(`disconnect 后仍存活: ${alive.join(', ') || '(none)'}`)

    try {
      rmSync(cwd, { recursive: true, force: true })
      console.log(`目录可删: YES ${cwd}`)
    } catch (error) {
      console.log(`目录可删: NO  ${error instanceof Error ? error.message : String(error)}`)
    }

    console.log(
      alive.length === 0
        ? '结论：disconnect 连带终止 MCP 子进程 —— 方案 A 成立，释放后再删 worktree 可行'
        : '结论：disconnect 后子进程仍在 —— 方案 A 需补充按路径清理子进程的兜底',
    )
  } catch (error) {
    console.log(`FAILED: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  } finally {
    killTree(spawned)
    try {
      rmSync(cwd, { recursive: true, force: true })
    } catch {
      // 探针失败时留个目录不影响结论
    }
    await workers.stop().catch(() => undefined)
  }
}

await main()
