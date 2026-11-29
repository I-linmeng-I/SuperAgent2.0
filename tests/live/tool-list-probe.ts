/**
 * 内建工具与 MCP 工具清单探针。
 *
 * 回答：给包工头做工具白名单时，可用的**真实工具名**是什么。
 * VS Code 的 `search` / `read` / `web` 是编辑器侧分类名，SDK 的内建工具是另一套 wire name。
 *
 * 运行：npx tsx tests/live/tool-list-probe.ts
 * 只读：不写真实 home，不改任何配置。
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BuiltInTools, CopilotClient, RuntimeConnection, ToolSet } from '@microsoft/copilot-sdk'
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

async function main(): Promise<void> {
  console.log('=== 内建工具 / MCP 工具清单 ===\n')

  const { global } = await loadWorkspaceConfig()
  const providers = (global.providers ?? {}) as Record<string, ProviderCfg>
  const providerName = Object.keys(providers)[0]
  if (!providerName) throw new Error('data/config.json 未配置任何 provider')
  const provider = providers[providerName]!
  const modelId = (provider.models ?? [])[0]
  if (!modelId) throw new Error('provider 未列出任何模型')

  const realHome = path.join(os.homedir(), '.copilot')
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'toollist-'))
  // 只复制 MCP 配置，不复制 hooks / skills，避免副作用
  await fs.copyFile(path.join(realHome, 'mcp-config.json'), path.join(tmpHome, 'mcp-config.json')).catch(
    () => undefined,
  )
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'toollist-cwd-'))

  const client = new CopilotClient({
    mode: 'empty',
    runtime: RuntimeConnection.forInProcess({ baseDirectory: tmpHome }),
  })

  try {
    await client.start()

    // ── 1. 内建工具（模型视角） ──────────────────────────────────────────
    const builtin = await client.rpc.tools.list({ model: modelId })
    const tools = builtin.tools as Array<{ name: string; description?: string }>
    console.log(`内建工具 ${tools.length} 个：`)
    for (const t of [...tools].sort((a, b) => a.name.localeCompare(b.name))) {
      const desc = (t.description ?? '').replace(/\s+/g, ' ').slice(0, 110)
      console.log(`  - ${t.name}: ${desc}`)
    }
    console.log('')

    console.log(`BuiltInTools.Isolated = ${JSON.stringify(BuiltInTools.Isolated)}`)
    console.log('')

    // ── 2. MCP 工具名（拿到真实 wire name，用于白名单） ────────────────
    const session = await client.createSession({
      model: modelId,
      inference: {
        providers: [
          {
            name: providerName,
            type: provider.type,
            baseUrl: provider.baseUrl,
            apiKey: provider.apiKey,
          },
        ],
        models: [{ id: modelId, provider: providerName, name: modelId, wireModel: modelId }],
        defaultProvider: providerName,
      },
      github: { capi: { enabled: false } },
      workingDirectory: cwd,
      tools: { availableTools: new ToolSet().addBuiltIn('*').addMcp('*') },
    })

    // MCP 需要跑一轮才 materialize
    await session.sendAndWait('只回复一个字：好', 120_000).catch(() => undefined)

    const rpc = (session as unknown as { rpc: Record<string, any> }).rpc
    const breakdown = (await rpc.mcp.getToolTokenBreakdown()) as {
      servers?: Array<{
        serverName: string
        totalTokens: number
        tools?: Array<{ name: string; mcpToolName: string; tokens: number }>
      }>
    }

    console.log('MCP 工具（server / 模型侧名 / 服务器侧名 / token）：')
    for (const server of breakdown.servers ?? []) {
      console.log(`  [${server.serverName}] ${server.totalTokens} tok`)
      for (const tool of server.tools ?? []) {
        console.log(`    - ${tool.name}  (mcp: ${tool.mcpToolName}, ${tool.tokens} tok)`)
      }
    }

    await session.disconnect()
  } finally {
    await client.stop().catch(() => undefined)
    await fs.rm(tmpHome, { recursive: true, force: true }).catch(() => undefined)
    await fs.rm(cwd, { recursive: true, force: true }).catch(() => undefined)
  }
}

main().catch((error) => {
  console.error(`探针异常终止: ${errText(error)}`)
  process.exitCode = 1
})
