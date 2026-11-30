/**
 * MCP 清单探针 —— 测 `client.rpc.mcp.discover()` 的耗时与返回形状。
 *
 * 面板要「打开编辑界面时向 harness 请求一次 MCP 清单」，运行时也要知道
 * 「有哪些 server 该被禁用」，两个都依赖这个调用。先确认它够快、不需建会话。
 *
 * 运行：npx tsx tests/live/mcp-list-probe.ts
 */
import os from 'node:os'
import path from 'node:path'

import { createClient } from '../../src/harness/copilot/index.js'

async function main(): Promise<void> {
  const home = path.join(os.homedir(), '.copilot')
  const client = createClient({ baseDirectory: home, mode: 'empty' })
  try {
    let t = Date.now()
    await client.start()
    console.log(`start=${Date.now() - t}ms`)

    t = Date.now()
    const result = await client.raw.rpc.mcp.discover({ workingDirectory: process.cwd() })
    console.log(`discover=${Date.now() - t}ms servers=${result.servers.length}`)
    for (const server of result.servers) {
      console.log(
        `  - ${server.name.padEnd(22)} source=${String(server.source).padEnd(9)} enabled=${String(
          server.enabled,
        ).padEnd(5)} type=${server.type ?? '-'}`,
      )
    }

    t = Date.now()
    const config = await client.raw.rpc.mcp.config.list()
    console.log(
      `config.list=${Date.now() - t}ms names=${Object.keys(config.servers).join(',')}`,
    )
  } catch (error) {
    console.log(`FAILED: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    await client.stop().catch(() => undefined)
  }
}

await main()
