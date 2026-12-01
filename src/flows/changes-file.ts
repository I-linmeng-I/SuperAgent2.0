/**
 * `changes.json`：工人在 worktree 里写「改了哪个文件 + 一句话简介」，代码机械
 * 校验后供合并卡渲染（见 `docs/orchestration.md` 的产物文件族）。
 *
 * 形态：
 * ```json
 * { "changes": [ { "path": "src/foo.ts", "summary": "加了口令校验" } ] }
 * ```
 *
 * 与 `gates.json`（`gates-file.ts`）保持同一套取舍：**单条不合法就丢掉并记问题，
 * 其余照用**，绝不因为格式问题重开任务。
 */

import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'

import { CHANGES_FILE_LIMITS, CHANGES_FILE_NAME } from '../domain/changes.js'

export { CHANGES_FILE_NAME }

export interface ChangesReadResult {
  /** 文件名（worktree 相对路径）→ 一句话简介 */
  summaries: Map<string, string>
  /** 被丢弃条目的原因（人读，进 `handoff_logs`） */
  problems: string[]
}

/** 空文件内容：`{"changes": []}` 明确表示「本轮未声明改动说明」 */
const EMPTY_CHANGES_FILE = `${JSON.stringify({ changes: [] }, null, 2)}\n`

/** 绝对路径与盘符：`path` 必须是 worktree 内的相对路径 */
const ABSOLUTE_PATH = /^(?:[A-Za-z]:|[\\/])/

/**
 * `path` 规范化：必须是 worktree 内相对路径（防 `..` 越界读到仓库外）。
 * 不合法返回 `undefined`。
 */
function normalizeWorktreePath(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  const normalized = raw.trim().replace(/\\/g, '/')
  if (ABSOLUTE_PATH.test(normalized)) return undefined
  const segments = normalized.split('/')
  if (segments.some((segment) => segment === '..')) return undefined
  return normalized
}

/** 简介压成单行（卡片里换行会打断列表），超长截断 */
function normalizeSummary(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const flat = raw.replace(/\s+/g, ' ').trim()
  if (!flat) return undefined
  const max = CHANGES_FILE_LIMITS.maxSummaryChars
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/**
 * 解析 `changes.json` 正文（纯函数，不碰磁盘）。
 *
 * 形态宽松：`{ "changes": [...] }` 或裸数组都收。非法 JSON 视为「没有改动说明」
 * 并记一条问题 —— 卡片退化成只有文件名，但流程不受影响。
 */
export function parseChangesFile(raw: string | undefined): ChangesReadResult {
  const summaries = new Map<string, string>()
  const problems: string[] = []
  if (raw === undefined || raw.trim() === '') return { summaries, problems }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { summaries, problems: ['changes.json 不是合法 JSON，按无改动说明处理'] }
  }

  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)['changes']
      : undefined

  if (!Array.isArray(list)) {
    return { summaries, problems: ['changes.json 缺少 changes 数组，按无改动说明处理'] }
  }

  for (let index = 0; index < list.length; index += 1) {
    if (summaries.size >= CHANGES_FILE_LIMITS.maxChanges) {
      problems.push(`改动说明超过 ${CHANGES_FILE_LIMITS.maxChanges} 条，其余已忽略`)
      break
    }
    if (problems.length >= CHANGES_FILE_LIMITS.maxProblems) {
      problems.push('问题条数达上限，其余已忽略')
      break
    }
    const where = `changes[${index}]`
    const item = list[index]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      problems.push(`${where} 不是对象`)
      continue
    }
    const entry = item as Record<string, unknown>
    const safePath = normalizeWorktreePath(entry['path'])
    if (!safePath) {
      problems.push(`${where}.path 必须是 worktree 内的相对路径（不许 .. 或绝对路径）`)
      continue
    }
    const summary = normalizeSummary(entry['summary'])
    if (!summary) {
      problems.push(`${where}(${safePath}) 缺 summary 或为空`)
      continue
    }
    // 同一路径重复声明：后写的覆盖（工人往往在同文件上补一句更准的）
    summaries.set(safePath, summary)
  }

  return { summaries, problems }
}

/** 从 worktree 读 `changes.json`；不存在 / 读失败都按「无改动说明」处理，**不抛错** */
export async function readChangesFile(worktreePath: string): Promise<ChangesReadResult> {
  const file = path.join(worktreePath, CHANGES_FILE_NAME)
  if (!existsSync(file)) return { summaries: new Map(), problems: [] }
  try {
    return parseChangesFile(await fs.readFile(file, 'utf8'))
  } catch (error) {
    return {
      summaries: new Map(),
      problems: [
        `读 changes.json 失败：${error instanceof Error ? error.message : String(error)}`,
      ],
    }
  }
}

/** 建任务时由代码写入（零 LLM），保证工人有东西可覆盖 */
export async function writeEmptyChangesFile(worktreePath: string): Promise<void> {
  await fs.writeFile(path.join(worktreePath, CHANGES_FILE_NAME), EMPTY_CHANGES_FILE, 'utf8')
}

/** 提议合并前删除（零 LLM）；之后再提交，避免它被 `git add -A` 带进任务分支 */
export async function removeChangesFile(worktreePath: string): Promise<void> {
  await fs.rm(path.join(worktreePath, CHANGES_FILE_NAME), { force: true })
}
