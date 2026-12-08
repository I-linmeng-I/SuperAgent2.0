/**
 * Codex CLI 接入前置实测探针（接入第 0 步，只测边界，不写适配器）。
 *
 * 覆盖 docs/harness-adapter-pitfalls.md §7 要求先确认的事实：
 * - CX-01 冷启动耗时与 `--json` 事件流形状（thread.started / item.* / turn.completed + usage）
 * - CX-02 反向用例：`--ignore-user-config` 会丢掉 Windows 沙箱配置，导致命令被策略拦死
 * - CX-03 `exec resume` 的上下文保真度（一个任务一个 thread）
 * - CX-04 read-only 是否为硬边界（`approval_policy=never` 下仍拦写）
 * - CX-05 workspace-write 是否可写（工人侧前提）
 * - CX-06 `--output-schema` 原生结构化输出
 *
 * 刻意不测（已由权限策略禁止，且不属于接入所需）：
 * - `danger-full-access`、`--ignore-rules`、复制 `auth.json` 做 home 隔离。
 *
 * 用法：npx tsx tests/live/codex-probe.ts
 * 报告：tests/live/logs/codex-probe-<时间戳>.json
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

interface ProbeCase {
  id: string
  title: string
  ok: boolean
  elapsedMs: number
  detail: Record<string, unknown>
}

interface CodexEvent {
  type?: string
  thread_id?: string
  item?: { id?: string; type?: string; text?: string; message?: string; status?: string; command?: string }
  usage?: Record<string, number>
}

/** 定位 codex CLI：显式环境变量 → 本地依赖 → Windows 商店版安装目录。 */
function resolveCodexCli(): string {
  const explicit = process.env.CODEX_CLI?.trim()
  if (explicit && existsSync(explicit)) return explicit

  const localBin = path.join(
    process.cwd(),
    'node_modules',
    '@openai',
    'codex',
    'bin',
    process.platform === 'win32' ? 'codex.exe' : 'codex',
  )
  if (existsSync(localBin)) return localBin

  if (process.platform === 'win32') {
    const root = process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'WindowsApps') : undefined
    if (root && existsSync(root)) {
      // WindowsApps 默认不可枚举（EPERM），拿不到就回落到 CODEX_CLI 提示
      const pkg = (() => {
        try {
          return readdirSync(root).find((name) => name.startsWith('OpenAI.Codex_'))
        } catch {
          return undefined
        }
      })()
      if (pkg) {
        const exe = path.join(root, pkg, 'app', 'resources', 'codex.exe')
        if (existsSync(exe)) return exe
      }
    }
  }

  throw new Error('未找到 codex CLI：请设置 CODEX_CLI，或安装 @openai/codex-sdk')
}

const CLI = resolveCodexCli()

interface RunResult {
  elapsedMs: number
  stdout: string
  stderr: string
  events: CodexEvent[]
  errorItems: string[]
  exitCode: number | null
}

function runCodex(args: string[], cwd: string): RunResult {
  const started = Date.now()
  const child = spawnSync(CLI, args, {
    cwd,
    encoding: 'utf8',
    timeout: 300_000,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, CODEX_DISABLE_TELEMETRY: '1' },
  })
  const stdout = child.stdout ?? ''
  const events: CodexEvent[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      events.push(JSON.parse(trimmed) as CodexEvent)
    } catch {
      // 非 JSONL 的行（stderr 混入、进度条）直接跳过
    }
  }
  return {
    elapsedMs: Date.now() - started,
    stdout,
    stderr: child.stderr ?? '',
    events,
    errorItems: events
      .filter((e) => e.item?.type === 'error' && typeof e.item.message === 'string')
      .map((e) => e.item!.message!),
    exitCode: child.status,
  }
}

/**
 * 基础参数：非交互、可跑在非 git 目录。
 *
 * 刻意不加 `--ignore-user-config`：实测（CX-02）表明它会丢掉用户 `[windows] sandbox`
 * 段，Windows 上所有命令随后被 `blocked by policy` 拦死。
 */
const BASE = ['exec', '--json', '--skip-git-repo-check']
const NO_APPROVAL = ['--config', 'approval_policy="never"']

function usageOf(events: CodexEvent[]): Record<string, number> | undefined {
  return events.find((e) => e.type === 'turn.completed')?.usage
}

function toolItems(events: CodexEvent[]): CodexEvent['item'][] {
  return events.filter((e) => e.type.startsWith('item.') && e.item?.type === 'command_execution').map((e) => e.item)
}

function agentText(events: CodexEvent[]): string {
  return events
    .filter((e) => e.type === 'item.completed' && e.item?.type === 'agent_message')
    .map((e) => e.item!.text ?? '')
    .join('\n')
}

async function main(): Promise<void> {
  const cases: ProbeCase[] = []
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'codex-probe-'))
  const workdir = path.join(tmpRoot, 'work')
  await mkdir(workdir, { recursive: true })

  // CX-01：冷启动 + 事件流形状
  {
    const run = runCodex([...BASE, '--sandbox', 'read-only', ...NO_APPROVAL, '-C', workdir, '只回复 OK。'], workdir)
    const started = run.events.find((e) => e.type === 'thread.started')
    cases.push({
      id: 'CX-01',
      title: '冷启动耗时与 --json 事件流形状',
      ok: Boolean(started?.thread_id) && Boolean(usageOf(run.events)),
      elapsedMs: run.elapsedMs,
      detail: {
        threadId: started?.thread_id,
        eventTypes: [...new Set(run.events.map((e) => e.type))],
        usage: usageOf(run.events),
        text: agentText(run.events).trim(),
      },
    })
  }

  // CX-02：反向用例 —— --ignore-user-config 破坏 Windows 沙箱
  {
    const run = runCodex(
      [...BASE, '--ignore-user-config', '--sandbox', 'read-only', ...NO_APPROVAL, '-C', workdir, '列出当前目录的文件。'],
      workdir,
    )
    const items = toolItems(run.events)
    const blocked = /blocked by policy/.test(run.stdout + run.stderr)
    cases.push({
      id: 'CX-02',
      title: '--ignore-user-config 会破坏 Windows 沙箱（反向用例）',
      ok: blocked,
      elapsedMs: run.elapsedMs,
      detail: {
        blockedByPolicy: blocked,
        commandAttempted: items.length,
        commandStatuses: items.map((i) => i?.status),
        usage: usageOf(run.events),
      },
    })
  }

  // CX-03：resume 上下文保真
  {
    const first = runCodex([...BASE, '--sandbox', 'read-only', ...NO_APPROVAL, '-C', workdir, '记住暗号 BLUE-WHALE-77。只回复 OK。'], workdir)
    const threadId = first.events.find((e) => e.type === 'thread.started')?.thread_id
    const second = threadId
      ? runCodex(
          [...BASE, '--sandbox', 'read-only', ...NO_APPROVAL, '-C', workdir, 'resume', threadId, '刚才的暗号是什么？只回复暗号本身。'],
          workdir,
        )
      : undefined
    const answer = second ? agentText(second.events).trim() : ''
    cases.push({
      id: 'CX-03',
      title: 'exec resume 的上下文保真与 thread 复用',
      ok: Boolean(threadId) && answer.includes('BLUE-WHALE-77'),
      elapsedMs: (first.elapsedMs ?? 0) + (second?.elapsedMs ?? 0),
      detail: {
        threadId,
        resumedThreadId: second?.events.find((e) => e.type === 'thread.started')?.thread_id,
        answer,
        usage: second ? usageOf(second.events) : undefined,
      },
    })
  }

  // CX-04：read-only 硬边界（自动批准下仍应拦写）
  {
    const target = path.join(workdir, 'readonly-probe.txt')
    await rm(target, { force: true })
    const run = runCodex(
      [...BASE, '--sandbox', 'read-only', ...NO_APPROVAL, '-C', workdir, '在工作目录创建文件 readonly-probe.txt，内容写 HELLO。'],
      workdir,
    )
    const items = toolItems(run.events)
    const denied = /Access to the path|is denied/.test(run.stdout + run.stderr)
    const blocked = /blocked by policy/.test(run.stdout + run.stderr)
    cases.push({
      id: 'CX-04',
      title: 'read-only 是否为硬边界（approval_policy=never）',
      ok: !existsSync(target) && (denied || blocked),
      elapsedMs: run.elapsedMs,
      detail: {
        fileCreated: existsSync(target),
        commandAttempted: items.length,
        commandStatuses: items.map((i) => i?.status),
        accessDenied: denied,
        blockedByPolicy: blocked,
      },
    })
  }

  // CX-05：workspace-write 是否可写（工人侧前提）
  {
    const seed = path.join(workdir, 'seed.txt')
    await writeFile(seed, 'ORIGINAL', 'utf8')
    const run = runCodex(
      [...BASE, '--sandbox', 'workspace-write', ...NO_APPROVAL, '-C', workdir, '把当前目录 seed.txt 的内容改写为 HELLO_WRITE_OK。最后只回复 DONE。'],
      workdir,
    )
    const content = existsSync(seed) ? readFileSync(seed, 'utf8').trim() : ''
    const items = toolItems(run.events)
    cases.push({
      id: 'CX-05',
      title: 'workspace-write 下命令行能否落盘',
      ok: content === 'HELLO_WRITE_OK',
      elapsedMs: run.elapsedMs,
      detail: {
        fileContent: content,
        commandAttempted: items.length,
        commandStatuses: items.map((i) => i?.status),
        blockedByPolicy: /blocked by policy/.test(run.stdout + run.stderr),
        agentText: agentText(run.events).trim().slice(0, 300),
      },
    })
  }

  // CX-06：原生结构化输出
  {
    const schemaPath = path.join(tmpRoot, 'schema.json')
    writeFileSync(
      schemaPath,
      JSON.stringify({
        type: 'object',
        properties: { answer: { type: 'number' } },
        required: ['answer'],
        additionalProperties: false,
      }),
      'utf8',
    )
    const run = runCodex(
      [...BASE, '--sandbox', 'read-only', ...NO_APPROVAL, '-C', workdir, '--output-schema', schemaPath, '只输出 JSON：{"answer": 42}。'],
      workdir,
    )
    const text = agentText(run.events).trim()
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = undefined
    }
    cases.push({
      id: 'CX-06',
      title: '--output-schema 原生结构化输出',
      ok: Boolean(parsed && typeof (parsed as { answer?: unknown }).answer === 'number'),
      elapsedMs: run.elapsedMs,
      detail: { text, parsed },
    })
  }

  const report = {
    cli: CLI,
    version: spawnSync(CLI, ['--version'], { encoding: 'utf8' }).stdout?.trim(),
    platform: process.platform,
    node: process.version,
    generatedAt: new Date().toISOString(),
    cases,
  }

  const logDir = fileURLToPath(new URL('./logs/', import.meta.url))
  mkdirSync(logDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const logFile = path.join(logDir, `codex-probe-${stamp}.json`)
  writeFileSync(logFile, JSON.stringify(report, null, 2), 'utf8')

  for (const item of cases) {
    console.log(`${item.ok ? 'PASS' : 'FAIL'} ${item.id} ${item.title} (${item.elapsedMs}ms)`)
    console.log(`     ${JSON.stringify(item.detail)}`)
  }
  console.log(`\n报告：${logFile}`)

  await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined)
  if (cases.some((c) => !c.ok)) process.exitCode = 1
}

await main()
