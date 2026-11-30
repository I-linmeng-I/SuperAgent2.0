/**
 * `artifacts.json`：工人在 worktree 里声明产物，代码机械校验后交给编排层发送
 * （与 `gates-file.ts` 同一套分工，见 `src/domain/artifacts.ts` 的说明）。
 *
 * 边界：
 * - 只做**机械**校验（路径是否越界、文件是否存在、大小是否超限），不判断内容质量；
 * - 单条不合法就丢掉并记问题，其余照用 —— 不整份拒绝、不因此重开任务；
 * - 不发送任何消息（发送在 `notify.ts`）。
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'

import {
  ARTIFACTS_FILE_LIMITS,
  ARTIFACTS_FILE_NAME,
  IMAGE_EXTENSIONS,
  type ArtifactKind,
} from '../domain/artifacts.js'

export { ARTIFACTS_FILE_NAME }

/** 校验通过、已定位到真实文件的一条产物 */
export interface ResolvedArtifact {
  /** worktree 相对路径（正斜杠） */
  relativePath: string
  /** 绝对路径（发送时直接读） */
  absolutePath: string
  /** 飞到飞书上的文件名 */
  fileName: string
  /** 给人看的名字（缺省等于 `fileName`） */
  label: string
  kind: ArtifactKind
  sizeBytes: number
}

export interface ArtifactsReadResult {
  artifacts: ResolvedArtifact[]
  /** 被丢弃条目的原因（人读，进日志） */
  problems: string[]
}

/** 空文件内容：`{"artifacts": []}` 明确表示「本任务不回传产物」 */
const EMPTY_ARTIFACTS_FILE = `${JSON.stringify({ artifacts: [] }, null, 2)}\n`

/** 绝对路径与盘符：`path` 必须是 worktree 内的相对路径 */
const ABSOLUTE_PATH = /^(?:[A-Za-z]:|[\\/])/

/** 建任务时由代码写入（零 LLM）：工人有东西可覆盖，且「空」是显式语义 */
export async function writeEmptyArtifactsFile(worktreePath: string): Promise<void> {
  await fs.writeFile(path.join(worktreePath, ARTIFACTS_FILE_NAME), EMPTY_ARTIFACTS_FILE, 'utf8')
}

/** 提议合并前删除（零 LLM）；之后再提交，避免它被 `git add -A` 带进任务分支 */
export async function removeArtifactsFile(worktreePath: string): Promise<void> {
  await fs.rm(path.join(worktreePath, ARTIFACTS_FILE_NAME), { force: true })
}

/** 打回（rework）时重建空文件，让工人重写 */
export async function resetArtifactsFile(worktreePath: string): Promise<void> {
  await writeEmptyArtifactsFile(worktreePath)
}

function normalizeRelativePath(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  const normalized = raw.trim().replace(/\\/g, '/')
  if (ABSOLUTE_PATH.test(normalized)) return undefined
  const segments = normalized.split('/')
  if (segments.some((segment) => segment === '..')) return undefined
  return normalized.replace(/^\.\//, '')
}

function inferKind(relativePath: string, declared: unknown): ArtifactKind {
  if (declared === 'image' || declared === 'file') return declared
  const ext = path.extname(relativePath).toLowerCase()
  return IMAGE_EXTENSIONS.includes(ext) ? 'image' : 'file'
}

/**
 * 读并校验 `artifacts.json`。
 *
 * 文件不存在 / 不是合法 JSON → 返回空清单并记一条问题（**不抛错**）：
 * 产物回传是附加能力，不能因为工人没写这个文件就让结单失败。
 */
export async function readArtifactsFile(worktreePath: string): Promise<ArtifactsReadResult> {
  const filePath = path.join(worktreePath, ARTIFACTS_FILE_NAME)
  let raw: string
  try {
    raw = await fs.readFile(filePath, 'utf8')
  } catch {
    return { artifacts: [], problems: [] }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { artifacts: [], problems: [`${ARTIFACTS_FILE_NAME} 不是合法 JSON`] }
  }

  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>)['artifacts'])
      ? ((parsed as Record<string, unknown>)['artifacts'] as unknown[])
      : undefined
  if (!list) {
    return { artifacts: [], problems: [`${ARTIFACTS_FILE_NAME} 缺少 artifacts 数组`] }
  }

  const problems: string[] = []
  const note = (message: string): void => {
    if (problems.length < ARTIFACTS_FILE_LIMITS.maxProblems) problems.push(message)
  }

  if (list.length > ARTIFACTS_FILE_LIMITS.maxItems) {
    note(`产物超过 ${ARTIFACTS_FILE_LIMITS.maxItems} 个，只取前 ${ARTIFACTS_FILE_LIMITS.maxItems} 个`)
  }

  const root = path.resolve(worktreePath)
  const artifacts: ResolvedArtifact[] = []

  for (const [index, item] of list.slice(0, ARTIFACTS_FILE_LIMITS.maxItems).entries()) {
    const where = `artifacts[${index}]`
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      note(`${where} 不是对象`)
      continue
    }
    const spec = item as Record<string, unknown>
    const relativePath = normalizeRelativePath(spec['path'])
    if (!relativePath) {
      note(`${where}.path 必须是 worktree 内的相对路径`)
      continue
    }

    const absolutePath = path.resolve(root, relativePath)
    if (absolutePath !== root && !absolutePath.startsWith(`${root}${path.sep}`)) {
      note(`${where}.path 越出 worktree：${relativePath}`)
      continue
    }

    let sizeBytes: number
    try {
      const stat = await fs.stat(absolutePath)
      if (!stat.isFile()) {
        note(`${where}.path 不是文件：${relativePath}`)
        continue
      }
      sizeBytes = stat.size
    } catch {
      note(`${where}.path 不存在：${relativePath}`)
      continue
    }

    if (sizeBytes > ARTIFACTS_FILE_LIMITS.maxFileBytes) {
      note(
        `${where}.path 超过 ${Math.round(ARTIFACTS_FILE_LIMITS.maxFileBytes / 1024 / 1024)}MB：${relativePath}`,
      )
      continue
    }

    const fileName = path.basename(relativePath)
    const declaredLabel = typeof spec['label'] === 'string' ? spec['label'].trim() : ''
    artifacts.push({
      relativePath,
      absolutePath,
      fileName,
      label: declaredLabel || fileName,
      kind: inferKind(relativePath, spec['as']),
      sizeBytes,
    })
  }

  return { artifacts, problems }
}
