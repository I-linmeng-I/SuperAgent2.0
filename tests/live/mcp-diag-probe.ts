/**
 * MCP server 加载诊断。
 *
 * 回答：为什么部分 server（github / comfy / unity / markitdown）不出工具清单。
 * 只读：复制真实 home 的 mcp-config.json 到临时目录，不写真实 home、不触发 hooks。
 *
 * 运行：npx tsx tests/live/mcp-diag-probe.ts
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CopilotClient, RuntimeConnection, ToolSet } from '@microsoft/copilot-sdk'
import { loadWorkspaceConfig } from '../../src/config/global.js'

interface ProviderCfg {
  baseUrl: string
  type: string
  apiKey: string
  models: string[]
}

function errText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

function clip(text: string, max = 300): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

async function main(): Promise<void> {
  console.log('=== MCP server 加载诊断 ===\n')

  const { global } = await loadWorkspaceConfig()
  const providers = (global.providers ?? {}) as Record<string, ProviderCfg>
  const providerName = Object.keys(providers)[0]!
  const provider = providers[providerName]!
  const modelId = (provider.models ?? [])[0]!

  const realHome = path.join(os.homedir(), '.copilot')
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'mcpdiag-'))
  await fs
    .copyFile(path.join(realHome, 'mcp-config.json'), path.join(tmpHome, 'mcp-config.json'))
    .catch(() => undefined)
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'mcpdiag-cwd-'))

  // 先看看原始配置里有哪些 server、什么传输类型
  const raw = JSON.parse(
    await fs.readFile(path.join(tmpHome, 'mcp-config.json'), 'utf8').catch(() => '{}'),
  ) as { mcpServers?: Record<string, { type?: string; command?: string; url?: string }> }
  console.log('配置中的 server：')
  for (const [name, cfg] of Object.entries(raw.mcpServers ?? {})) {
    const kind = cfg.type ?? (cfg.url ? 'http?' : 'stdio?')
    console.log(`  - ${name}  type=${kind}${cfg.command ? ` cmd=${clip(cfg.command, 60)}` : ''}${cfg.url ? ` url=${clip(cfg.url, 60)}` : ''}`)
  }
  console.log('')

  const client = new CopilotClient({
    mode: 'empty',
    runtime: RuntimeConnection.forInProcess({ baseDirectory: tmpHome }),
  })

  try {
    await client.start()

    const session = await client.createSession({
      model: modelId,
      inference: {
        providers: [
          { name: providerName, type: provider.type, baseUrl: provider.baseUrl, apiKey: provider.apiKey },
        ],
        models: [{ id: modelId, provider: providerName, name: modelId, wireModel: modelId }],
        defaultProvider: providerName,
      },
      github: { capi: { enabled: false } },
      workingDirectory: cwd,
      tools: { availableTools: new ToolSet().addBuiltIn('*').addMcp('*') },
    })

    const rpc = (session as unknown as { rpc: Record<string, any> }).rpc

    // 事件：抓 mcp_server_status_changed / mcp_servers_loaded
    const statusEvents: string[] = []
    session.on((event: { type: string; data?: unknown }) => {
      if (event.type.startsWith('session.mcp')) {
        statusEvents.push(`${event.type}: ${clip(JSON.stringify(event.data), 240)}`)
      }
    })

    // 跑一轮让 server materialize
    await session.sendAndWait('只回复一个字：好', 150_000).catch((e) => {
      console.log(`首轮失败: ${clip(errText(e), 200)}\n`)
    })

    const configured = (await rpc.mcp.listConfigured()) as {
      servers?: Array<{
        name: string
        enabled: boolean
        source?: string
        live?: { status?: string; error?: string; toolsLoaded?: boolean }
      }>
    }
    console.log('listConfigured：')
    for (const s of configured.servers ?? []) {
      console.log(
        `  - ${s.name}  enabled=${s.enabled} source=${s.source ?? '-'} ` +
          `status=${s.live?.status ?? '-'} toolsLoaded=${String(s.live?.toolsLoaded)}` +
          `${s.live?.error ? ` err=${clip(s.live.error, 160)}` : ''}`,
      )
    }
    console.log('')

    const listed = (await rpc.mcp.list()) as {
      servers?: Array<{ name: string; status?: string; error?: string }>
    }
    console.log('list（materialized）：')
    for (const s of listed.servers ?? []) {
      console.log(`  - ${s.name}  status=${s.status ?? '-'}${s.error ? ` err=${clip(s.error, 160)}` : ''}`)
    }
    console.log('')

    const breakdown = (await rpc.mcp.getToolTokenBreakdown()) as {
      servers?: Array<{ serverName: string; totalTokens: number; tools?: unknown[] }>
    }
    console.log('getToolTokenBreakdown：')
    for (const s of breakdown.servers ?? []) {
      console.log(`  - ${s.serverName}  ${s.totalTokens} tok, tools=${s.tools?.length ?? 0}`)
    }
    console.log('')

    // 对没工具的 server 直接问 listTools，拿到具体错误
    const withTools = new Set((breakdown.servers ?? []).map((s) => s.serverName))
    for (const name of Object.keys(raw.mcpServers ?? {})) {
      if (withTools.has(name)) continue
      const result = await rpc.mcp
        .listTools({ serverName: name })
        .then((r: { tools?: unknown[] }) => `tools=${r.tools?.length ?? 0}`)
        .catch((e: unknown) => `ERR ${clip(errText(e), 200)}`)
      console.log(`  [缺工具] ${name} → ${result}`)
    }

    if (statusEvents.length > 0) {
      console.log('\nMCP 事件：')
      for (const line of statusEvents.slice(0, 20)) console.log(`  ${line}`)
    }

    await session.disconnect()
  } finally {
    await client.stop().catch(() => undefined)
    await fs.rm(tmpHome, { recursive: true, force: true }).catch(() => undefined)
    await fs.rm(cwd, { recursive: true, force: true }).catch(() => undefined)
  }
}

main().catch((error) => {
  console.error(`诊断异常终止: ${errText(error)}`)
  process.exitCode = 1
})
