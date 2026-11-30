/**
 * MCP 政策探针 —— 验证「包工头全禁 MCP」是否真的消除了建会话的 60 秒等待。
 *
 * 背景：`~/.copilot/mcp-config.json` 里的 Unity relay 在编辑器没开时会拖住每次建会话约
 * 60 秒（`docs/test/harness-byok.md`）。政策把 router/planner/memory 的 MCP 全禁，
 * 那么**同一个 home** 下，包工头的会话应该瞬间建好。
 *
 * 运行：npx tsx tests/live/mcp-policy-probe.ts
 */
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { loadWorkspaceConfig } from '../../src/config/global.js'
import { buildInference } from '../../src/config/resolve.js'
import { compileSessionSpec } from '../../src/flows/spec.js'
import { buildSessionOptions } from '../../src/harness/copilot/options.js'
import { createClient } from '../../src/harness/copilot/index.js'
import { disabledServersFor } from '../../src/harness/mcp.js'

async function main(): Promise<void> {
  const config = await loadWorkspaceConfig('data')
  const project = config.defaultProject
  const inference = buildInference(config.global, project, ['router'])
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'sa-policy-'))
  const home = path.join(os.homedir(), '.copilot')
  const manager = createClient({ baseDirectory: home, mode: 'empty' })
  const worker = createClient({ baseDirectory: home, mode: 'coding-agent' })

  try {
    await manager.start()
    const servers = await manager.listMcpServers()
    const all = servers.map((server) => server.name)
    console.log(`discovered ${all.length}: ${all.join(', ')}\n`)

    for (const role of ['router', 'planner', 'memory'] as const) {
      const disabledMcpServers = disabledServersFor({ role, all })
      const spec = compileSessionSpec({
        role,
        cwd: { projectRoot: cwd, taskRoot: cwd, worktreeRoot: cwd },
        ...(disabledMcpServers.length > 0 ? { disabledMcpServers } : {}),
      })
      const startedAt = Date.now()
      await manager.raw.createSession(buildSessionOptions(spec, inference, 'empty'))
      console.log(
        `${role.padEnd(8)} disabled=${String(disabledMcpServers.length).padStart(2)}  createSession=${String(
          Date.now() - startedAt,
        ).padStart(6)}ms`,
      )
    }

    // 工人：白名单只留 github，其余（含 unity）禁用 —— 应同样瞬间建好
    const workerDisabled = disabledServersFor({ role: 'worker', all, workerEnabled: ['github'] })
    const workerSpec = compileSessionSpec({
      role: 'worker',
      cwd: { projectRoot: cwd, worktreeRoot: cwd },
      ...(workerDisabled.length > 0 ? { disabledMcpServers: workerDisabled } : {}),
    })
    const startedAt = Date.now()
    await worker.raw.createSession(buildSessionOptions(workerSpec, inference, 'coding-agent'))
    console.log(
      `worker   disabled=${String(workerDisabled.length).padStart(2)}  createSession=${String(
        Date.now() - startedAt,
      ).padStart(6)}ms  (白名单: github)`,
    )
  } catch (error) {
    console.log(`FAILED: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    await manager.stop().catch(() => undefined)
    await worker.stop().catch(() => undefined)
  }
}

await main()
