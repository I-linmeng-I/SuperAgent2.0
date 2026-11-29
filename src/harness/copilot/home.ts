/**
 * COPILOT_HOME 目录工具函数。
 * 设计见 docs/framework.md §4.5 / §7.3。
 *
 * 边界：只管目录与 settings.json 的读写，不启动进程、不碰 SDK。
 *
 * **已定方案：v0 不做 per-role home 隔离，全部角色共用单一全局 home**（§7.3 实测结论）。
 * 因此这里的 `resolveHomePath(base, role)` 只作为 DSH 后续可能需要的通用工具保留，
 * **当前不得接线**；能力面控制改由客户端 `mode` + `SessionSpec.availableTools` 承担。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

import { HarnessError } from '../types.js'

/** settings.json 文件名。 */
const SETTINGS_FILE = 'settings.json'

/** 校验路径可用性。空字符串或含 NUL 直接抛错。 */
export function validateHomePath(homePath: string): void {
  if (typeof homePath !== 'string' || homePath.trim() === '') {
    throw new HarnessError('invalid-options', 'home 路径不能为空')
  }
  if (homePath.includes('\u0000')) {
    throw new HarnessError('invalid-options', 'home 路径不能含 NUL 字符')
  }
}

/** 解析某个角色在给定根目录下的 home 路径。 */
export function resolveHomePath(baseDirectory: string, role: string): string {
  validateHomePath(baseDirectory)
  if (typeof role !== 'string' || role.trim() === '') {
    throw new HarnessError('invalid-options', 'role 名不能为空')
  }
  return path.join(baseDirectory, role)
}

/** 创建 home 目录。幂等：已存在时不报错。 */
export async function ensureHome(homePath: string): Promise<void> {
  validateHomePath(homePath)
  try {
    await fs.mkdir(homePath, { recursive: true })
  } catch (error) {
    throw new HarnessError(
      'invalid-options',
      `创建 home 目录失败: ${error instanceof Error ? error.message : String(error)}`,
      error,
    )
  }
}

/** 写入 settings.json。内容整体覆写。 */
export async function writeSettings(
  homePath: string,
  settings: Record<string, unknown>,
): Promise<void> {
  validateHomePath(homePath)
  await ensureHome(homePath)
  const filePath = path.join(homePath, SETTINGS_FILE)
  try {
    await fs.writeFile(filePath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8')
  } catch (error) {
    throw new HarnessError(
      'invalid-options',
      `写入 settings.json 失败: ${error instanceof Error ? error.message : String(error)}`,
      error,
    )
  }
}

/** 读取 settings.json。文件不存在时返回 `undefined`。 */
export async function readSettings(
  homePath: string,
): Promise<Record<string, unknown> | undefined> {
  validateHomePath(homePath)
  const filePath = path.join(homePath, SETTINGS_FILE)
  let raw: string
  try {
    raw = await fs.readFile(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new HarnessError(
      'invalid-options',
      `读取 settings.json 失败: ${error instanceof Error ? error.message : String(error)}`,
      error,
    )
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new HarnessError('invalid-options', 'settings.json 顶层不是对象')
    }
    return parsed as Record<string, unknown>
  } catch (error) {
    if (error instanceof HarnessError) throw error
    throw new HarnessError(
      'invalid-options',
      `解析 settings.json 失败: ${error instanceof Error ? error.message : String(error)}`,
      error,
    )
  }
}

/** 删除 home 目录及其全部子项。幂等：目录不存在时静默返回。 */
export async function cleanHome(homePath: string): Promise<void> {
  validateHomePath(homePath)
  await fs.rm(homePath, { recursive: true, force: true })
}
