/**
 * 版本清单 `update-manifest.json`：这一版所有托管文件的相对路径 + sha256。
 *
 * 发版前跑 `npm run release` 生成并提交到仓库 —— 清单随源码归档一起下发，
 * 客户端更新时拿「旧清单有、新清单没有」的路径去删，仓库里删掉的文件才会从用户
 * 机器上消失。清单同时在 `paths.ts` 白名单里，所以它也会被覆盖、备份、回滚。
 */

import { createHash } from 'node:crypto'
import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { UPDATE_MANAGED_PATHS, isUpdatablePath } from './paths.js'

/** 清单文件名（仓库根目录、安装目录都叫这个） */
export const MANIFEST_FILE = 'update-manifest.json'

export interface ReleaseManifest {
  /** 相对路径（`/` 分隔）→ 文件 sha256（小写 hex） */
  files: Record<string, string>
}

export async function hashFile(file: string): Promise<string | undefined> {
  try {
    const data = await fs.readFile(file)
    return createHash('sha256').update(data).digest('hex')
  } catch {
    return undefined
  }
}

/** 扫描仓库里所有受管文件，返回相对路径 → sha256（清单自身不算） */
export async function collectManagedFiles(rootDir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {}
  const walk = async (relative: string): Promise<void> => {
    const absolute = path.join(rootDir, relative)
    let stat
    try {
      stat = await fs.stat(absolute)
    } catch {
      return
    }
    if (stat.isDirectory()) {
      for (const entry of await fs.readdir(absolute)) {
        const child = `${relative}/${entry}`
        if (!isUpdatablePath(child)) continue
        await walk(child)
      }
      return
    }
    if (!stat.isFile()) return
    if (relative === MANIFEST_FILE) return
    const hash = await hashFile(absolute)
    if (hash) files[relative] = hash
  }
  for (const top of UPDATE_MANAGED_PATHS) {
    if (top === MANIFEST_FILE) continue
    await walk(top)
  }
  return files
}

export function serializeManifest(files: Record<string, string>): string {
  const sorted: Record<string, string> = {}
  for (const relative of Object.keys(files).sort()) sorted[relative] = files[relative] as string
  return `${JSON.stringify({ files: sorted }, null, 2)}\n`
}

export async function readReleaseManifest(file: string): Promise<ReleaseManifest | undefined> {
  try {
    const raw = await fs.readFile(file, 'utf8')
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
    const files = (parsed as Record<string, unknown>).files
    if (!files || typeof files !== 'object' || Array.isArray(files)) return undefined
    const result: Record<string, string> = {}
    for (const [key, value] of Object.entries(files as Record<string, unknown>)) {
      if (typeof value !== 'string' || !value.trim()) continue
      const relative = key.replace(/\\/g, '/').replace(/^\.\//, '')
      if (!relative) continue
      result[relative] = value.trim().toLowerCase()
    }
    return { files: result }
  } catch {
    return undefined
  }
}

/**
 * 算出这次更新要删的旧托管文件：
 * 旧清单有、新清单没有、安装目录里的内容与旧清单 sha256 一致（用户没改过）、
 * 且新版本暂存目录里也没有它（避免误删本次复制的新文件）。
 * 任一清单缺失（首次更新 / 归档没带清单）就不删 —— 保守策略。
 */
export async function planRemovals(options: {
  installDir: string
  stagedDir: string
  previous?: ReleaseManifest
  next?: ReleaseManifest
}): Promise<string[]> {
  const { installDir, stagedDir, previous, next } = options
  if (!previous || !next) return []
  const removed: string[] = []
  for (const relative of Object.keys(previous.files)) {
    if (!isUpdatablePath(relative)) continue
    if (Object.prototype.hasOwnProperty.call(next.files, relative)) continue
    const expected = previous.files[relative]
    if (!expected) continue
    if (existsSync(path.join(stagedDir, relative))) continue
    const actual = await hashFile(path.join(installDir, relative))
    if (actual !== expected) continue
    removed.push(relative)
  }
  return removed.sort()
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isMain) {
  main().catch((error) => {
    console.error(`生成 ${MANIFEST_FILE} 失败：${error instanceof Error ? error.stack : error}`)
    process.exitCode = 1
  })
}

async function main(): Promise<void> {
  const rootDir = path.resolve(fileURLToPath(new URL('../..', import.meta.url)))
  const files = await collectManagedFiles(rootDir)
  await fs.writeFile(path.join(rootDir, MANIFEST_FILE), serializeManifest(files), 'utf8')
  console.log(`${MANIFEST_FILE} 已生成：${Object.keys(files).length} 个托管文件`)
}
