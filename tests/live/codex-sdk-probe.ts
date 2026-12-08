/**
 * @openai/codex-sdk 接入探针（真实 SDK 调用，不用 Mock）。
 *
 * 目标：用真实进程证据回答「SuperAgent 该怎么接入 Codex SDK」。
 * SDK 每次 thread.run()/runStreamed() 都 spawn 一个 `codex exec --experimental-json` 子进程，
 * 所以本探针同时验证 SDK 事件协议与本地 codex 二进制的 flag 兼容性。
 *
 * 用例：
 * - CS-01 默认 home 冒烟：`--experimental-json` 是否产出事件、thread_id、usage、耗时
 * - CS-02 隔离 CODEX_HOME（复制 auth.json）：是否跑通、token 是否下降
 * - CS-03 隔离 home 缺 auth.json：是否直接失败
 * - CS-04 隔离 home + config mcp_servers={}：能否关掉用户 MCP
 * - CS-05 resumeThread 上下文保真
 * - CS-06 并发两个 thread：任务会话与工人会话能否并行
 * - CS-07 AbortSignal 取消：能否及时终止子进程
 * - CS-08 outputSchema 结构化输出
 * - CS-09 不可用模型的错误形状（错误分类依据）
 * - CS-10 workspace-write 沙箱写文件
 *
  * 注意：ChatGPT 账号下二进制的内置默认模型会被服务端拒绝，所有用例必须显式传
  * threadOptions.model（默认 gpt-6-luna，可用 CODEX_PROBE_MODEL 覆盖）。
  *
 * 用法：
 *   npx tsx tests/live/codex-sdk-probe.ts            # 全跑
 *   npx tsx tests/live/codex-sdk-probe.ts CS-01      # 只跑指定用例
 * 报告：tests/live/logs/codex-sdk-probe-<时间戳>.json
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Codex, type CodexOptions, type ThreadOptions, type ThreadEvent, type Usage } from '@openai/codex-sdk'

type Status = 'PASS' | 'FAIL' | 'UNCONFIRMED' | 'SKIP'

/** 本次运行创建的临时目录，进程结束时清掉，避免每次跑留十几个 home。 */
const createdDirs: string[] = []

interface ProbeCase {
  id: string
  title: string
  status: Status
  elapsedMs: number
  detail: Record<string, unknown>
}

/** 定位 codex 二进制：CODEX_CLI → 商店版（与 SDK 版本对齐）→ 用户 .codex 插件目录 → 本地平台包。 */
function resolveCodexCli(): string {
  const explicit = process.env.CODEX_CLI?.trim()
  if (explicit && existsSync(explicit)) return explicit

  const candidates = [
    // WindowsApps 不可枚举（EPERM），只能写死路径；商店升级后目录名变化会失效，届时用 CODEX_CLI 覆盖。
    'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1201.5006.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe',
    path.join(os.homedir(), '.codex', 'plugins', '.plugin-appserver', 'codex.exe'),
    path.join(
      process.cwd(),
      'node_modules',
      '@openai',
      'codex-win32-x64',
      'vendor',
      'x86_64-pc-windows-msvc',
      'bin',
      'codex.exe',
    ),
  ]
  for (const candidate of candidates) if (existsSync(candidate)) return candidate

  throw new Error('未找到 codex 二进制：请设置 CODEX_CLI')
}

const CLI = resolveCodexCli()
const CASES = process.argv.slice(2).filter((a) => /^CS-\d+$/.test(a))
const selected = (id: string) => CASES.length === 0 || CASES.includes(id)

function errText(err: unknown): string {
  if (err instanceof Error) return `${err.name}: ${err.message}`
  return String(err)
}

function clip(text: string, max = 400): string {
  return text.length <= max ? text : `${text.slice(0, max)}…(${text.length})`
}

/**
 * 二进制的内置默认模型（gpt-6.1-sol）在 ChatGPT 账号下会被拒：
 * "The '<model>' model is not supported when using Codex with a ChatGPT account."
 * 实测（CLI 侧）只有 -luna 系列可用，必须显式指定。
 */
/** 实测只有 -luna 系列可用；可用 CODEX_PROBE_MODEL 覆盖。 */
const WORKING_MODEL = process.env.CODEX_PROBE_MODEL?.trim() || 'gpt-6-luna'

/** 本机代理端口。codex 不读 Windows 系统代理，只读 env；process.env 里通常没有。 */
const FALLBACK_PROXY = 'http://127.0.0.1:10808'

let proxySource: 'process-env' | 'fallback' | 'none' = 'none'

/** env 必须显式合并：SDK 的 env 选项是整体替换，不与 process.env 合并。 */
function baseEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value
  const hasProxy = Boolean(env.HTTPS_PROXY ?? env.https_proxy ?? env.ALL_PROXY ?? env.all_proxy)
  if (hasProxy) {
    proxySource = 'process-env'
  } else {
    // 只报来源不回显值：代理地址可能带凭据
    env.HTTPS_PROXY = FALLBACK_PROXY
    env.HTTP_PROXY = FALLBACK_PROXY
    env.ALL_PROXY = FALLBACK_PROXY
    proxySource = 'fallback'
  }
  // 本地回环必须绕过代理，否则 codex 里所有 127.0.0.1 请求会被代理吞掉
  env.NO_PROXY = '127.0.0.1,localhost,::1'
  env.no_proxy = env.NO_PROXY
  return { ...env, CODEX_DISABLE_TELEMETRY: '1', ...extra }
}

interface TurnOutcome {
  elapsedMs: number
  threadId?: string
  text: string
  usage: Usage | null
  eventTypes: string[]
  errorItems: string[]
  error?: string
  aborted: boolean
}

interface TurnRequest {
  env: Record<string, string>
  codexOptions?: Partial<CodexOptions>
  threadOptions: ThreadOptions
  prompt: string
  timeoutMs?: number
  signal?: AbortSignal
    outputSchema?: unknown
}

async function runTurn(req: TurnRequest): Promise<TurnOutcome> {
  const started = Date.now()
  const out: TurnOutcome = {
    elapsedMs: 0,
    text: '',
    usage: null,
    eventTypes: [],
    errorItems: [],
    aborted: false,
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), req.timeoutMs ?? 180_000)
  const onOuterAbort = () => controller.abort()
  req.signal?.addEventListener('abort', onOuterAbort)

  try {
    const codex = new Codex({ codexPathOverride: CLI, env: req.env, ...req.codexOptions })
    const thread = codex.startThread(req.threadOptions)
    const { events } = await thread.runStreamed(req.prompt, {
      signal: controller.signal,
      outputSchema: req.outputSchema,
    })
    for await (const event of events as AsyncGenerator<ThreadEvent>) {
      out.eventTypes.push(event.type)
      if (event.type === 'thread.started') out.threadId = event.thread_id
      if (event.type === 'item.completed' && event.item.type === 'agent_message') out.text += event.item.text
      if (event.type === 'item.completed' && event.item.type === 'error') out.errorItems.push(event.item.message)
      if (event.type === 'turn.completed') out.usage = event.usage
      if (event.type === 'turn.failed') out.error = event.error.message
    }
  } catch (err) {
    out.error = errText(err)
    out.aborted = controller.signal.aborted || req.signal?.aborted === true
  } finally {
    clearTimeout(timer)
    req.signal?.removeEventListener('abort', onOuterAbort)
    out.elapsedMs = Date.now() - started
  }

  return out
}

/** 最小隔离 home：必须自带 [windows] sandbox，否则 Windows 上命令会被策略拦死。 */
async function makeHome(opts: { withAuth: boolean }): Promise<string> {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codex-sdk-home-'))
  await writeFile(
    path.join(home, 'config.toml'),
    ['[windows]', 'sandbox = "elevated"', ''].join('\n'),
    'utf8',
  )
  const auth = path.join(os.homedir(), '.codex', 'auth.json')
  if (opts.withAuth && existsSync(auth)) await copyFile(auth, path.join(home, 'auth.json'))
  createdDirs.push(home)
  return home
}

async function main(): Promise<void> {
  const cases: ProbeCase[] = []
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-sdk-probe-'))
  createdDirs.push(tmpRoot)
  const workdir = path.join(tmpRoot, 'work')
  await mkdir(workdir, { recursive: true })

  const baseThread: ThreadOptions = {
    model: WORKING_MODEL,
    sandboxMode: 'read-only',
    approvalPolicy: 'never',
    skipGitRepoCheck: true,
    workingDirectory: workdir,
  }

  async function probe(id: string, title: string, fn: () => Promise<{ status: Status; detail: Record<string, unknown> }>) {
    if (!selected(id)) return
    const started = Date.now()
    let status: Status = 'FAIL'
    let detail: Record<string, unknown> = {}
    try {
      const result = await fn()
      status = result.status
      detail = result.detail
    } catch (err) {
      detail = { threw: errText(err) }
    }
    const entry: ProbeCase = { id, title, status, elapsedMs: Date.now() - started, detail }
    cases.push(entry)
    console.log(`\n[${id}] ${status} ${title} (${entry.elapsedMs}ms)`)
    console.log(JSON.stringify(detail, null, 2))
  }

  // CS-01：默认 home 冒烟，验证 --experimental-json 事件协议是否被 0.165 接受
  await probe('CS-01', '默认 home 冒烟：SDK 事件协议与二进制 flag 兼容性', async () => {
    const run = await runTurn({
      env: baseEnv(),
      threadOptions: baseThread,
      prompt: '只回复 OK 两个字母，不要任何其他内容。',
    })
    const ok = Boolean(run.threadId) && run.text.trim().length > 0 && Boolean(run.usage) && !run.error
    return {
      status: ok ? 'PASS' : 'FAIL',
      detail: {
        cli: CLI,
        model: WORKING_MODEL,
        threadId: run.threadId,
        text: clip(run.text.trim()),
        eventTypes: [...new Set(run.eventTypes)],
        usage: run.usage,
        errorItems: run.errorItems,
        error: run.error,
        elapsedMs: run.elapsedMs,
      },
    }
  })

  // CS-02：隔离 home（复制 auth.json），看是否跑通并降 token
  await probe('CS-02', '隔离 CODEX_HOME（复制 auth.json）', async () => {
    const home = await makeHome({ withAuth: true })
    const run = await runTurn({
      env: baseEnv({ CODEX_HOME: home }),
      threadOptions: baseThread,
      prompt: '只回复 OK 两个字母，不要任何其他内容。',
    })
    const ok = Boolean(run.threadId) && run.text.trim().length > 0 && !run.error
    return {
      status: ok ? 'PASS' : 'FAIL',
      detail: {
        home,
        proxySource,
        model: WORKING_MODEL,
        threadId: run.threadId,
        text: clip(run.text.trim()),
        usage: run.usage,
        errorItems: run.errorItems,
        error: run.error,
        elapsedMs: run.elapsedMs,
      },
    }
  })

  // CS-03：隔离 home 缺 auth.json，预期失败（反证 auth 必要性）
  await probe('CS-03', '隔离 home 缺 auth.json（反向用例）', async () => {
    const home = await makeHome({ withAuth: false })
    const run = await runTurn({
      env: baseEnv({ CODEX_HOME: home }),
      threadOptions: baseThread,
      prompt: '只回复 OK。',
      timeoutMs: 90_000,
    })
    const failed = Boolean(run.error) || run.errorItems.length > 0
    return {
      status: failed ? 'PASS' : 'FAIL',
      detail: {
        home,
        expectedFailure: true,
        text: clip(run.text.trim()),
        errorItems: run.errorItems,
        error: run.error,
        elapsedMs: run.elapsedMs,
      },
    }
  })

  // CS-04：隔离 home + config 覆盖 mcp_servers，能否关掉用户 MCP
  await probe('CS-04', 'config: { mcp_servers: {} } 关闭用户 MCP', async () => {
    const home = await makeHome({ withAuth: true })
    const run = await runTurn({
      env: baseEnv({ CODEX_HOME: home }),
      codexOptions: { config: { mcp_servers: {} } },
      threadOptions: baseThread,
      prompt: '只回复 OK 两个字母，不要任何其他内容。',
    })
    const ok = Boolean(run.threadId) && !run.error
    return {
      status: ok ? 'PASS' : 'FAIL',
      detail: {
        home,
        threadId: run.threadId,
        text: clip(run.text.trim()),
        usage: run.usage,
        error: run.error,
        elapsedMs: run.elapsedMs,
      },
    }
  })

  // CS-05：resumeThread 上下文保真
  await probe('CS-05', 'resumeThread 上下文保真', async () => {
    const codex = new Codex({ codexPathOverride: CLI, env: baseEnv() })
    const thread = codex.startThread(baseThread)
    const first = await thread.run('记住暗号 BLUE-WHALE-77。只回复 OK。')
    const resumedId = thread.id
    const resumed = await codex.resumeThread(resumedId ?? '', baseThread)
    const second = await resumed.run('刚才的暗号是什么？只回复暗号本身。')
    const answer = second.finalResponse.trim()
    const ok = answer.includes('BLUE-WHALE-77')
    return {
      status: ok ? 'PASS' : 'FAIL',
      detail: {
        threadId: resumedId,
        firstText: clip(first.finalResponse.trim()),
        answer: clip(answer),
        expected: 'BLUE-WHALE-77',
      },
    }
  })

  // CS-06：两个 thread 并发（每 turn 一个子进程，验证互不干扰）
  await probe('CS-06', '并发两个 thread 互不干扰', async () => {
    const [a, b] = await Promise.all([
      runTurn({ env: baseEnv(), threadOptions: baseThread, prompt: '只回复 OK 两个字母。' }),
      runTurn({ env: baseEnv(), threadOptions: baseThread, prompt: '只回复 YES 三个字母。' }),
    ])
    const ok =
      Boolean(a.threadId) && Boolean(b.threadId) && a.threadId !== b.threadId && a.text.trim().length > 0 && b.text.trim().length > 0
    return {
      status: ok ? 'PASS' : 'FAIL',
      detail: {
        a: { threadId: a.threadId, text: clip(a.text.trim()), error: a.error, elapsedMs: a.elapsedMs },
        b: { threadId: b.threadId, text: clip(b.text.trim()), error: b.error, elapsedMs: b.elapsedMs },
        threadIdsDiffer: a.threadId !== b.threadId,
      },
    }
  })

  // CS-07：AbortSignal 真实取消子进程
  await probe('CS-07', 'AbortSignal 取消运行中的 turn', async () => {
    const ctrl = new AbortController()
    setTimeout(() => ctrl.abort(), 5_000)
    const run = await runTurn({
      env: baseEnv(),
      threadOptions: baseThread,
      prompt: '详细解释分布式一致性，写 2000 字。',
      signal: ctrl.signal,
      timeoutMs: 120_000,
    })
    const ok = run.aborted && run.elapsedMs < 30_000
    return {
      status: ok ? 'PASS' : 'FAIL',
      detail: { aborted: run.aborted, elapsedMs: run.elapsedMs, error: clip(String(run.error)), text: clip(run.text.trim()) },
    }
  })

  // CS-08：结构化输出（--output-schema 透传）
  await probe('CS-08', 'outputSchema 结构化输出', async () => {
    const run = await runTurn({
      env: baseEnv(),
      threadOptions: baseThread,
      prompt: '给出一个服务名和端口。服务名用 echo，端口用 8080。',
      outputSchema: {
        type: 'object',
        properties: { name: { type: 'string' }, port: { type: 'number' } },
        required: ['name', 'port'],
        additionalProperties: false,
      },
    })
    let parsed: unknown
    let parsedOk = false
    try {
      parsed = JSON.parse(run.text.trim())
      parsedOk = typeof parsed === 'object' && parsed !== null
    } catch {
      parsedOk = false
    }
    return {
      status: parsedOk && !run.error ? 'PASS' : 'FAIL',
      detail: { text: clip(run.text.trim()), parsed, error: run.error, usage: run.usage },
    }
  })

  // CS-09：失败形状（ChatGPT 账号不支持的模型），供上层做错误分类
  await probe('CS-09', 'turn.failed 错误形状与可分类性', async () => {
    const run = await runTurn({
      env: baseEnv(),
      threadOptions: { ...baseThread, model: 'gpt-6.1-sol' },
      prompt: '只回复 OK。',
      timeoutMs: 150_000,
    })
    const ok = Boolean(run.error) && run.eventTypes.includes('turn.failed')
    return {
      status: ok ? 'PASS' : 'FAIL',
      detail: {
        model: 'gpt-6.1-sol',
        error: clip(String(run.error), 300),
        eventTypes: [...new Set(run.eventTypes)],
        errorItems: run.errorItems.map((m) => clip(m, 200)),
        text: clip(run.text.trim()),
        elapsedMs: run.elapsedMs,
      },
    }
  })

  // CS-10：workspace-write 真实落盘
  await probe('CS-10', 'workspace-write 沙箱可写工作目录', async () => {
    const target = path.join(workdir, 'probe-write.txt')
    const run = await runTurn({
      env: baseEnv(),
      threadOptions: { ...baseThread, sandboxMode: 'workspace-write' },
      prompt: '在工作目录下创建文件 probe-write.txt，内容为 OK。完成后只回复 DONE。',
      timeoutMs: 240_000,
    })
    const ok = existsSync(target) && run.text.trim().length > 0
    return {
      status: ok ? 'PASS' : 'FAIL',
      detail: {
        target,
        fileExists: existsSync(target),
        text: clip(run.text.trim()),
        error: clip(String(run.error), 300),
        errorItems: run.errorItems.map((m) => clip(m, 200)),
        elapsedMs: run.elapsedMs,
      },
    }
  })

  const reportPath = path.join('tests', 'live', 'logs', `codex-sdk-probe-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  mkdirSync(path.dirname(reportPath), { recursive: true })
  writeFileSync(reportPath, JSON.stringify({ cli: CLI, cases }, null, 2), 'utf8')

  const fails = cases.filter((c) => c.status === 'FAIL').length
  console.log(`\n=== 汇总：${cases.length} 例，PASS ${cases.length - fails}，FAIL ${fails} ===`)
  console.log(`报告：${reportPath}`)
  process.exitCode = fails > 0 ? 1 : 0
}

main()
  .catch((err) => {
    console.error(errText(err))
    process.exitCode = 1
  })
  .finally(async () => {
    for (const dir of createdDirs) await rm(dir, { recursive: true, force: true })
  })
