/**
 * `status.json`：工人在 worktree 里写「还没做完的事」与「可能翻车的地方」，
 * 代码机械校验后由播报卡渲染（见 `docs/orchestration.md` 的产物文件族）。
 *
 * 形态（工人**只填字符串**，前缀与空值写法全由代码加）：
 * ```json
 * {
 *   "todos": ["Ping 路线 A / B 未定 —— 阻塞第 2 步", "工作流映射表还没建"],
 *   "done": ["确认了项目定位（用户已点头）"],
 *   "risks": ["若最终选 B，现有单工作流入口要改成分派器"]
 * }
 * ```
 *
 * `todos` / `risks` 是**每轮快照**，`done` 由代码累积到任务级
 * `progress.json`（见 `progress-file.ts`）—— 只有累积起来，用户才能看到
 * 这个任务一共完成了什么，而不只是「这一轮还剩什么」。
 *
 * 与 `changes-file.ts` / `gates-file.ts` 保持同一套取舍：**单条不合法就丢掉并
 * 记问题，其余照用**，绝不因为格式问题重开任务。
 */

import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'

import { STATUS_FILE_LIMITS, STATUS_FILE_NAME } from '../domain/status.js'

export { STATUS_FILE_NAME }

export interface StatusReadResult {
  /** 待办条目（已压单行、已截断）；空数组 = 无待办 */
  todos: string[]
  /** 本轮完成的条目（同上）；空数组 = 这一轮没做完什么 */
  done: string[]
  /** 风险条目（同上）；空数组 = 无风险 */
  risks: string[]
  /** 被丢弃条目的原因（人读，进 `handoff_logs`） */
  problems: string[]
}

/** 空文件内容：三个空数组明确表示「这一轮没待办、没完成、没风险」 */
const EMPTY_STATUS_FILE = `${JSON.stringify({ todos: [], done: [], risks: [] }, null, 2)}\n`

/** 条目压成单行（卡片里换行会打断列表），超长截断 */
export function normalizeStatusText(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const flat = raw.replace(/\s+/g, ' ').trim()
  if (!flat) return undefined
  const max = STATUS_FILE_LIMITS.maxTextChars
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function parseList(
  raw: unknown,
  field: 'todos' | 'done' | 'risks',
  max: number,
  problems: string[],
): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    problems.push(`status.json 的 ${field} 不是数组，按空处理`)
    return []
  }
  const out: string[] = []
  for (let index = 0; index < raw.length; index += 1) {
    if (out.length >= max) {
      problems.push(`${field} 超过 ${max} 条，其余已忽略`)
      break
    }
    if (problems.length >= STATUS_FILE_LIMITS.maxProblems) {
      problems.push('问题条数达上限，其余已忽略')
      break
    }
    const text = normalizeStatusText(raw[index])
    if (!text) {
      problems.push(`${field}[${index}] 不是非空字符串`)
      continue
    }
    out.push(text)
  }
  return out
}

/**
 * 解析 `status.json` 正文（纯函数，不碰磁盘）。
 *
 * 非法 JSON / 不是对象一律视为「三项全空」并记一条问题 ——
 * 卡片退化成「无」，但流程不受影响。
 */
export function parseStatusFile(raw: string | undefined): StatusReadResult {
  if (raw === undefined || raw.trim() === '') {
    return { todos: [], done: [], risks: [], problems: [] }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { todos: [], done: [], risks: [], problems: ['status.json 不是合法 JSON，按空处理'] }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { todos: [], done: [], risks: [], problems: ['status.json 不是对象，按空处理'] }
  }

  const record = parsed as Record<string, unknown>
  const problems: string[] = []
  const todos = parseList(record['todos'], 'todos', STATUS_FILE_LIMITS.maxTodos, problems)
  const done = parseList(record['done'], 'done', STATUS_FILE_LIMITS.maxDone, problems)
  const risks = parseList(record['risks'], 'risks', STATUS_FILE_LIMITS.maxRisks, problems)
  return { todos, done, risks, problems }
}

/** 从 worktree 读 `status.json`；不存在 / 读失败都按「都没写」处理，**不抛错** */
export async function readStatusFile(worktreePath: string): Promise<StatusReadResult> {
  const file = path.join(worktreePath, STATUS_FILE_NAME)
  if (!existsSync(file)) return { todos: [], done: [], risks: [], problems: [] }
  try {
    return parseStatusFile(await fs.readFile(file, 'utf8'))
  } catch (error) {
    return {
      todos: [],
      done: [],
      risks: [],
      problems: [
        `读 status.json 失败：${error instanceof Error ? error.message : String(error)}`,
      ],
    }
  }
}

/** 建任务时由代码写入（零 LLM），保证工人有东西可覆盖 */
export async function writeEmptyStatusFile(worktreePath: string): Promise<void> {
  await fs.writeFile(path.join(worktreePath, STATUS_FILE_NAME), EMPTY_STATUS_FILE, 'utf8')
}

/** 提议合并前删除（零 LLM）；之后再提交，避免它被 `git add -A` 带进任务分支 */
export async function removeStatusFile(worktreePath: string): Promise<void> {
  await fs.rm(path.join(worktreePath, STATUS_FILE_NAME), { force: true })
}
