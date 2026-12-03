/**
 * 机械门禁：`checklist.md` 解析、哈希锁定与执行（docs/orchestration.md §8）。
 *
 * 唯一真源在 `data/projects/<pid>/<tid>/checklist.md`，工人只能读到 `render.ts` 注入的副本。
 * **不采信工人自述的门禁结果**：命令由本模块自己跑、退出码自己取（CaMeL 控制流隔离）。
 *
 * 边界：只做解析 / 校验 / 执行；不决定「该不该有门禁」（`planner` 决定）、不改章程。
 */

import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

import { HarnessError } from '../domain/errors.js'
import { isOrchestrationFile } from '../domain/orchestration-files.js'
import { DEFAULT_ORCHESTRATION_CONFIG } from '../config/defaults.js'
import type { FileChangeStat } from '../git/index.js'
import type { CommandPort } from './ports.js'

export type GateType = 'none' | 'file_exists' | 'command_pass' | 'git_diff'

const GATE_TYPE_SET: ReadonlySet<string> = new Set<GateType>([
  'none',
  'file_exists',
  'command_pass',
  'git_diff',
])

export interface GateSpec {
  id: string
  type: GateType
  /** command_pass */
  cmd?: string
  args?: string[]
  /** `worktree` 表示相对 worktree 根；其他值按绝对路径处理 */
  cwd?: string
  timeoutMs?: number
  /** file_exists：相对 worktree 的路径 */
  path?: string
  /** git_diff */
  allow?: string[]
  deny?: string[]
}

export interface Checklist {
  taskId: string
  lockedHash: string
  gates: GateSpec[]
  /** frontmatter 之后的正文（原样保留，便于人工追加条目） */
  body: string
  raw: string
}

const HASH_LINE_RE = /^lockedHash:[ \t]*.*$/m

/** `lockedHash` = sha256(去掉 `lockedHash` 行后的全文) —— 改任何一行都会失配 */
export function computeLockedHash(raw: string): string {
  const stripped = raw.replace(HASH_LINE_RE, 'lockedHash:')
  return createHash('sha256').update(stripped, 'utf8').digest('hex')
}

function parseScalar(value: string): unknown {
  const text = value.trim()
  if (text.startsWith('[') && text.endsWith(']')) {
    try {
      return JSON.parse(text) as unknown
    } catch {
      return text.slice(1, -1).split(',').map((item) => item.trim().replace(/^["']|["']$/g, ''))
    }
  }
  if (/^\d+$/.test(text)) return Number(text)
  return text.replace(/^["']|["']$/g, '')
}

/**
 * 解析固定形态的 frontmatter（只支持本项目 writing 出的结构，不实现通用 YAML）。
 *
 * 支持：`taskId` / `lockedHash` / `gates:` 列表，每项 `- id: X` 加缩进的 `key: value`。
 */
export function parseChecklist(raw: string): Checklist {
  const normalized = raw.replace(/\r\n/g, '\n')
  const start = normalized.indexOf('---\n')
  const end = normalized.indexOf('\n---', start + 4)
  if (start !== 0 || end < 0) {
    throw new HarnessError('invalid-options', 'checklist: missing frontmatter block')
  }
  const front = normalized.slice(4, end)
  const body = normalized.slice(end + 4).replace(/^\n/, '')

  let taskId = ''
  let lockedHash = ''
  const gates: GateSpec[] = []
  let current: Record<string, unknown> | undefined

  for (const line of front.split('\n')) {
    if (!line.trim()) continue
    if (/^gates:\s*$/.test(line)) continue
    if (/^\s*-\s+/.test(line)) {
      const rest = line.replace(/^\s*-\s+/, '')
      const [key, ...valueParts] = rest.split(':')
      current = {}
      gates.push(current as unknown as GateSpec)
      if (key) current[key.trim()] = parseScalar(valueParts.join(':'))
      continue
    }
    const pair = line.match(/^(\s*)([A-Za-z_][\w]*):\s*(.*)$/)
    if (!pair) continue
    const [, indent, key, value] = pair
    if (indent && indent.length > 0 && current) {
      current[key!] = parseScalar(value ?? '')
      continue
    }
    if (key === 'taskId') taskId = String(parseScalar(value ?? ''))
    else if (key === 'lockedHash') lockedHash = String(parseScalar(value ?? ''))
  }

  for (const gate of gates) {
    if (!gate.id || typeof gate.id !== 'string') {
      throw new HarnessError('invalid-options', 'checklist: gate requires id')
    }
    if (!GATE_TYPE_SET.has(String(gate.type))) {
      throw new HarnessError(
        'invalid-options',
        `checklist: gate "${gate.id}" has invalid type "${String(gate.type)}"`,
      )
    }
  }

  return { taskId, lockedHash, gates, body, raw: normalized }
}

export interface ChecklistWriteInput {
  taskId: string
  gates: readonly GateSpec[]
  /** 人读的条目表（Markdown） */
  body: string
}

/** 生成完整文件内容，写入前就能拿到 `lockedHash` */
export function serializeChecklist(input: ChecklistWriteInput): string {
  const lines: string[] = ['---', `taskId: ${input.taskId}`, 'lockedHash:']
  if (input.gates.length === 0) {
    lines.push('gates: []')
  } else {
    lines.push('gates:')
    for (const gate of input.gates) {
      lines.push(`  - id: ${gate.id}`)
      lines.push(`    type: ${gate.type}`)
      if (gate.cmd !== undefined) lines.push(`    cmd: ${gate.cmd}`)
      if (gate.args !== undefined) lines.push(`    args: ${JSON.stringify(gate.args)}`)
      if (gate.cwd !== undefined) lines.push(`    cwd: ${gate.cwd}`)
      if (gate.timeoutMs !== undefined) lines.push(`    timeoutMs: ${gate.timeoutMs}`)
      if (gate.path !== undefined) lines.push(`    path: ${gate.path}`)
      if (gate.allow !== undefined) lines.push(`    allow: ${JSON.stringify(gate.allow)}`)
      if (gate.deny !== undefined) lines.push(`    deny: ${JSON.stringify(gate.deny)}`)
    }
  }
  lines.push('---', '', input.body.trim(), '')
  const withoutHash = lines.join('\n')
  const hash = computeLockedHash(withoutHash)
  return withoutHash.replace('lockedHash:', `lockedHash: ${hash}`)
}

/** 极简 glob：`**` 跨目录，`*` 不跨 `/`，`?` 匹配单个非 `/` 字符 */
export function matchPattern(pattern: string, filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  const escaped = pattern
    .replace(/\\/g, '/')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\u0000/g, '.*')
  return new RegExp(`^${escaped}$`).test(normalized)
}

/**
 * 单条门禁的执行明细（播报渲染用）。
 *
 * 与 `GateResultSummary` 的分工：summary 回答「整体过没过」，这里回答
 * 「每一条各自是什么结果、输出长什么样」。此前只有 summary，于是通过了
 * 的 `tsc` / `npm test` 一句话都不留 —— 用户看不到验证证据，只能信一句话。
 */
export interface GateOutcome {
  id: string
  type: GateType
  ok: boolean
  /** `command_pass`：给人看的命令（`cmd args` 前两段） */
  command?: string
  /** `command_pass`：退出码 */
  exitCode?: number | null
  timedOut?: boolean
  /** `command_pass`：stdout + stderr 尾部原文（行数截断在渲染层做） */
  outputTail?: string
  /** `file_exists`：worktree 相对路径 */
  path?: string
  /** `git_diff`：超出允许范围的改动 */
  violations?: string[]
}

export interface GateResultSummary {
  status: 'none' | 'pass' | 'fail'
  /** 通过的 gate type（去重） */
  passedKinds: string[]
  /** 第一个失败的 gate id */
  failedId?: string
  /** 人类可读细节（进 `handoff_logs.gate_result_json`） */
  detail?: string
  /** `git_diff` 违规 / 缺失文件等结构化细节 */
  violations?: string[]
  /** 逐条执行明细（播报用）；缺省 = 没收集（旧调用方） */
  gates?: GateOutcome[]
  /** worktree 相对 HEAD 的改动统计（播报「本轮修改」用） */
  changedFiles?: FileChangeStat[]
}

export interface GateDeps {
  command: CommandPort
  /** 由 git 层提供：worktree 相对 baseBranch 的变更文件（相对路径） */
  listChangedFiles: (worktreePath: string) => Promise<string[]>
  /** 门禁命令默认超时（毫秒）；缺省取 `orchestration.json` 的 `gate.defaultTimeoutMs` */
  defaultTimeoutMs?: number
  /**
   * 逐文件改动统计（`git/index.ts` 的 `diffNumstat`）。
   *
   * 提供时结果进 `summary.changedFiles`，由播报渲染成「本轮修改」；
   * 不提供则那一块退回工人自述，不报错。
   */
  diffStat?: (worktreePath: string) => Promise<FileChangeStat[]>
}

export interface GateRunInput {
  checklist: Checklist
  worktreePath: string
  /** 任务已分配的本地端口；提供时为门禁命令注入 `PORT` 与 `SUPERAGENT_PORT` */
  port?: number
}

/**
 * 执行全部门禁。
 *
 * 顺序：哈希校验 → 逐条执行 → 汇总。
 * 哈希不符即判失败（R4 篡改），**不执行任何命令**（避免改过清单里的命令被执行）。
 */
export async function runGates(
  deps: GateDeps,
  input: GateRunInput,
): Promise<{ summary: GateResultSummary; tampered: boolean }> {
  const active = input.checklist.gates.filter((gate) => gate.type !== 'none')
  if (active.length === 0) {
    return { summary: { status: 'none', passedKinds: [] }, tampered: false }
  }

  if (computeLockedHash(input.checklist.raw) !== input.checklist.lockedHash) {
    return {
      summary: { status: 'fail', passedKinds: [], failedId: 'lockedHash', detail: '清单哈希不符' },
      tampered: true,
    }
  }

  // 「本轮修改」的数字与门禁结论同源取一次；取失败降级为「不显示」，绝不因为
  // 统计不到行数就让任务判失败。
  //
  // 排除编排中间文件：`gates.json` / `artifacts.json` / `changes.json` /
  // `status.json` 是工人按约定写给编排层的通信文件，不是「本轮修改」。不过滤
  // 就会让播报卡与合并卡的「本轮修改」里混进几个 `+N −0` 的噪声，真正改的
  // 代码被挤下去。
  const changedFiles = deps.diffStat
    ? (await deps.diffStat(input.worktreePath).catch(() => [] as FileChangeStat[])).filter(
        (file) => !isOrchestrationFile(file.path),
      )
    : undefined

  const passedKinds = new Set<string>()
  const violations: string[] = []
  const outcomes: GateOutcome[] = []

  /** 收口：把逐条明细挂回 summary（`status` 等字段语义一字不动） */
  const done = (summary: GateResultSummary, tampered = false) => ({
    summary: {
      ...summary,
      gates: [...outcomes],
      ...(changedFiles ? { changedFiles } : {}),
    },
    tampered,
  })

  for (const gate of active) {
    switch (gate.type) {
      case 'command_pass': {
        const command = gate.cmd ? [gate.cmd, ...(gate.args ?? [])].join(' ') : undefined
        if (!gate.cmd) {
          outcomes.push({ id: gate.id, type: gate.type, ok: false, ...(command ? { command } : {}) })
          return done({ status: 'fail', passedKinds: [...passedKinds], failedId: gate.id })
        }
        const portEnv =
          input.port !== undefined
            ? { PORT: String(input.port), SUPERAGENT_PORT: String(input.port) }
            : undefined
        const result = await deps.command.run({
          cmd: gate.cmd,
          args: gate.args ?? [],
          cwd: gate.cwd === 'worktree' || gate.cwd === undefined ? input.worktreePath : gate.cwd,
          timeoutMs: gate.timeoutMs ?? deps.defaultTimeoutMs ?? DEFAULT_ORCHESTRATION_CONFIG.gate.defaultTimeoutMs,
          ...(portEnv ? { env: portEnv } : {}),
        })
        // stdout / stderr 分开留着，渲染层自己决定截哪些行 —— 这里是唯一的
        // 能拿到成功命令输出全文的地方，丢掉就再也拿不回来。
        const outputTail = [result.stdoutTail, result.stderrTail].filter((part) => part.trim()).join('\n')
        outcomes.push({
          id: gate.id,
          type: gate.type,
          ok: result.exitCode === 0 && !result.timedOut,
          ...(command ? { command } : {}),
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          ...(outputTail.trim() ? { outputTail } : {}),
        })
        if (result.exitCode !== 0 || result.timedOut) {
          return done({
            status: 'fail',
            passedKinds: [...passedKinds],
            failedId: gate.id,
            detail: result.timedOut
              ? 'command timeout'
              : `exit ${String(result.exitCode)}: ${result.stderrTail.slice(-200)}`,
          })
        }
        passedKinds.add('command_pass')
        break
      }
      case 'file_exists': {
        const ok = Boolean(gate.path) && existsSync(join(input.worktreePath, gate.path ?? ''))
        outcomes.push({
          id: gate.id,
          type: gate.type,
          ok,
          ...(gate.path ? { path: gate.path } : {}),
        })
        if (!ok) {
          return done({
            status: 'fail',
            passedKinds: [...passedKinds],
            failedId: gate.id,
            detail: `missing ${gate.path ?? '(unset)'}`,
          })
        }
        passedKinds.add('file_exists')
        break
      }
      case 'git_diff': {
        const changed = (await deps.listChangedFiles(input.worktreePath)).filter(
          // `gates.json` / `artifacts.json` / `changes.json` / `status.json` 是本
          // 编排层自己的中间文件，不算「改动范围」
          (file) => !isOrchestrationFile(file),
        )
        const bad = changed.filter((file) => {
          const denied = (gate.deny ?? []).some((pattern) => matchPattern(pattern, file))
          if (denied) return true
          const allow = gate.allow
          if (!allow || allow.length === 0) return false
          return !allow.some((pattern) => matchPattern(pattern, file))
        })
        outcomes.push({
          id: gate.id,
          type: gate.type,
          ok: bad.length === 0,
          ...(bad.length > 0 ? { violations: bad } : {}),
        })
        if (bad.length > 0) {
          violations.push(...bad)
          return done({
            status: 'fail',
            passedKinds: [...passedKinds],
            failedId: gate.id,
            detail: `改动超出允许范围：${bad.slice(0, 5).join(', ')}`,
            violations: bad,
          })
        }
        passedKinds.add('git_diff')
        break
      }
      case 'none':
        break
    }
  }

  return done({ status: 'pass', passedKinds: [...passedKinds] })
}
