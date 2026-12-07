/**
 * `service.json` 的读写（worktree 根）。
 *
 * 与 `gates-file.ts` / `artifacts-file.ts` 同一套分工：
 * - 工人写；代码机械校验；不合法就不发「启动服务」卡片，任务照常推进；
 * - 建单时由代码写一份空文件（`{"service": null}`），让「本棒没有可运行服务」
 *   是显式语义；
 * - 每棒读过就清空，下一棒不重写就不会再发一遍卡片；
 * - 提议合并前删除，避免被 `git add -A` 带进任务分支。
 */

import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'

import {
  parseServiceContent,
  SERVICE_FILE_NAME,
  type ServiceFileResult,
} from '../domain/service.js'

export { SERVICE_FILE_NAME }

/** 空文件内容：`{"service": null}` 明确表示「本棒没有可运行服务」 */
const EMPTY_SERVICE_FILE = `${JSON.stringify({ service: null }, null, 2)}\n`

/** 解析 `service.json` 正文（纯函数，不碰磁盘） */
export const parseServiceFile = parseServiceContent

/** 建任务时由代码写入（零 LLM），保证工人有东西可覆盖 */
export async function writeEmptyServiceFile(worktreePath: string): Promise<void> {
  await fs.writeFile(path.join(worktreePath, SERVICE_FILE_NAME), EMPTY_SERVICE_FILE, 'utf8')
}

/** 提议合并前删除（零 LLM）；之后再提交，避免它被 `git add -A` 带进任务分支 */
export async function removeServiceFile(worktreePath: string): Promise<void> {
  await fs.rm(path.join(worktreePath, SERVICE_FILE_NAME), { force: true })
}

/** 从 worktree 读 `service.json`；不存在 / 读失败都按「没有服务」处理，**不抛错** */
export async function readServiceFile(worktreePath: string): Promise<ServiceFileResult> {
  const file = path.join(worktreePath, SERVICE_FILE_NAME)
  if (!existsSync(file)) return { present: false, problems: [] }
  try {
    return parseServiceContent(await fs.readFile(file, 'utf8'))
  } catch (error) {
    return {
      present: true,
      problems: [
        `读 service.json 失败：${error instanceof Error ? error.message : String(error)}`,
      ],
    }
  }
}
