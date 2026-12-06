/**
 * 机械门禁：执行与汇总（docs/orchestration.md §8）。
 *
 * 门禁规格由工人在 worktree 的 `gates.json` 里提出，代码机械校验后**直接执行**
 * （不再落 `checklist.md` 中间文件，也没有哈希锁定）。
 * **不采信工人自述的门禁结果**：命令由本模块自己跑、退出码自己取（CaMeL 控制流隔离）。
 *
 * 边界：只做执行 / 汇总；不决定「该不该有门禁」（工人提出、代码校验）、不改章程。
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { isOrchestrationFile } from '../domain/orchestration-files.js'
import { DEFAULT_ORCHESTRATION_CONFIG } from '../config/defaults.js'
import type { FileChangeStat } from '../git/index.js'
import type { CommandPort } from './ports.js'

export type GateType = 'none' | 'file_exists' | 'command_pass' | 'git_diff'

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
  /** 已由 `gates.json` 解析并机械校验过的门禁条目 */
  gates: readonly GateSpec[]
  worktreePath: string
  /** 任务已分配的本地端口；提供时为门禁命令注入 `PORT` 与 `SUPERAGENT_PORT` */
  port?: number
}

/** 执行全部门禁：逐条执行 → 汇总（顺序即 `gates.json` 里的顺序，遇失败即停）。 */
export async function runGates(
  deps: GateDeps,
  input: GateRunInput,
): Promise<GateResultSummary> {
  const active = input.gates.filter((gate) => gate.type !== 'none')
  if (active.length === 0) {
    return { status: 'none', passedKinds: [] }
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
  const done = (summary: GateResultSummary): GateResultSummary => ({
    ...summary,
    gates: [...outcomes],
    ...(changedFiles ? { changedFiles } : {}),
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
              : result.rejected === 'spawn-failed'
                ? `命令无法启动（找不到可执行文件）：${command ?? gate.cmd}`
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
