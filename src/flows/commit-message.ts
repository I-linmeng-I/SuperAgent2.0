/**
 * 任务提交信息：把「标题系统 + done 系统」翻译成人能读的 commit message。
 *
 * 以前工人分支只写 `task(<id>): 提议合并`、合并提交只写 `Merge task/<id>` ——
 * 除了任务 ID 看不出这个任务干了什么。标题（`active-tasks` 的 title）与已完成
 * 事项（任务级 `progress.json` 的 done）本来就有，这里只负责拼装。
 *
 * 拼装失败不上抛：`progress.json` 读不到就只丢 done 列表，标题照常写 ——
 * 提交信息不是关键路径，不能因为它让提交失败。
 */

import { STATUS_FILE_LIMITS } from '../domain/status.js'
import { toTaskTitle } from './lifecycle.js'
import type { ProgressStore } from './progress-file.js'

/** 合并提交在标题前加的前缀，和任务分支上的普通提交区分开 */
export const MERGE_COMMIT_SUBJECT_PREFIX = '合并：'

/** 提交信息末尾的任务标记：git 历史里还能反查任务 */
export const COMMIT_TASK_TRAILER = '任务：'

export interface CommitMessageParts {
  taskId: string
  /** 任务标题（章程 title）；空则退回 body 前 40 字 */
  title?: string
  /** 章程 body（当前目标）；只在没有 title 时兜底 */
  body?: string
  /** 任务级已完成事项（`progress.json` 的 done，按时间顺序） */
  done?: readonly string[]
  /** 合并提交：`git log --oneline` 里一眼看出这是把任务合回基线 */
  merge?: boolean
}

function doneLines(items: readonly string[] | undefined): string[] {
  if (!items || items.length === 0) return []
  const seen = new Set<string>()
  const lines: string[] = []
  for (const item of items) {
    const text = item.replace(/\s+/g, ' ').trim()
    if (!text || seen.has(text)) continue
    seen.add(text)
    lines.push(`- ${text.slice(0, STATUS_FILE_LIMITS.maxTextChars)}`)
  }
  return lines
}

/** 纯拼装：`<标题>` + 空行 + `- 已完成事项` + 空行 + `任务：<id>` */
export function buildCommitMessage(parts: CommitMessageParts): string {
  const title =
    toTaskTitle(parts.title ?? '') ||
    toTaskTitle(parts.body ?? '') ||
    `任务 ${parts.taskId}`
  const subject = parts.merge ? `${MERGE_COMMIT_SUBJECT_PREFIX}${title}` : title
  const done = doneLines(parts.done)
  const lines = [subject]
  if (done.length > 0) lines.push('', ...done)
  lines.push('', `${COMMIT_TASK_TRAILER}${parts.taskId}`)
  return lines.join('\n')
}

export interface TaskCommitMessageInput {
  projectId: string
  taskId: string
  title?: string
  body?: string
  progress?: ProgressStore
  merge?: boolean
}

/** 读任务级已完成事项后拼提交信息；`progress` 缺省 / 读失败只丢 done 列表。 */
export async function resolveTaskCommitMessage(
  input: TaskCommitMessageInput,
): Promise<string> {
  let done: readonly string[] = []
  if (input.progress) {
    try {
      done = (await input.progress.read(input.projectId, input.taskId)).done
    } catch {
      done = []
    }
  }
  return buildCommitMessage({
    taskId: input.taskId,
    ...(input.title ? { title: input.title } : {}),
    ...(input.body ? { body: input.body } : {}),
    done,
    ...(input.merge ? { merge: true } : {}),
  })
}
