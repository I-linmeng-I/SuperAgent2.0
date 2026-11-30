/**
 * CS 探针 —— 定位「冷启动 70–95 s」到底花在哪一段。
 *
 * 分段计时（同一进程内）：
 *   client.start() → 会话 1 建立 → 会话 1 首轮 → 会话 1 第二轮 → 会话 2 建立 → 会话 2 首轮
 *
 * 第二会话是关键对照：若它也是几十秒，成本在**每会话**；若它接近 0，成本在**客户端/运行时启动**。
 *
 * 运行：npx tsx tests/live/coldstart-probe.ts [home] [empty|coding-agent] [discovery|nodiscovery] [real|fake]
 *   home             `real` = `~/.copilot`，`temp` = 临时空 home，其他值当作绝对路径
 *   empty/coding    SessionMode
 *   discovery       `discovery` = enableConfigDiscovery:true；`nodiscovery` = false；`default` = 不传
 *   real/fake       `fake` 把 provider 换成不可达地址，用来排除网络因素
 *
 * 环境变量：
 *   CS_SESSION_ONLY=1   只测建会话（不跑轮次，快）
 *   CS_SPEC=<a,b>       走生产编译链路（`flows/spec.ts`）并传入禁用的 MCP server 名
 *   CS_MCP=empty        `mcp.servers = {}`（实测不能跳过发现来的 server）
 *   CS_MCP=disable      `mcp.disabledServers = CS_MCP_DISABLE`（默认 `unity`）
 *
 * 结论（2026-11-30）：耗时全在 `createSession`，根因是 `~/.copilot/mcp-config.json` 里
 * 握手卡住的 stdio server（实测 Unity relay 60 s）。详见 docs/test/harness-byok.md。
 *
 * 不伪造结果：任何一步失败都原样打印异常。
 */
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { loadWorkspaceConfig } from '../../src/config/global.js'
import { buildInference } from '../../src/config/resolve.js'
import { compileSessionSpec } from '../../src/flows/spec.js'
import { buildSessionOptions, createClient, createSession } from '../../src/harness/copilot/index.js'
import type {
  InferenceSpec,
  ModelSpec,
  SessionMode,
  SessionSpec,
} from '../../src/harness/types.js'

const PROMPT = '只回答一个字：好'
const TIMEOUT_MS = 180_000

type PhaseName = 'start' | 'session1' | 'turn1' | 'turn2' | 'session2' | 'turn3'

function ms(since: number): number {
  return Date.now() - since
}

async function scenario(options: {
  label: string
  home: string
  mode: SessionMode
  discovery: 'on' | 'off' | 'default'
  model: ModelSpec
  provider: { name: string; baseUrl: string; type: 'openai'; apiKey: string }
}): Promise<void> {
  const phases: Partial<Record<PhaseName, number>> = {}
  const notes: string[] = []
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'sa-cs-'))
  const inference = {
    providers: [options.provider],
    models: [options.model],
    defaultProvider: options.provider.name,
  }

  const spec = {
    availableTools: [] as string[],
    workingDirectory: cwd,
    ...(options.discovery === 'on'
      ? { enableConfigDiscovery: true }
      : options.discovery === 'off'
        ? { enableConfigDiscovery: false }
        : {}),
  }
  if (options.mode === 'coding-agent') delete (spec as { availableTools?: string[] }).availableTools

  // CS_SPEC 设置时改走生产编译链路（`flows/spec.ts` → `buildSessionOptions`），
  // 验证配置项真的到了 SDK 选项里；值为交给逗号分隔的禁用 server 名。
  const effectiveSpec =
    process.env.CS_SPEC === undefined
      ? spec
      : compileSessionSpec({
          role: 'worker',
          cwd: { projectRoot: cwd, worktreeRoot: cwd },
          ...(process.env.CS_SPEC
            ? { disabledMcpServers: process.env.CS_SPEC.split(',').map((s) => s.trim()) }
            : {}),
        })

  const client = createClient({ baseDirectory: options.home, mode: options.mode })
  try {
    let t = Date.now()
    try {
      await client.start()
      phases.start = ms(t)
    } catch (error) {
      notes.push(`start 失败：${error instanceof Error ? error.message : String(error)}`)
      throw error
    }

    t = Date.now()
    const mcpMode = process.env.CS_MCP
    if (mcpMode === 'empty' || mcpMode === 'disable') {
      // 走 SDK 原生 createSession：实验 `mcp.servers = {}` 与 `mcp.disabledServers`
      const rawOptions = buildSessionOptions(
        spec as SessionSpec,
        inference as InferenceSpec,
        options.mode,
      ) as unknown as Record<string, unknown>
      rawOptions.mcp =
        mcpMode === 'empty'
          ? { servers: {} }
          : { disabledServers: (process.env.CS_MCP_DISABLE ?? 'unity').split(',') }
      await client.raw.createSession(rawOptions as never)
      phases.session1 = ms(t)
      console.log(
        `${options.label.padEnd(34)} mcp=${mcpMode} s1=${String(phases.session1).padStart(
          6,
        )}ms${notes.length > 0 ? `  ⚠ ${notes.join(' | ')}` : ''}`,
      )
      return
    }
    const s1 = await createSession(client, effectiveSpec, inference)
    phases.session1 = ms(t)

    if (process.env.CS_SESSION_ONLY !== '1') {
      t = Date.now()
      await s1.send(PROMPT, { timeoutMs: TIMEOUT_MS })
      phases.turn1 = ms(t)

      t = Date.now()
      await s1.send(PROMPT, { timeoutMs: TIMEOUT_MS })
      phases.turn2 = ms(t)

      t = Date.now()
      const s2 = await createSession(client, spec, inference)
      phases.session2 = ms(t)

      t = Date.now()
      await s2.send(PROMPT, { timeoutMs: TIMEOUT_MS })
      phases.turn3 = ms(t)

      await s2.disconnect()
    }

    await s1.disconnect()
  } catch (error) {
    notes.push(error instanceof Error ? error.message : String(error))
  } finally {
    await client.stop().catch(() => undefined)
  }

  const total = Object.values(phases).reduce((sum, value) => sum + (value ?? 0), 0)
  const fmt = (name: PhaseName): string =>
    phases[name] === undefined ? '   —  ' : `${String(phases[name]).padStart(6)}ms`
  console.log(
    `${options.label.padEnd(34)} start=${fmt('start')} s1=${fmt('session1')} t1=${fmt(
      'turn1',
    )} t2=${fmt('turn2')} s2=${fmt('session2')} t3=${fmt('turn3')}  total=${String(
      total,
    ).padStart(6)}ms${notes.length > 0 ? `  ⚠ ${notes.join(' | ')}` : ''}`,
  )
}

async function main(): Promise<void> {
  const [homeKind = 'real', modeArg = 'empty', discoveryArg = 'discovery', providerArg = 'real'] =
    process.argv.slice(2)
  const config = await loadWorkspaceConfig('data')
  const role = config.defaultProject.models.worker
  const rawProvider = (config.global.providers ?? {})[role.provider] as {
    baseUrl: string
    type?: string
    apiKey: string
  }

  const home =
    homeKind === 'temp'
      ? mkdtempSync(path.join(os.tmpdir(), 'sa-cs-home-'))
      : homeKind === 'real'
        ? path.join(os.homedir(), '.copilot')
        : homeKind
  const base = buildInference(config.global, config.defaultProject, ['worker'])
  const model: ModelSpec = { ...base.models[0]! }

  console.log(
    `provider=${role.provider} model=${role.model} home=${home} mode=${modeArg} discovery=${discoveryArg} baseUrl=${
      providerArg === 'fake' ? 'http://127.0.0.1:59999/v1 (fake)' : rawProvider.baseUrl
    }\n`,
  )

  const label = `${homeKind}/${modeArg}/${providerArg}`
  await scenario({
    label,
    home,
    mode: modeArg === 'coding-agent' ? 'coding-agent' : 'empty',
    discovery: discoveryArg === 'discovery' ? 'on' : discoveryArg === 'nodiscovery' ? 'off' : 'default',
    model,
    provider: {
      name: role.provider,
      baseUrl: providerArg === 'fake' ? 'http://127.0.0.1:59999/v1' : rawProvider.baseUrl,
      type: 'openai',
      apiKey: rawProvider.apiKey,
    },
  })
}

await main()
