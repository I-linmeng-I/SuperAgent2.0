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
import { GATES_FILE_NAME } from '../domain/gates.js'
import { ARTIFACTS_FILE_NAME } from '../domain/artifacts.js'
import { DEFAULT_ORCHESTRATION_CONFIG } from '../config/defaults.js'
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
}

export interface GateDeps {
  command: CommandPort
  /** 由 git 层提供：worktree 相对 baseBranch 的变更文件（相对路径） */
  listChangedFiles: (worktreePath: string) => Promise<string[]>
  /** 门禁命令默认超时（毫秒）；缺省取 `orchestration.json` 的 `gate.defaultTimeoutMs` */
  defaultTimeoutMs?: number
}

export interface GateRunInput {
  checklist: Checklist
  worktreePath: string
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

  const passedKinds = new Set<string>()
  const violations: string[] = []

  for (const gate of active) {
    switch (gate.type) {
      case 'command_pass': {
        if (!gate.cmd) {
          return { summary: { status: 'fail', passedKinds: [...passedKinds], failedId: gate.id }, tampered: false }
        }
        const result = await deps.command.run({
          cmd: gate.cmd,
          args: gate.args ?? [],
          cwd: gate.cwd === 'worktree' || gate.cwd === undefined ? input.worktreePath : gate.cwd,
          timeoutMs: gate.timeoutMs ?? deps.defaultTimeoutMs ?? DEFAULT_ORCHESTRATION_CONFIG.gate.defaultTimeoutMs,
        })
        if (result.exitCode !== 0 || result.timedOut) {
          return {
            summary: {
              status: 'fail',
              passedKinds: [...passedKinds],
              failedId: gate.id,
              detail: result.timedOut
                ? 'command timeout'
                : `exit ${String(result.exitCode)}: ${result.stderrTail.slice(-200)}`,
            },
            tampered: false,
          }
        }
        passedKinds.add('command_pass')
        break
      }
      case 'file_exists': {
        if (!gate.path || !existsSync(join(input.worktreePath, gate.path))) {
          return {
            summary: {
              status: 'fail',
              passedKinds: [...passedKinds],
              failedId: gate.id,
              detail: `missing ${gate.path ?? '(unset)'}`,
            },
            tampered: false,
          }
        }
        passedKinds.add('file_exists')
        break
      }
      case 'git_diff': {
        const changed = (await deps.listChangedFiles(input.worktreePath)).filter(
          // `gates.json` / `artifacts.json` 是本编排层自己的中间文件，不算「改动范围」
          (file) => {
            const normalized = file.replace(/\\/g, '/')
            return normalized !== GATES_FILE_NAME && normalized !== ARTIFACTS_FILE_NAME
          },
        )
        const bad = changed.filter((file) => {
          const denied = (gate.deny ?? []).some((pattern) => matchPattern(pattern, file))
          if (denied) return true
          const allow = gate.allow
          if (!allow || allow.length === 0) return false
          return !allow.some((pattern) => matchPattern(pattern, file))
        })
        if (bad.length > 0) {
          violations.push(...bad)
          return {
            summary: {
              status: 'fail',
              passedKinds: [...passedKinds],
              failedId: gate.id,
              detail: `改动超出允许范围：${bad.slice(0, 5).join(', ')}`,
              violations: bad,
            },
            tampered: false,
          }
        }
        passedKinds.add('git_diff')
        break
      }
      case 'none':
        break
    }
  }

  return {
    summary: { status: 'pass', passedKinds: [...passedKinds] },
    tampered: false,
  }
}
