/**
 * 任务合并水位文件 `watermark.json`：记录「合并结单那一刻，任务已经走到第几轮」。
 *
 * 存放位置 `data/projects/<pid>/<tid>/watermark.json`（worktree 之外），与
 * `progress.json` 同级，不进 git。只在同进程内读写一次（合并时写、删除时读），
 * 不需要跨进程共享。
 *
 * 语义：
 * - 合并成功 → 写 `{ mergedTurnSeq }`（`handoff_logs` 里 PASS 的最大轮次）。
 * - `/delete` 结单 → **有水位**：只裁掉水位之后的轮次与记忆证据，水位以下原样
 *   保留；**没有水位**（从没合并过）：维持旧行为，整份任务目录删掉。
 *
 * 形态极小，读写失败一律降级（读坏 = 没有水位），绝不因为水位文件阻挡结单。
 */

import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'

export const WATERMARK_FILE_NAME = 'watermark.json'

/** `watermark.json` 的内容（只存这一个数，别的都不要） */
export interface MergeWatermark {
  mergedTurnSeq: number
}

/** `watermark.json` 的读写口（任务级） */
export interface WatermarkStore {
  /** 不存在 / 损坏时返回 `undefined`（**不抛错**） */
  read(projectId: string, taskId: string): Promise<MergeWatermark | undefined>
  /** 目录不存在时自行创建 */
  write(projectId: string, taskId: string, watermark: MergeWatermark): Promise<void>
  /** 删除水位文件；不存在也算成功 */
  remove(projectId: string, taskId: string): Promise<void>
}

function parseWatermark(raw: string | undefined): MergeWatermark | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const value = (parsed as Record<string, unknown>)['mergedTurnSeq']
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return { mergedTurnSeq: Math.floor(value) }
}

/** 基于 `dataDir` 的 `watermark.json` 读写实现 */
export function createWatermarkStore(dataDir: string): WatermarkStore {
  const fileOf = (projectId: string, taskId: string): string =>
    path.join(dataDir, 'projects', projectId, taskId, WATERMARK_FILE_NAME)

  return {
    async read(projectId, taskId) {
      const file = fileOf(projectId, taskId)
      if (!existsSync(file)) return undefined
      try {
        return parseWatermark(await fs.readFile(file, 'utf8'))
      } catch {
        return undefined
      }
    },

    async write(projectId, taskId, watermark) {
      const file = fileOf(projectId, taskId)
      await fs.mkdir(path.dirname(file), { recursive: true })
      await fs.writeFile(
        file,
        `${JSON.stringify({ mergedTurnSeq: watermark.mergedTurnSeq }, null, 2)}\n`,
        'utf8',
      )
    },

    async remove(projectId, taskId) {
      const file = fileOf(projectId, taskId)
      if (!existsSync(file)) return
      await fs.rm(file, { force: true })
    },
  }
}
