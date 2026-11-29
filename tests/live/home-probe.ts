/**
 * 全局 COPILOT_HOME 继承性探针。
 *
 * 回答四个未确认项（docs/harness-capabilities.md）：
 *   1. `mode: "empty"` 下，home 里的 MCP / skills / hooks 是否加载？
 *   2. `enableConfigDiscovery: true` 在 `mode: "empty"` 下是否足够？
 *   3. 显式注入（`mcp.servers` / `skills.directories` / `hooks.directories`）能否在 empty 模式下拿到全局能力面？
 *   4. 每个 case 的固定前缀 token 数，以及 `availableTools` 白名单能否把 MCP 工具定义剔出系统提示。
 *
 * 运行：npx tsx tests/live/home-probe.ts
 * 只跑部分：npx tsx tests/live/home-probe.ts G3 G5
 *
 * 安全性：
 * - **不读写用户真实 home**。真实 home 只被复制成 mirror（mcp-config.json / config.json / skills / installed-plugins），
 *   并**排除 hooks/**（否则 Hindsight hook 会真的写记忆 bank）。
 * - mirror home 里放一个自建 canary hook，用于判定 hook 是否加载。
 * - 会话 cwd 指向临时目录，不落在本仓库内。
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CopilotClient, RuntimeConnection, ToolSet } from '@microsoft/copilot-sdk'
import { loadWorkspaceConfig } from '../../src/config/global.js'

type Status = 'PASS' | 'FAIL' | 'UNCONFIRMED' | 'SKIP'

interface Result {
  id: string
  title: string
  status: Status
  evidence: string
}

interface ProviderCfg {
  baseUrl: string
  type: string
  apiKey: string
  models: string[]
}

/** 单个会话的可观测面。 */
interface Snapshot {
  mcpConfigured: string | Array<{ name: string; enabled: boolean }>
  mcpBreakdown: string | Array<{ name: string; tokens: number; tools: Array<{ name: string; tokens: number }> }>
  skills: string | string[]
  hookCount: string | number
  canary: boolean
  /** 实际触发了哪几类 hook（按 marker 文件内容） */
  canaryHooks: string[]
  totalTokens: string | number
  systemTokens: string | number
  reply?: string
}

const results: Result[] = []
const selected = process.argv.slice(2).filter((a) => !a.startsWith('-'))

function record(id: string, title: string, status: Status, evidence: string): void {
  results.push({ id, title, status, evidence })
  console.log(`[${status}]`.padEnd(15) + `${id}  ${title}`)
  console.log(`               ${evidence}`)
}

function errText(error: unknown): string {
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`
  }
  return String(error)
}

function clip(text: string, max = 500): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

async function runCase(id: string, title: string, fn: () => Promise<void>): Promise<void> {
  if (selected.length > 0 && !selected.includes(id)) {
    record(id, title, 'SKIP', '未在命令行选中')
    return
  }
  try {
    await fn()
  } catch (error) {
    record(id, title, 'FAIL', `未捕获异常: ${errText(error)}`)
  }
}

/** 带超时的子探针：超时返回字符串，不中断整体。 */
async function soft<T>(fn: () => Promise<T>, ms = 90_000, label = 'timeout'): Promise<T | string> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      fn(),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve(`TIMEOUT(${label},${ms}ms)`), ms)
      }),
    ])
  } catch (error) {
    return `ERR(${label}): ${clip(errText(error), 300)}`
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function fmt(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number') return String(value)
  return JSON.stringify(value)
}

/** 创建 mirror home：复制真实 home 的配置面，排除 hooks。 */
async function buildMirrorHome(realHome: string, markerPath: string): Promise<string> {
  const mirror = await fs.mkdtemp(path.join(os.tmpdir(), 'home-mirror-'))
  const copied: string[] = []

  for (const file of ['mcp-config.json', 'config.json', 'settings.json']) {
    const src = path.join(realHome, file)
    try {
      await fs.access(src)
      await fs.copyFile(src, path.join(mirror, file))
      copied.push(file)
    } catch {
      // 不存在即跳过
    }
  }

  for (const dir of ['skills', 'installed-plugins']) {
    const src = path.join(realHome, dir)
    try {
      await fs.access(src)
      await fs.cp(src, path.join(mirror, dir), { recursive: true })
      copied.push(`${dir}/`)
    } catch {
      // 不存在即跳过
    }
  }

  // 自建 canary hook：三类入口分别向 marker 文件追加一行，用于定位哪类 hook 真的会触发。
  const hookDir = path.join(mirror, 'hooks')
  await fs.mkdir(hookDir, { recursive: true })
  const hooks: Record<string, Array<{ command: string; timeout: number }>> = {}
  for (const hookName of ['sessionStart', 'userPromptTransformed', 'agentStop']) {
    const script = path.join(hookDir, `canary-${hookName}.cjs`)
    await fs.writeFile(
      script,
      `require('fs').appendFileSync(${JSON.stringify(markerPath)}, '${hookName}\\n')\n`,
      'utf8',
    )
    hooks[hookName] = [{ command: `node "${script}"`, timeout: 10 }]
  }
  await fs.writeFile(
    path.join(hookDir, 'canary.json'),
    JSON.stringify({ version: 1, hooks }),
    'utf8',
  )

  console.log(`mirror home = ${mirror}`)
  console.log(`  copied: ${copied.join(', ') || '(none)'}`)
  console.log(`  hooks: canary only（真实 hooks 已排除，避免写 Hindsight bank）`)
  const skillFiles = await fs
    .readdir(path.join(mirror, 'skills'), { recursive: true })
    .then((entries) => entries.filter((e) => String(e).toLowerCase().endsWith('skill.md')))
    .catch(() => [] as string[])
  console.log(`  skills SKILL.md 文件数: ${skillFiles.length}`)
  console.log('')
  return mirror
}

async function main(): Promise<void> {
  console.log('=== 全局 COPILOT_HOME 继承性探针 ===\n')

  process.on('unhandledRejection', (reason) => {
    console.log(`[WARN] 未处理拒绝（已忽略）: ${clip(errText(reason), 200)}`)
  })

  const { global } = await loadWorkspaceConfig()
  const providers = (global.providers ?? {}) as Record<string, ProviderCfg>
  const providerName = Object.keys(providers)[0]
  if (!providerName) throw new Error('data/config.json 未配置任何 provider')
  const provider = providers[providerName]
  const modelCandidates = provider.models ?? []
  if (modelCandidates.length === 0) throw new Error(`provider "${providerName}" 未列出任何模型`)

  const realHome = path.join(os.homedir(), '.copilot')
  const markerPath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'home-marker-')), 'canary.txt')
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'home-cwd-'))
  const mirrorHome = await buildMirrorHome(realHome, markerPath)

  console.log(`realHome = ${realHome}`)
  console.log(`cwd = ${cwd}`)
  console.log(`provider=${providerName} models=${modelCandidates.join(',')}\n`)

  const byok = (modelId: string) => ({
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
  })

  /** 每个 case 一台独立客户端（baseDirectory 在构造期固定）。 */
  async function withClient<T>(
    baseDirectory: string,
    mode: 'empty' | 'coding-agent',
    fn: (client: CopilotClient) => Promise<T>,
  ): Promise<T> {
    const client = new CopilotClient({
      mode,
      runtime: RuntimeConnection.forInProcess({ baseDirectory }),
    })
    try {
      await client.start()
      return await fn(client)
    } finally {
      try {
        await client.stop()
      } catch {
        // ignore
      }
    }
  }

  // 解析一个可用模型
  let modelId = modelCandidates[0]!
  for (const candidate of modelCandidates) {
    modelId = candidate
    const ok = await withClient(mirrorHome, 'empty', async (client) => {
      try {
        const s = await client.createSession({
          model: candidate,
          inference: byok(candidate),
          github: { capi: { enabled: false } },
          tools: { availableTools: [] },
        })
        try {
          await s.sendAndWait('只回复两个字：可用', 45_000)
          return true
        } finally {
          await s.disconnect()
        }
      } catch {
        return false
      }
    })
    if (ok) {
      console.log(`模型可用: ${candidate}\n`)
      break
    }
  }
  // 清空 canary，避免模型解析那轮污染后续判定
  await fs.rm(markerPath, { force: true })

  async function inspect(
    client: CopilotClient,
    options: {
      enableConfigDiscovery?: boolean
      tools?: { availableTools: readonly string[] | ToolSet }
      mcpServers?: Record<string, unknown>
      skillDirectories?: readonly string[]
      skillsEnabled?: boolean
      hookDirectories?: readonly string[]
      /** true 时白名单包含全部 MCP 工具（addMcp('*')），false 时只给内建工具 */
      includeMcpTools?: boolean
      /** true 时完全不传 tools 字段（仅 coding-agent 可用） */
      omitTools?: boolean
      runTurn?: boolean
    },
  ): Promise<Snapshot> {
    const allowedTools = new ToolSet().addBuiltIn('*')
    if (options.includeMcpTools === true) allowedTools.addMcp('*')

    const session = await client.createSession({
      model: modelId,
      inference: byok(modelId),
      github: { capi: { enabled: false } },
      workingDirectory: cwd,
      ...(options.omitTools === true ? {} : { tools: { availableTools: options.tools?.availableTools ?? allowedTools } }),
      ...(options.enableConfigDiscovery === undefined
        ? {}
        : { enableConfigDiscovery: options.enableConfigDiscovery }),
    ...(options.mcpServers === undefined ? {} : { mcp: { servers: options.mcpServers } }),
      ...(options.skillDirectories === undefined && options.skillsEnabled === undefined
        ? {}
        : {
            skills: {
              ...(options.skillsEnabled === undefined ? {} : { enabled: options.skillsEnabled }),
              ...(options.skillDirectories === undefined
                ? {}
                : { directories: options.skillDirectories }),
            },
          }),
      ...(options.hookDirectories === undefined
        ? {}
        : { hooks: { directories: options.hookDirectories } }),
    })

    const rpc = (session as unknown as { rpc: Record<string, any> }).rpc
    const snapshot: Snapshot = {
      mcpConfigured: 'n/a',
      mcpBreakdown: 'n/a',
      skills: 'n/a',
      hookCount: 'n/a',
      canary: false,
      canaryHooks: [],
      totalTokens: 'n/a',
      systemTokens: 'n/a',
    }

    try {
      const configured = await soft(() => rpc.mcp.listConfigured(), 20_000, 'mcp.listConfigured')
      snapshot.mcpConfigured =
        typeof configured === 'string'
          ? configured
          : ((configured.servers ?? []) as Array<{ name: string; enabled: boolean }>).map((s) => ({
              name: s.name,
              enabled: s.enabled !== false,
            }))

      const skillList = await soft(() => rpc.skills.list(), 20_000, 'skills.list')
      snapshot.skills =
        typeof skillList === 'string'
          ? skillList
          : (((skillList.skills ?? skillList) as Array<{ name: string; source?: string }>) ?? []).map(
              (s) => `${s.name}${s.source === undefined ? '' : `@${s.source}`}`,
            )

      const hookInfo = await soft(
        () => client.rpc.sessions.loadDeferredRepoHooks({ sessionId: session.sessionId }),
        15_000,
        'loadDeferredRepoHooks',
      )
      snapshot.hookCount =
        typeof hookInfo === 'string'
          ? hookInfo
          : `${(hookInfo as { hookCount?: number }).hookCount ?? 'undefined'}(raw=${clip(JSON.stringify(hookInfo), 200)})`

      if (options.runTurn === true) {
        try {
          await session.sendAndWait('只回复一个字：好', 120_000)
          snapshot.reply = 'ok'
        } catch (error) {
          snapshot.reply = `ERR: ${clip(errText(error), 200)}`
        }
        const tokens = await soft(
          () => rpc.metadata.recomputeContextTokens({ modelId }),
          20_000,
          'recomputeContextTokens',
        )
        if (typeof tokens !== 'string') {
          const t = tokens as { totalTokens?: number; systemTokenCount?: number }
          snapshot.totalTokens = t.totalTokens ?? 'undefined'
          snapshot.systemTokens = t.systemTokenCount ?? 'undefined'
        } else {
          snapshot.totalTokens = tokens
        }
      }

      const breakdown = await soft(() => rpc.mcp.getToolTokenBreakdown(), 60_000, 'getToolTokenBreakdown')
      snapshot.mcpBreakdown =
        typeof breakdown === 'string'
          ? breakdown
          : ((breakdown.servers ?? []) as Array<{
              serverName: string
              totalTokens: number
              tools?: Array<{ name: string; tokens: number }>
            }>).map((s) => ({
              name: s.serverName,
              tokens: s.totalTokens,
              tools: (s.tools ?? []).map((t) => ({ name: t.name, tokens: t.tokens })),
            }))
    } finally {
      try {
        await session.disconnect()
      } catch {
        // ignore
      }
    }

    const marker = await fs
      .readFile(markerPath, 'utf8')
      .catch(() => '')
    snapshot.canaryHooks = Array.from(
      new Set(marker.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')),
    )
    snapshot.canary = snapshot.canaryHooks.length > 0

    return snapshot
  }

  function summarize(s: Snapshot): string {
    return [
      `mcp=${fmt(s.mcpConfigured)}`,
      `skills=${fmt(s.skills)}`,
      `hookCount=${fmt(s.hookCount)}`,
      `canary=${s.canary}${s.canaryHooks.length > 0 ? `(${s.canaryHooks.join(',')})` : ''}`,
      `tokens=${fmt(s.systemTokens)}(sys)/${fmt(s.totalTokens)}(total)`,
      `mcpTokens=${fmt(
        Array.isArray(s.mcpBreakdown)
          ? s.mcpBreakdown.map((x) => `${x.name}:${x.tokens}`)
          : s.mcpBreakdown,
      )}`,
      `reply=${s.reply ?? 'no-turn'}`,
    ].join('  ')
  }

  // ── G1: empty + mirror，白名单只给内建工具 ─────────────────────────────────
  await runCase('G1', 'mode:"empty" + 全局 home + 只给内建工具 → MCP 配置在但工具不可见', async () => {
    const snap = await withClient(mirrorHome, 'empty', (client) =>
      inspect(client, { includeMcpTools: false, runTurn: true }),
    )
    const configured = Array.isArray(snap.mcpConfigured) ? snap.mcpConfigured.length : 0
    const mcpTokens = Array.isArray(snap.mcpBreakdown)
      ? snap.mcpBreakdown.reduce((sum, s) => sum + s.tokens, 0)
      : -1
    record(
      'G1',
      'mode:"empty" + 全局 home + 只给内建工具 → MCP 配置在但工具不可见',
      configured > 0 && mcpTokens === 0 ? 'PASS' : 'UNCONFIRMED',
      `configured=${configured} mcpTokens=${mcpTokens} | ${summarize(snap)}`,
    )
  })

  // ── G1b: 同一配置，白名单放开 MCP 工具 ──────────────────────────────────
  await runCase('G1b', 'mode:"empty" + 全局 home + addMcp("*") → MCP 工具是否真的可用', async () => {
    const snap = await withClient(mirrorHome, 'empty', (client) =>
      inspect(client, { includeMcpTools: true, runTurn: true }),
    )
    const mcpTokens = Array.isArray(snap.mcpBreakdown)
      ? snap.mcpBreakdown.reduce((sum, s) => sum + s.tokens, 0)
      : -1
    record(
      'G1b',
      'mode:"empty" + 全局 home + addMcp("*") → MCP 工具是否真的可用',
      mcpTokens > 0 ? 'PASS' : 'UNCONFIRMED',
      `mcpTokens=${mcpTokens} | ${summarize(snap)}`,
    )
  })

  // ── G2: empty + enableConfigDiscovery ─────────────────────────────────────
  await runCase('G2', 'mode:"empty" + enableConfigDiscovery:true → hooks 是否加载并触发', async () => {
    const snap = await withClient(mirrorHome, 'empty', (client) =>
      inspect(client, { enableConfigDiscovery: true, includeMcpTools: true, runTurn: true }),
    )
    const hooksWork = snap.canary === true
    record(
      'G2',
      'mode:"empty" + enableConfigDiscovery:true → hooks 是否加载并触发',
      hooksWork ? 'PASS' : 'FAIL',
      `${hooksWork ? 'hooks 生效' : 'hooks 未触发'}；个人 skills 不会被 discovery 扫描（skills=${fmt(snap.skills)}） | ${summarize(snap)}`,
    )
  })

  // ── G3: coding-agent + 全局 home ──────────────────────────────────────────
  await runCase('G3', 'mode:"coding-agent" + 全局 home → 完整继承基线', async () => {
    const snap = await withClient(mirrorHome, 'coding-agent', (client) =>
      inspect(client, { runTurn: true }),
    )
    const inherited =
      Array.isArray(snap.mcpConfigured) &&
      snap.mcpConfigured.length > 0 &&
      Array.isArray(snap.skills) &&
      snap.skills.length > 0
    record(
      'G3',
      'mode:"coding-agent" + 全局 home → 完整继承基线',
      inherited ? 'PASS' : 'FAIL',
      `${inherited ? '确认继承 MCP + skills' : '未继承'} | ${summarize(snap)}`,
    )
  })

  // ── G4: empty + 显式注入（方案 B） ────────────────────────────────────────
  await runCase('G4', 'mode:"empty" + 显式 mcp.servers/skills/hooks 目录 → 能否等价继承', async () => {
    const mcpRaw = await fs
      .readFile(path.join(mirrorHome, 'mcp-config.json'), 'utf8')
      .then((raw) => JSON.parse(raw) as { mcpServers?: Record<string, unknown> })
      .catch(() => ({ mcpServers: {} }))
    const snap = await withClient(mirrorHome, 'empty', (client) =>
      inspect(client, {
        mcpServers: mcpRaw.mcpServers ?? {},
        skillDirectories: [path.join(mirrorHome, 'skills')],
        skillsEnabled: true,
        hookDirectories: [path.join(mirrorHome, 'hooks')],
        runTurn: true,
      }),
    )
    const ok =
      Array.isArray(snap.mcpConfigured) &&
      snap.mcpConfigured.length === Object.keys(mcpRaw.mcpServers ?? {}).length &&
      snap.canary === true
    record(
      'G4',
      'mode:"empty" + 显式 mcp.servers/skills/hooks 目录 → 能否等价继承',
      ok ? 'PASS' : 'FAIL',
      `${ok ? '显式注入可行' : '显式注入未完全生效'} | ${summarize(snap)}`,
    )
  })

  // ── G5: 白名单能否剔掉 MCP 工具定义 ──────────────────────────────────────
  await runCase('G5', 'availableTools 精确白名单 → MCP 工具定义是否被剔出前缀', async () => {
    const baseline = await withClient(mirrorHome, 'empty', (client) =>
      inspect(client, { enableConfigDiscovery: true, includeMcpTools: true, runTurn: true }),
    )
    await fs.rm(markerPath, { force: true })
    const narrowed = await withClient(mirrorHome, 'empty', (client) =>
      inspect(client, { enableConfigDiscovery: true, includeMcpTools: true, tools: { availableTools: new ToolSet().addBuiltIn('read_file') }, runTurn: true }),
    )
    const sum = (snap: Snapshot): number =>
      Array.isArray(snap.mcpBreakdown) ? snap.mcpBreakdown.reduce((n, s) => n + s.tokens, 0) : -1
    const baseSum = sum(baseline)
    const narrowSum = sum(narrowed)
    record(
      'G5',
      'availableTools 精确白名单 → MCP 工具定义是否被剔出前缀',
      baseSum > 0 && narrowSum === 0 ? 'PASS' : 'UNCONFIRMED',
      `基线 mcpTokens=${baseSum}（${
        Array.isArray(baseline.mcpBreakdown) ? baseline.mcpBreakdown.map((s) => s.name).join(',') : '-'
      }）→ 收窄 mcpTokens=${narrowSum}`,
    )
  })

  // ── G6: MCP 精确工具名白名单（不支持通配前缀） ──────────────────────────────
  await runCase('G6', 'addMcp(精确工具名) → 是否只保留该 MCP 工具', async () => {
    const baseline = await withClient(mirrorHome, 'empty', (client) =>
      inspect(client, { enableConfigDiscovery: true, includeMcpTools: true, runTurn: true }),
    )
    const servers = Array.isArray(baseline.mcpBreakdown) ? baseline.mcpBreakdown : []
    const hosted = servers.find((s) => s.name === 'playwright' && s.tools.length > 0)
    if (!hosted) {
      record('G6', 'addMcp(精确工具名) → 是否只保留该 MCP 工具', 'UNCONFIRMED', `无可用 playwright 工具; servers=${fmt(servers.map((s) => s.name))}`)
      return
    }
    const target = hosted.tools[0]!
    await fs.rm(markerPath, { force: true })
    const narrowed = await withClient(mirrorHome, 'empty', (client) =>
      inspect(client, {
        enableConfigDiscovery: true,
        tools: { availableTools: new ToolSet().addBuiltIn('*').addMcp(target.name) },
        runTurn: true,
      }),
    )
    const keptServers = Array.isArray(narrowed.mcpBreakdown) ? narrowed.mcpBreakdown : []
    const onlyTarget =
      keptServers.length > 0 &&
      keptServers.every((s) => s.tools.length === 1 && s.tools[0]!.name === target.name)
    record(
      'G6',
      'addMcp(精确工具名) → 是否只保留该 MCP 工具',
      onlyTarget ? 'PASS' : 'UNCONFIRMED',
      `目标=${target.name}(${target.tokens}tok) → 保留=${fmt(keptServers.map((s) => ({ s: s.name, tools: s.tools.map((t) => `${t.name}:${t.tokens}`) })))}`,
    )
  })

  // ── G7: coding-agent 下是否必须显式 addMcp('*') ─────────────────────────
  await runCase('G7', 'coding-agent 下 addMcp("*") 是否必需（工人形态）', async () => {
    const sumOf = (snap: Snapshot): number =>
      Array.isArray(snap.mcpBreakdown) ? snap.mcpBreakdown.reduce((n, s) => n + s.tokens, 0) : -1

    await fs.rm(markerPath, { force: true })
    const omit = await withClient(mirrorHome, 'coding-agent', (client) =>
      inspect(client, { omitTools: true, runTurn: true }),
    )
    await fs.rm(markerPath, { force: true })
    const withMcp = await withClient(mirrorHome, 'coding-agent', (client) =>
      inspect(client, { includeMcpTools: true, runTurn: true }),
    )

    const omitTokens = sumOf(omit)
    const withTokens = sumOf(withMcp)
    const needExplicit = omitTokens === 0 && withTokens > 0
    const notNeeded = omitTokens > 0 && omitTokens === withTokens
    record(
      'G7',
      'coding-agent 下 addMcp("*") 是否必需（工人形态）',
      needExplicit || notNeeded ? 'PASS' : 'UNCONFIRMED',
      `不传 tools → mcpTokens=${omitTokens}；addBuiltIn("*")+addMcp("*") → mcpTokens=${withTokens}；` +
        `结论=${notNeeded ? '不需要显式 addMcp（默认全开）' : needExplicit ? '必须显式 addMcp' : '两者不一致，需细查'}`,
    )
  })

  // ── G8: 包工头形态 = 内建按需 + MCP 全开 ────────────────────────────────
  await runCase('G8', 'empty + discovery + 内建按需 + addMcp("*") → 包工头实际前缀', async () => {
    const packBossTools = new ToolSet()
      .addBuiltIn(['read_file', 'grep_search', 'file_search', 'list_dir'])
      .addMcp('*')
    const snap = await withClient(mirrorHome, 'empty', (client) =>
      inspect(client, { enableConfigDiscovery: true, tools: { availableTools: packBossTools }, runTurn: true }),
    )
    const mcpTotal = Array.isArray(snap.mcpBreakdown)
      ? snap.mcpBreakdown.reduce((n, s) => n + s.tokens, 0)
      : -1
    const total = typeof snap.totalTokens === 'number' ? snap.totalTokens : -1
    record(
      'G8',
      'empty + discovery + 内建按需 + addMcp("*") → 包工头实际前缀',
      mcpTotal > 0 && snap.canary === true ? 'PASS' : 'UNCONFIRMED',
      `内建前缀=${fmt(snap.systemTokens)}(sys)/${fmt(snap.totalTokens)}(total)，MCP=${mcpTotal} ⇒ 合计≈${
        total > 0 && mcpTotal > 0 ? total + mcpTotal : 'n/a'
      } tok；hooks=${snap.canary}`,
    )
  })

  // ── G9: 包工头候选白名单（只读内建 + MCP 全开）是否真能建会话并跑一轮 ─────
  await runCase('G9', '包工头只读白名单 + addMcp("*") → 能否建会话跑通', async () => {
    const readOnly = new ToolSet()
      .addBuiltIn(['view', 'glob', 'grep', 'web_fetch', 'ask_user', 'task_complete', 'skill'])
      .addMcp('*')
    const snap = await withClient(mirrorHome, 'empty', (client) =>
      inspect(client, {
        enableConfigDiscovery: true,
        tools: { availableTools: readOnly },
        runTurn: true,
      }),
    )
    const mcpTotal = Array.isArray(snap.mcpBreakdown)
      ? snap.mcpBreakdown.reduce((n, s) => n + s.tokens, 0)
      : -1
    record(
      'G9',
      '包工头只读白名单 + addMcp("*") → 能否建会话跑通',
      snap.reply === 'ok' ? 'PASS' : 'FAIL',
      `内建=${fmt(snap.systemTokens)}(sys) MCP=${mcpTotal} hooks=${snap.canary} reply=${snap.reply}`,
    )
  })

  // ── G10: 包工头白名单 + 终端全开（powershell 家族）的代价 ─────────────────
  await runCase('G10', '包工头只读白名单 + powershell 家族 + MCP → 前缀增量', async () => {
    const withTerminal = new ToolSet()
      .addBuiltIn([
        'view',
        'glob',
        'grep',
        'web_fetch',
        'ask_user',
        'task_complete',
        'skill',
        'powershell',
        'list_powershell',
        'read_powershell',
        'stop_powershell',
      ])
      .addMcp('*')
    const snap = await withClient(mirrorHome, 'empty', (client) =>
      inspect(client, {
        enableConfigDiscovery: true,
        tools: { availableTools: withTerminal },
        runTurn: true,
      }),
    )
    const mcpTotal = Array.isArray(snap.mcpBreakdown)
      ? snap.mcpBreakdown.reduce((n, s) => n + s.tokens, 0)
      : -1
    record(
      'G10',
      '包工头只读白名单 + powershell 家族 + MCP → 前缀增量',
      snap.reply === 'ok' ? 'PASS' : 'FAIL',
      `内建=${fmt(snap.systemTokens)}(sys)（G9 为 1,585，终端 4 工具增量≈${
        typeof snap.systemTokens === 'number' ? snap.systemTokens - 1585 : 'n/a'
      }）MCP=${mcpTotal} reply=${snap.reply}`,
    )
  })

  console.log('\n=== 汇总 ===')
  for (const r of results) console.log(`${r.status.padEnd(13)}${r.id}  ${r.title}`)
  const failed = results.filter((r) => r.status === 'FAIL').length
  console.log(`\nPASS=${results.filter((r) => r.status === 'PASS').length} FAIL=${failed} ` +
    `UNCONFIRMED=${results.filter((r) => r.status === 'UNCONFIRMED').length} ` +
    `SKIP=${results.filter((r) => r.status === 'SKIP').length}`)
  if (failed > 0) process.exitCode = 1

  await fs.rm(mirrorHome, { recursive: true, force: true }).catch(() => undefined)
  await fs.rm(cwd, { recursive: true, force: true }).catch(() => undefined)
}

main().catch((error) => {
  console.error(`探针异常终止: ${errText(error)}`)
  process.exitCode = 1
})
