/**
 * 任务级播报覆盖（`/verbose on|off` 的存放处）。
 *
 * 为什么不写 `project.json`：那是仓库级配置，一次 `/verbose` 会污染所有任务。
 * 为什么不写 `active-tasks.extra`：那个 schema 是**硬校验**的（`memory/apply.ts`），
 * 加字段要动记忆层契约，代价远大于一个开关。
 *
 * 落点：`data/projects/<pid>/<taskId>/verbose.json`。与 `progress.json` 同级，
 * 在 worker 的 cwd（worktree）之外，工人改不到。
 */

import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'

/** `true` = 完整播报（`detail: full`）；`false` = 精简（`detail: compact`） */
export interface TaskVerboseState {
  full: boolean
}

function filePath(dataDir: string, projectId: string, taskId: string): string {
  return path.join(dataDir, 'projects', projectId, taskId, 'verbose.json')
}

/** 读任务级覆盖；不存在或损坏都返回 `undefined`（回落到项目配置） */
export async function readTaskVerbose(
  dataDir: string,
  projectId: string,
  taskId: string,
): Promise<TaskVerboseState | undefined> {
  const file = filePath(dataDir, projectId, taskId)
  if (!existsSync(file)) return undefined
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const full = (parsed as Record<string, unknown>)['full']
    return typeof full === 'boolean' ? { full } : undefined
  } catch {
    // 损坏的覆盖文件按「没有覆盖」处理：多读一行日志比让任务跑不起来划算
    return undefined
  }
}

/** 写任务级覆盖（原子替换：先写临时文件再 rename） */
export async function writeTaskVerbose(
  dataDir: string,
  projectId: string,
  taskId: string,
  state: TaskVerboseState,
): Promise<void> {
  const file = filePath(dataDir, projectId, taskId)
  await fs.mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  await fs.writeFile(tmp, `${JSON.stringify(state)}\n`, 'utf8')
  await fs.rename(tmp, file)
}
