/**
 * `conflict-resolution.md`：读 / 删（与 `gates-file.ts` / `artifacts-file.ts` 同一套分工）。
 *
 * 边界：
 * - 只读不判：不评价工人改得对不对，只把原文交给卡片，让用户自己判断；
 * - 文件不存在 / 读失败 → 返回 `undefined`，**不抛错**（冲突说明是附加信息，
 *   工人没写就不显示，不能因此让结单失败）；
 * - 不发送任何消息（发送在 `notify.ts`）。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

import {
  CONFLICT_RESOLUTION_FILE_NAME,
  CONFLICT_RESOLUTION_MAX_CHARS,
} from '../domain/conflict-resolution.js'

export { CONFLICT_RESOLUTION_FILE_NAME }

/** 提议合并前删除（零 LLM）；之后再提交，避免它被 `git add -A` 带进任务分支 */
export async function removeConflictResolutionFile(worktreePath: string): Promise<void> {
  await fs.rm(path.join(worktreePath, CONFLICT_RESOLUTION_FILE_NAME), { force: true })
}

/**
 * 读 `conflict-resolution.md` 原文。
 *
 * 文件不存在 / 读失败 / 内容为空 → 返回 `undefined`（**不抛错**）。
 * 超长截断到 `CONFLICT_RESOLUTION_MAX_CHARS`，避免把卡片撑爆。
 */
export async function readConflictResolutionFile(
  worktreePath: string,
): Promise<string | undefined> {
  let raw: string
  try {
    raw = await fs.readFile(path.join(worktreePath, CONFLICT_RESOLUTION_FILE_NAME), 'utf8')
  } catch {
    return undefined
  }
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  return trimmed.length > CONFLICT_RESOLUTION_MAX_CHARS
    ? `${trimmed.slice(0, CONFLICT_RESOLUTION_MAX_CHARS)}…`
    : trimmed
}
