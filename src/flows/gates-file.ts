/**
 * `gates.json`：工人在 worktree 里写门禁，代码机械校验后编译成 `checklist.md`
 * （docs/orchestration.md §8.0）。
 *
 * 分工（**不要往回改成「planner 定门禁」**）：
 * - 工人：唯一看得见仓库的角色（cwd = worktree，工具全开）⇒ 由它提门禁；
 * - 代码（本文件）：只做**机械**校验，不猜语义；单条不合法就丢掉并记问题，其余照用；
 * - `planner`：只读门禁的**执行结果**（`gate_result`），不判「门禁够不够」——它读不到源码。
 *
 * 工人不写 / 写了不合法时一律降级为「无门禁」，**不重开任务**：真强制不了，
 * 硬判只会烧钱（§8.0 的取舍说明）。
 */

import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'

import {
  GATE_KINDS,
  GATES_FILE_LIMITS,
  GATES_FILE_NAME,
  type GateKind,
  type GateSpecConfig,
} from '../domain/gates.js'
import { serializeChecklist, type GateSpec } from './gate.js'

export { GATES_FILE_NAME }

export interface GatesReadResult {
  gates: GateSpec[]
  /** 被丢弃条目的原因（人读，进 `handoff_logs`） */
  problems: string[]
}

/** 空文件内容：`{"gates": []}` 明确表示「本任务无门禁」 */
const EMPTY_GATES_FILE = `${JSON.stringify({ gates: [] }, null, 2)}\n`

/** 命令里出现这些字符就说明它被当成了 shell 片段，直接丢（不走 shell 但也没必要冒险） */
const SHELL_METACHARS = /[\s&|;<>^"'`$(){}[\]*?!~]/
/** id 允许的形态（进 `checklist.md` 的 YAML 子集，限制字符可避免转义问题） */
const ID_SAFE = /^[A-Za-z0-9_-]{1,24}$/
/** 绝对路径与盘符：`file_exists` 的 path 必须是 worktree 内的相对路径 */
const ABSOLUTE_PATH = /^(?:[A-Za-z]:|[\\/])/

/** 建任务时由代码写入（零 LLM），保证工人有东西可覆盖，且「空」是显式语义 */
export async function writeEmptyGatesFile(worktreePath: string): Promise<void> {
  await fs.writeFile(path.join(worktreePath, GATES_FILE_NAME), EMPTY_GATES_FILE, 'utf8')
}

/** 提议合并前删除（零 LLM）；之后再提交，避免它被 `git add -A` 带进任务分支 */
export async function removeGatesFile(worktreePath: string): Promise<void> {
  await fs.rm(path.join(worktreePath, GATES_FILE_NAME), { force: true })
}

/** 打回（rework）时重建空文件，让工人重写 */
export async function resetGatesFile(worktreePath: string): Promise<void> {
  await writeEmptyGatesFile(worktreePath)
}

function asStringArray(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

function normalizeSafeId(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const trimmed = raw.trim()
  return ID_SAFE.test(trimmed) ? trimmed : fallback
}

function clampTimeout(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.min(
    GATES_FILE_LIMITS.maxTimeoutMs,
    Math.max(GATES_FILE_LIMITS.minTimeoutMs, Math.floor(value)),
  )
}

/** `file_exists` 的 path：必须是 worktree 内相对路径（防 `..` 越界读到仓库外） */
function normalizeWorktreePath(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  const normalized = raw.trim().replace(/\\/g, '/')
  if (ABSOLUTE_PATH.test(normalized)) return undefined
  const segments = normalized.split('/')
  if (segments.some((segment) => segment === '..')) return undefined
  return normalized
}

/**
 * 逐条校验。
 *
 * 返回 `undefined` 表示这一条丢弃（原因写进 `problems`）；
 * `none` 不报问题，直接跳过（它是「有意的空」）。
 */
function normalizeGate(
  raw: unknown,
  index: number,
  problems: string[],
): GateSpec | undefined {
  const where = `gates[${index}]`
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    problems.push(`${where} 不是对象`)
    return undefined
  }
  const gate = raw as Record<string, unknown>
  const type = typeof gate['type'] === 'string' ? gate['type'].trim() : ''
  if (type === 'none') return undefined
  if (!GATE_KINDS.includes(type as GateKind)) {
    problems.push(`${where}.type 非法（"${type}"），只接受 ${GATE_KINDS.join(' / ')}`)
    return undefined
  }

  const id = normalizeSafeId(gate['id'], `C${index + 1}`)

  if (type === 'command_pass') {
    const cmd = typeof gate['cmd'] === 'string' ? gate['cmd'].trim() : ''
    if (!cmd) {
      problems.push(`${where}(${id}) 缺 cmd`)
      return undefined
    }
    if (SHELL_METACHARS.test(cmd)) {
      problems.push(
        `${where}(${id}).cmd 含空格或 shell 元字符（"${cmd}"）；命令与参数必须分开写`,
      )
      return undefined
    }
    const args = asStringArray(gate['args'])
    if (args.some((arg) => arg.includes('\n') || arg.includes('\r'))) {
      problems.push(`${where}(${id}).args 含换行`)
      return undefined
    }
    const timeoutMs = clampTimeout(gate['timeoutMs'])
    return {
      id,
      type: 'command_pass',
      cmd,
      ...(args.length > 0 ? { args } : {}),
      cwd: 'worktree',
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    }
  }

  if (type === 'file_exists') {
    const safePath = normalizeWorktreePath(gate['path'])
    if (!safePath) {
      problems.push(`${where}(${id}).path 必须是 worktree 内的相对路径（不许 .. 或绝对路径）`)
      return undefined
    }
    return { id, type: 'file_exists', path: safePath }
  }

  // git_diff
  const allow = asStringArray(gate['allow'])
  const deny = asStringArray(gate['deny'])
  if (allow.length === 0 && deny.length === 0) {
    problems.push(`${where}(${id}) 的 git_diff 既没有 allow 也没有 deny，等于不检查`)
    return undefined
  }
  return {
    id,
    type: 'git_diff',
    ...(allow.length > 0 ? { allow } : {}),
    ...(deny.length > 0 ? { deny } : {}),
  }
}

/**
 * 解析 `gates.json` 正文（纯函数，不碰磁盘）。
 *
 * 形态宽松：`{ "gates": [...] }` 或裸数组都收。非法 JSON 视为「没有门禁」并记一条问题。
 */
export function parseGatesFile(raw: string | undefined): GatesReadResult {
  const problems: string[] = []
  if (raw === undefined || raw.trim() === '') return { gates: [], problems }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { gates: [], problems: ['gates.json 不是合法 JSON，按无门禁处理'] }
  }

  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)['gates']
      : undefined

  if (!Array.isArray(list)) {
    return { gates: [], problems: ['gates.json 缺少 gates 数组，按无门禁处理'] }
  }

  const gates: GateSpec[] = []
  const seenIds = new Set<string>()
  for (let index = 0; index < list.length; index += 1) {
    if (gates.length >= GATES_FILE_LIMITS.maxGates) {
      problems.push(`门禁条数超过 ${GATES_FILE_LIMITS.maxGates}，其余已忽略`)
      break
    }
    const gate = normalizeGate(list[index], index, problems)
    if (!gate) continue
    // id 撞车会让失败归因串味，改个后缀而不是丢弃整条
    let id = gate.id
    let suffix = 2
    while (seenIds.has(id)) {
      id = `${gate.id}-${suffix}`
      suffix += 1
    }
    seenIds.add(id)
    gates.push({ ...gate, id })
    if (problems.length >= GATES_FILE_LIMITS.maxProblems) {
      problems.push('问题条数达上限，其余已忽略')
      break
    }
  }

  return { gates, problems }
}

/** 从 worktree 读 `gates.json`；不存在 / 读失败都按「无门禁」处理，**不抛错** */
export async function readGatesFile(worktreePath: string): Promise<GatesReadResult> {
  const file = path.join(worktreePath, GATES_FILE_NAME)
  if (!existsSync(file)) return { gates: [], problems: [] }
  try {
    return parseGatesFile(await fs.readFile(file, 'utf8'))
  } catch (error) {
    return {
      gates: [],
      problems: [
        `读 gates.json 失败：${error instanceof Error ? error.message : String(error)}`,
      ],
    }
  }
}

/** 门禁类型去重（写章程 `gate_types` 用） */
export function gateTypesOf(gates: readonly GateSpec[]): GateKind[] {
  const seen = new Set<GateKind>()
  for (const gate of gates) {
    if (GATE_KINDS.includes(gate.type as GateKind)) seen.add(gate.type as GateKind)
  }
  return [...seen]
}

export interface GateSyncResult {
  gates: GateSpec[]
  gateTypes: GateKind[]
  problems: string[]
}

export interface GateSyncDeps {
  writeChecklist: (projectId: string, taskId: string, content: string) => Promise<void>
  /** 门禁被清空时必须删掉 `checklist.md`，否则会一直跑上一轮的命令 */
  removeChecklist: (projectId: string, taskId: string) => Promise<void>
}

/**
 * 工人一轮结束后：读 `gates.json` → 有门禁就写 `checklist.md`（含 `lockedHash`），
 * 没有就删掉旧清单。**同一轮内完成**，所以本棒的审计就能拿到 `gate_result`。
 *
 * 注意 `checklist.md` 落在 `data/`（worker cwd 之外），工人只能改 worktree 里的
 * `gates.json` —— 这样 `lockedHash` 仍能识别「有人直接改清单」。
 */
export async function syncGatesFromWorktree(
  deps: GateSyncDeps,
  input: { projectId: string; taskId: string; worktreePath: string },
): Promise<GateSyncResult> {
  const read = await readGatesFile(input.worktreePath)
  const gateTypes = gateTypesOf(read.gates)

  if (read.gates.length === 0) {
    await deps.removeChecklist(input.projectId, input.taskId)
    return { gates: [], gateTypes: [], problems: read.problems }
  }

  const markdown = serializeChecklist({
    taskId: input.taskId,
    gates: read.gates,
    body: [
      '| id | 类型 | 说明 |',
      '| --- | --- | --- |',
      ...read.gates.map((gate) => `| ${gate.id} | ${gate.type} | 由工人在 gates.json 提出 |`),
    ].join('\n'),
  })
  await deps.writeChecklist(input.projectId, input.taskId, markdown)

  return { gates: read.gates, gateTypes, problems: read.problems }
}

/** 供测试与文档引用：`gates.json` 的参考形态 */
export const GATES_FILE_EXAMPLE: GateSpecConfig = {
  id: 'C1',
  type: 'file_exists',
  path: 'hello.txt',
}
