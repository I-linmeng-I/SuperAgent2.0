import { promises as fs } from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import AdmZip from 'adm-zip'
import { DEFAULT_LARK_CONFIG } from '../config/defaults.js'
import type {
  AttachmentBundleManifest,
  AttachmentFileRecord,
  AttachmentIndexEntry,
  AttachmentSource,
  ExtractedZipFileRecord,
} from '../domain/message.js'

const MIME_EXT_MAP: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
  'audio/wav': '.wav',
  'audio/mp4': '.m4a',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/x-zip-compressed': '.zip',
  'text/plain': '.txt',
  'application/json': '.json',
}

export interface DownloadedAttachmentData {
  buffer: Buffer
  contentType?: string
  expectedSize?: number
  fileName?: string
}

export interface PendingAttachmentInput {
  originalName?: string
  mimeType?: string
  kind: 'image' | 'file' | 'audio' | 'video'
  source: AttachmentSource
  sourceMessageId?: string
  /** 飞书 file_key / image_key 或云空间 token（用于任务内跨轮幂等去重） */
  fileKey?: string
  download: () => Promise<DownloadedAttachmentData>
}

export interface BufferedMediaItem {
  messageId: string
  chatId: string
  threadId?: string
  senderId: string
  createdAt: number
  resources: Array<{
    type: 'image' | 'file' | 'audio' | 'video'
    fileKey: string
    fileName?: string
  }>
}

/** 根据平台消息 ID 生成 12 位十六进制短哈希（兼容旧字段），重试幂等 */
export function computeMessageHash(messageId: string): string {
  return crypto.createHash('sha256').update(messageId).digest('hex').slice(0, 12)
}

/** 将 messageId 清洗为安全的单层目录名，保留可读性并防止路径穿越 */
export function sanitizeMessageDirName(messageId: string): string {
  const cleaned = messageId
    .trim()
    .replace(/[\\/<>:"|?*\x00-\x1f]/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')
    .slice(0, 120)
  return cleaned || computeMessageHash(messageId)
}

/** 清洗 Windows 非法文件名并防止路径穿越，保留中文与原扩展名 */
export function sanitizeFileName(rawName: string | undefined, mimeType?: string, fallbackBase = 'attachment'): string {
  const baseInput = (rawName ?? '').trim()
  const baseName = baseInput ? path.basename(baseInput) : ''
  let cleaned = baseName
    .replace(/[\\/<>:"|?*\x00-\x1f]/g, '_')
    .replace(/^\.+/, '')
    .replace(/[. ]+$/, '')

  if (!cleaned) {
    cleaned = fallbackBase
  }

  const ext = path.extname(cleaned)
  if (!ext && mimeType) {
    const normalizedMime = mimeType.split(';')[0]?.trim().toLowerCase() ?? ''
    const mappedExt = MIME_EXT_MAP[normalizedMime]
    if (mappedExt) {
      cleaned += mappedExt
    }
  }
  return cleaned
}

/** 提取文本中的飞书云空间文件链接 token（支持 feishu.cn 与 larksuite.com） */
export function extractDriveFileTokens(text: string): string[] {
  const regex = /https?:\/\/[a-zA-Z0-9.-]*(?:feishu\.cn|larksuite\.com)\/file\/([a-zA-Z0-9_-]+)/g
  const tokens: string[] = []
  const seen = new Set<string>()
  let match: RegExpExecArray | null
  while ((match = regex.exec(text)) !== null) {
    const token = match[1]
    if (token && !seen.has(token)) {
      seen.add(token)
      tokens.push(token)
    }
  }
  return tokens
}

function deduplicateFileName(name: string, used: Set<string>): string {
  if (!used.has(name.toLowerCase())) {
    used.add(name.toLowerCase())
    return name
  }
  const ext = path.extname(name)
  const stem = ext ? name.slice(0, -ext.length) : name
  let idx = 2
  while (used.has(`${stem}_${idx}${ext}`.toLowerCase())) {
    idx += 1
  }
  const candidate = `${stem}_${idx}${ext}`
  used.add(candidate.toLowerCase())
  return candidate
}

function isZipCandidate(safeName: string, mimeType: string): boolean {
  const normalizedMime = mimeType.split(';')[0]?.trim().toLowerCase() ?? ''
  return (
    safeName.toLowerCase().endsWith('.zip') ||
    normalizedMime === 'application/zip' ||
    normalizedMime === 'application/x-zip-compressed'
  )
}

function isSafeZipEntryPath(entryName: string, extractRoot: string): { safe: boolean; reason?: string } {
  if (!entryName || entryName.includes('\0')) {
    return { safe: false, reason: 'invalid_entry_name' }
  }
  if (path.isAbsolute(entryName) || /^[a-zA-Z]:/.test(entryName) || entryName.startsWith('/') || entryName.startsWith('\\')) {
    return { safe: false, reason: 'absolute_path_entry' }
  }
  const normalized = entryName.replace(/\\/g, '/')
  const segments = normalized.split('/')
  if (segments.some((s) => s === '..')) {
    return { safe: false, reason: 'path_traversal' }
  }
  const resolvedRoot = path.resolve(extractRoot)
  const resolvedTarget = path.resolve(resolvedRoot, normalized)
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    return { safe: false, reason: 'path_traversal' }
  }
  return { safe: true }
}

function isEncryptedZipEntry(entry: AdmZip.IZipEntry): boolean {
  const flags = (entry.header as unknown as { flags?: number }).flags ?? 0
  return (flags & 0x1) !== 0
}

/**
 * 独立文件连发聚合缓存：
 * 飞书群聊中文件无法直接带文字/@ 发送，用户连续拖入多个文件后紧接着发一条文字说明时，
 * 自动将同发送者在窗口内未消费的独立附件聚合并下载到同一个 attachfile/<hash>/ 下。
 */
export class BurstAttachmentBuffer {
  private readonly buckets = new Map<string, BufferedMediaItem[]>()

  constructor(private readonly windowMs: number = 5 * 60 * 1000) {}

  private keyOf(chatId: string, threadId: string | undefined, senderId: string): string {
    return `${chatId}::${threadId ?? ''}::${senderId}`
  }

  push(item: BufferedMediaItem): void {
    const key = this.keyOf(item.chatId, item.threadId, item.senderId)
    const now = item.createdAt || Date.now()
    const list = (this.buckets.get(key) ?? []).filter((e) => now - e.createdAt <= this.windowMs)
    if (!list.some((e) => e.messageId === item.messageId)) {
      list.push(item)
    }
    this.buckets.set(key, list)
  }

  drain(chatId: string, threadId: string | undefined, senderId: string, now: number = Date.now()): BufferedMediaItem[] {
    const key = this.keyOf(chatId, threadId, senderId)
    const list = this.buckets.get(key)
    this.buckets.delete(key)
    if (!list) return []
    return list.filter((e) => now - e.createdAt <= this.windowMs)
  }

  peekCount(chatId: string, threadId: string | undefined, senderId: string, now: number = Date.now()): number {
    const key = this.keyOf(chatId, threadId, senderId)
    const list = this.buckets.get(key) ?? []
    return list.filter((e) => now - e.createdAt <= this.windowMs).length
  }

  removeByMessageIds(messageIds: Iterable<string>): void {
    const toRemove = new Set(messageIds)
    if (toRemove.size === 0) return
    for (const [key, list] of this.buckets.entries()) {
      const filtered = list.filter((e) => !toRemove.has(e.messageId))
      if (filtered.length === 0) {
        this.buckets.delete(key)
      } else if (filtered.length !== list.length) {
        this.buckets.set(key, filtered)
      }
    }
  }
}

/**
 * 附件下载屏障、完整性校验、.zip 安全解压/失败回退与 _staging 原子迁入服务。
 */
export interface AttachmentServiceOptions {
  /** 并发下载数。默认 4。 */
  downloadConcurrency?: number
  /** 单个附件下载超时（毫秒）。默认 60000；0 = 不限。 */
  downloadTimeoutMs?: number
}

/** 有界并发 map：保持结果顺序，限制同时在飞的下载数。 */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let cursor = 0
  const workerCount = Math.max(1, Math.min(limit, items.length))
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await fn(items[index]!, index)
    }
  })
  await Promise.all(workers)
  return results
}

/**
 * 给下载加超时。
 *
 * 注意：超时只是让**等待方**失败，底层请求本身无法取消（SDK 无取消入口），
 * 因此超时后仍可能有一小段时间在网络层偷跑；这比整条入站消息永久挂起好。
 */
async function withDownloadTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  item: PendingAttachmentInput,
  index: number,
): Promise<T> {
  if (timeoutMs <= 0) return promise
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `Attachment download timed out after ${timeoutMs}ms (index=${index}, name=${item.originalName ?? 'unknown'})`,
              ),
            ),
          timeoutMs,
        )
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

const ATTACHMENTS_DIR_NAME = 'attachments'
const ATTACHMENTS_INDEX_FILE = 'attachments-index.jsonl'
const DEFAULT_STAGING_MAX_AGE_MS = 24 * 60 * 60 * 1000

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

function findIndexHitByResource(
  entries: readonly AttachmentIndexEntry[],
  item: PendingAttachmentInput,
): AttachmentIndexEntry | undefined {
  if (!item.fileKey) return undefined
  if (item.source === 'drive') {
    return entries.find(
      (e) => !e.parentArchive && e.source === 'drive' && e.fileKey === item.fileKey,
    )
  }
  if (!item.sourceMessageId) return undefined
  return entries.find(
    (e) =>
      !e.parentArchive &&
      e.sourceMessageId === item.sourceMessageId &&
      e.fileKey === item.fileKey,
  )
}

function findIndexHitBySha256(
  entries: readonly AttachmentIndexEntry[],
  sha256: string,
): AttachmentIndexEntry | undefined {
  return entries.find((e) => !e.parentArchive && e.sha256 === sha256)
}

function collectExtractedFromIndex(
  entries: readonly AttachmentIndexEntry[],
  archiveEntry: AttachmentIndexEntry,
): ExtractedZipFileRecord[] {
  const prefix = `${archiveEntry.relativePath}/`
  const children: ExtractedZipFileRecord[] = []
  for (const e of entries) {
    if (!e.parentArchive) continue
    if (e.parentArchive !== archiveEntry.safeName) continue
    if (e.messageId !== archiveEntry.messageId && !e.relativePath.startsWith(prefix)) continue
    const rel = e.relativePath.startsWith(prefix)
      ? e.relativePath.slice(prefix.length)
      : e.safeName
    children.push({
      relativePath: rel,
      absolutePath: e.absolutePath,
      size: e.size,
      sha256: e.sha256,
    })
  }
  return children
}

function toReusedRecord(
  hit: AttachmentIndexEntry,
  item: PendingAttachmentInput,
  entries: readonly AttachmentIndexEntry[],
): AttachmentFileRecord {
  const extractedEntries =
    hit.archiveStatus === 'extracted' ? collectExtractedFromIndex(entries, hit) : undefined
  return {
    originalName: item.originalName ?? hit.originalName,
    safeName: hit.safeName,
    relativePath: hit.relativePath,
    absolutePath: hit.absolutePath,
    size: hit.size,
    mimeType: hit.mimeType,
    sha256: hit.sha256,
    kind: hit.kind,
    source: item.source,
    ...(item.sourceMessageId ? { sourceMessageId: item.sourceMessageId } : {}),
    ...(item.fileKey ? { fileKey: item.fileKey } : {}),
    ...(hit.archiveStatus ? { archiveStatus: hit.archiveStatus } : {}),
    ...(extractedEntries && extractedEntries.length > 0
      ? {
          extractedFiles: extractedEntries.map((c) => c.relativePath),
          extractedEntries,
        }
      : {}),
    reused: true,
    duplicateOf: hit.absolutePath,
  }
}

export class AttachmentService {
  private readonly downloadConcurrency: number
  private readonly downloadTimeoutMs: number

  constructor(private readonly dataDir: string = 'data', options: AttachmentServiceOptions = {}) {
    this.downloadConcurrency = Math.max(1, options.downloadConcurrency ?? DEFAULT_LARK_CONFIG.attachments.downloadConcurrency)
    this.downloadTimeoutMs = Math.max(0, options.downloadTimeoutMs ?? DEFAULT_LARK_CONFIG.attachments.downloadTimeoutMs)
  }

  getTaskAttachmentsRoot(projectId: string, taskId: string): string {
    return path.join(this.dataDir, 'projects', projectId, taskId, ATTACHMENTS_DIR_NAME)
  }

  getStagingAttachmentsRoot(projectId: string): string {
    return path.join(this.dataDir, 'projects', projectId, '_staging', ATTACHMENTS_DIR_NAME)
  }

  getIndexPath(projectId: string, taskId: string): string {
    return path.join(this.getTaskAttachmentsRoot(projectId, taskId), ATTACHMENTS_INDEX_FILE)
  }

  getBundleDir(projectId: string, taskId: string | undefined, messageId: string): string {
    const dirName = sanitizeMessageDirName(messageId)
    return taskId
      ? path.join(this.getTaskAttachmentsRoot(projectId, taskId), dirName)
      : path.join(this.getStagingAttachmentsRoot(projectId), dirName)
  }

  async readTaskIndex(projectId: string, taskId: string): Promise<AttachmentIndexEntry[]> {
    const indexPath = this.getIndexPath(projectId, taskId)
    let raw: string
    try {
      raw = await fs.readFile(indexPath, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw err
    }
    const entries: AttachmentIndexEntry[] = []
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        entries.push(JSON.parse(trimmed) as AttachmentIndexEntry)
      } catch {
        // 忽略损坏行，不阻塞后续下载
      }
    }
    return entries
  }

  private async appendTaskIndex(
    projectId: string,
    taskId: string,
    entries: readonly AttachmentIndexEntry[],
  ): Promise<void> {
    if (entries.length === 0) return
    const indexPath = this.getIndexPath(projectId, taskId)
    await fs.mkdir(path.dirname(indexPath), { recursive: true })
    const payload = entries.map((e) => JSON.stringify(e)).join('\n') + '\n'
    await fs.appendFile(indexPath, payload, 'utf8')
  }

  /**
   * 清理所有项目下 `_staging/attachments/`（含旧 `_staging/attachfile/`）超过 maxAgeMs 的孤儿目录。
   */
  async sweepStaleStaging(
    maxAgeMs: number = DEFAULT_STAGING_MAX_AGE_MS,
    now: number = Date.now(),
  ): Promise<number> {
    const projectsRoot = path.join(this.dataDir, 'projects')
    let projectDirs: string[]
    try {
      projectDirs = await fs.readdir(projectsRoot)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0
      throw err
    }
    let removed = 0
    for (const projectId of projectDirs) {
      for (const sub of [ATTACHMENTS_DIR_NAME, 'attachfile']) {
        const stagingRoot = path.join(projectsRoot, projectId, '_staging', sub)
        let children: string[]
        try {
          children = await fs.readdir(stagingRoot)
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw err
        }
        for (const child of children) {
          const full = path.join(stagingRoot, child)
          try {
            const stat = await fs.stat(full)
            if (now - stat.mtimeMs > maxAgeMs) {
              await fs.rm(full, { recursive: true, force: true })
              removed += 1
            }
          } catch {
            // 忽略并发删除或无权访问
          }
        }
      }
    }
    return removed
  }

  /**
   * 批量下载并原子落盘一条入站消息的全部附件：
   * 1. 若属于已有任务，先查 `<taskId>/attachments/attachments-index.jsonl`：
   *    命中 `(sourceMessageId, fileKey)`（或 `drive:fileKey`）且文件仍在磁盘，直接复用跳过下载。
   * 2. 未命中项并发下载并做完整性校验；下载后按 `sha256` 做同任务内容去重。
   * 3. 对 `.zip` 先校验路径安全与是否加密；可安全解压则解压到子目录，并将解压出的每个文件分别入账；
   *    否则清理半解压结果并原样保留 `.zip`（标记 fallback_raw）。
   * 4. 写入 `manifest.json` 并原子 rename 到 `attachments/<message-id>/`，追加索引到 `attachments-index.jsonl`。
   */
  async processAttachments(params: {
    projectId: string
    taskId?: string
    messageId: string
    items: PendingAttachmentInput[]
  }): Promise<AttachmentBundleManifest> {
    const { projectId, taskId, messageId, items } = params
    const hash = computeMessageHash(messageId)
    const dirName = sanitizeMessageDirName(messageId)
    const targetDir = this.getBundleDir(projectId, taskId, messageId)
    const tmpDir = `${targetDir}.${process.pid}.${Date.now()}.tmp`

    const existingIndex = taskId ? await this.readTaskIndex(projectId, taskId) : []
    const workingIndex = [...existingIndex]
    const newIndexEntries: AttachmentIndexEntry[] = []

    // 阶段 0：下载前按 (sourceMessageId, fileKey) 查同任务台账，命中且文件完好直接跳过下载
    const preResolved = new Map<number, AttachmentFileRecord>()
    const toDownloadIndices: number[] = []
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      if (!item) continue
      if (taskId) {
        const hit = findIndexHitByResource(workingIndex, item)
        if (hit && (await pathExists(hit.absolutePath))) {
          preResolved.set(i, toReusedRecord(hit, item, workingIndex))
          continue
        }
      }
      toDownloadIndices.push(i)
    }

    const usedNames = new Set<string>(['manifest.json'])
    const records: AttachmentFileRecord[] = new Array(items.length)
    let hasNewDiskFiles = false
    const now = Date.now()

    if (toDownloadIndices.length > 0) {
      await fs.mkdir(tmpDir, { recursive: true })
    }

    try {
      // 阶段 1：仅并发下载未命中去重的附件 + 完整性校验
      const downloadedMap = new Map<number, { item: PendingAttachmentInput; downloaded: DownloadedAttachmentData }>()
      if (toDownloadIndices.length > 0) {
        const results = await mapWithConcurrency(
          toDownloadIndices,
          this.downloadConcurrency,
          async (origIndex) => {
            const item = items[origIndex]!
            const downloaded = await withDownloadTimeout(
              item.download(),
              this.downloadTimeoutMs,
              item,
              origIndex,
            )
            const buffer = downloaded.buffer

            if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
              throw new Error(
                `Downloaded attachment is empty (index=${origIndex}, name=${item.originalName ?? 'unknown'})`,
              )
            }
            if (
              downloaded.expectedSize !== undefined &&
              downloaded.expectedSize > 0 &&
              buffer.length !== downloaded.expectedSize
            ) {
              throw new Error(
                `Attachment size mismatch for ${item.originalName ?? 'unknown'}: expected ${downloaded.expectedSize}, got ${buffer.length}`,
              )
            }
            return { origIndex, item, downloaded }
          },
        )
        for (const r of results) {
          downloadedMap.set(r.origIndex, { item: r.item, downloaded: r.downloaded })
        }
      }

      // 阶段 2：按原顺序落盘 / 解压 / sha256 去重 / 记账
      for (let i = 0; i < items.length; i++) {
        const reused = preResolved.get(i)
        if (reused) {
          records[i] = reused
          continue
        }

        const entry = downloadedMap.get(i)
        if (!entry) continue
        const { item, downloaded } = entry
        const buffer = downloaded.buffer
        const effectiveMime = downloaded.contentType ?? item.mimeType ?? 'application/octet-stream'
        const originalName = item.originalName ?? downloaded.fileName ?? `${item.kind}_${i + 1}`
        const sha256 = crypto.createHash('sha256').update(buffer).digest('hex')

        // 同任务按 sha256 内容去重：已有相同内容且文件完好则不重复落盘
        if (taskId) {
          const shaHit = findIndexHitBySha256(workingIndex, sha256)
          if (shaHit && (await pathExists(shaHit.absolutePath))) {
            const dupRecord = toReusedRecord(shaHit, item, workingIndex)
            records[i] = dupRecord
            // 记录当前 (sourceMessageId, fileKey) 映射到同一落盘路径，下次可在下载前直接命中
            if (item.fileKey) {
              const aliasEntry: AttachmentIndexEntry = {
                messageId,
                ...(item.sourceMessageId ? { sourceMessageId: item.sourceMessageId } : {}),
                fileKey: item.fileKey,
                source: item.source,
                kind: shaHit.kind,
                originalName,
                safeName: shaHit.safeName,
                relativePath: shaHit.relativePath,
                absolutePath: shaHit.absolutePath,
                size: shaHit.size,
                mimeType: shaHit.mimeType,
                sha256,
                createdAt: now,
                ...(shaHit.archiveStatus ? { archiveStatus: shaHit.archiveStatus } : {}),
                duplicateOf: shaHit.absolutePath,
              }
              newIndexEntries.push(aliasEntry)
              workingIndex.push(aliasEntry)
            }
            continue
          }
        }

        const safeBase = sanitizeFileName(originalName, effectiveMime, `${item.kind}_${i + 1}`)
        const safeName = deduplicateFileName(safeBase, usedNames)

        if (isZipCandidate(safeName, effectiveMime)) {
          const extractDirName = deduplicateFileName(
            safeName.replace(/\.zip$/i, '') || `archive_${i + 1}`,
            usedNames,
          )
          const tmpExtractDir = path.join(tmpDir, extractDirName)
          const finalExtractDir = path.join(targetDir, extractDirName)
          const extractResult = await this.tryExtractZipSafely(buffer, tmpExtractDir, finalExtractDir)

          if (extractResult.ok) {
            hasNewDiskFiles = true
            const record: AttachmentFileRecord = {
              originalName,
              safeName,
              relativePath: extractDirName,
              absolutePath: finalExtractDir,
              size: buffer.length,
              mimeType: effectiveMime,
              sha256,
              kind: item.kind,
              source: item.source,
              ...(item.sourceMessageId ? { sourceMessageId: item.sourceMessageId } : {}),
              ...(item.fileKey ? { fileKey: item.fileKey } : {}),
              archiveStatus: 'extracted',
              extractedFiles: extractResult.extractedEntries.map((e) => e.relativePath),
              extractedEntries: extractResult.extractedEntries,
            }
            records[i] = record

            const archiveRel = path.posix.join(dirName, extractDirName)
            const archiveIndexEntry: AttachmentIndexEntry = {
              messageId,
              ...(item.sourceMessageId ? { sourceMessageId: item.sourceMessageId } : {}),
              ...(item.fileKey ? { fileKey: item.fileKey } : {}),
              source: item.source,
              kind: item.kind,
              originalName,
              safeName,
              relativePath: archiveRel,
              absolutePath: finalExtractDir,
              size: buffer.length,
              mimeType: effectiveMime,
              sha256,
              createdAt: now,
              archiveStatus: 'extracted',
            }
            newIndexEntries.push(archiveIndexEntry)
            workingIndex.push(archiveIndexEntry)

            // 解压出的每个文件分别入账 attachments-index.jsonl
            for (const sub of extractResult.extractedEntries) {
              const subIndexEntry: AttachmentIndexEntry = {
                messageId,
                ...(item.sourceMessageId ? { sourceMessageId: item.sourceMessageId } : {}),
                source: item.source,
                kind: 'file',
                originalName: sub.relativePath,
                safeName: path.posix.basename(sub.relativePath),
                relativePath: path.posix.join(archiveRel, sub.relativePath),
                absolutePath: sub.absolutePath,
                size: sub.size,
                mimeType: 'application/octet-stream',
                sha256: sub.sha256,
                createdAt: now,
                parentArchive: safeName,
              }
              newIndexEntries.push(subIndexEntry)
              workingIndex.push(subIndexEntry)
            }
          } else {
            // 解压失败/加密/越界：清理临时解压目录，回退原样保存 .zip
            await fs.rm(tmpExtractDir, { recursive: true, force: true })
            const tmpRawPath = path.join(tmpDir, safeName)
            await fs.writeFile(tmpRawPath, buffer)
            hasNewDiskFiles = true
            const finalRawPath = path.join(targetDir, safeName)
            records[i] = {
              originalName,
              safeName,
              relativePath: safeName,
              absolutePath: finalRawPath,
              size: buffer.length,
              mimeType: effectiveMime,
              sha256,
              kind: item.kind,
              source: item.source,
              ...(item.sourceMessageId ? { sourceMessageId: item.sourceMessageId } : {}),
              ...(item.fileKey ? { fileKey: item.fileKey } : {}),
              archiveStatus: 'fallback_raw',
              fallbackReason: extractResult.reason,
            }
            const idxEntry: AttachmentIndexEntry = {
              messageId,
              ...(item.sourceMessageId ? { sourceMessageId: item.sourceMessageId } : {}),
              ...(item.fileKey ? { fileKey: item.fileKey } : {}),
              source: item.source,
              kind: item.kind,
              originalName,
              safeName,
              relativePath: path.posix.join(dirName, safeName),
              absolutePath: finalRawPath,
              size: buffer.length,
              mimeType: effectiveMime,
              sha256,
              createdAt: now,
              archiveStatus: 'fallback_raw',
            }
            newIndexEntries.push(idxEntry)
            workingIndex.push(idxEntry)
          }
        } else {
          const tmpFilePath = path.join(tmpDir, safeName)
          await fs.writeFile(tmpFilePath, buffer)
          hasNewDiskFiles = true
          const finalFilePath = path.join(targetDir, safeName)
          records[i] = {
            originalName,
            safeName,
            relativePath: safeName,
            absolutePath: finalFilePath,
            size: buffer.length,
            mimeType: effectiveMime,
            sha256,
            kind: item.kind,
            source: item.source,
            ...(item.sourceMessageId ? { sourceMessageId: item.sourceMessageId } : {}),
            ...(item.fileKey ? { fileKey: item.fileKey } : {}),
          }
          const idxEntry: AttachmentIndexEntry = {
            messageId,
            ...(item.sourceMessageId ? { sourceMessageId: item.sourceMessageId } : {}),
            ...(item.fileKey ? { fileKey: item.fileKey } : {}),
            source: item.source,
            kind: item.kind,
            originalName,
            safeName,
            relativePath: path.posix.join(dirName, safeName),
            absolutePath: finalFilePath,
            size: buffer.length,
            mimeType: effectiveMime,
            sha256,
            createdAt: now,
          }
          newIndexEntries.push(idxEntry)
          workingIndex.push(idxEntry)
        }
      }

      const finalRecords = records.filter((r): r is AttachmentFileRecord => Boolean(r))
      const manifest: AttachmentBundleManifest = {
        hash,
        messageId,
        projectId,
        ...(taskId ? { taskId } : {}),
        staged: !taskId,
        dirPath: targetDir,
        status: 'ready',
        createdAt: now,
        files: finalRecords,
      }

      if (hasNewDiskFiles) {
        await fs.writeFile(path.join(tmpDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
        await fs.mkdir(path.dirname(targetDir), { recursive: true })
        await fs.rm(targetDir, { recursive: true, force: true })
        await fs.rename(tmpDir, targetDir)
      } else if (toDownloadIndices.length > 0) {
        await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
      }

      if (taskId && newIndexEntries.length > 0) {
        await this.appendTaskIndex(projectId, taskId, newIndexEntries)
      }

      return manifest
    } catch (err) {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
      throw err
    }
  }

  /** 单文件便捷入口（便于单测与局部调用） */
  async processAttachment(
    projectId: string,
    taskId: string | undefined,
    messageId: string,
    originalName: string,
    mimeType: string,
    buffer: Buffer,
    source: AttachmentSource = 'direct',
    fileKey?: string,
  ): Promise<AttachmentBundleManifest> {
    const kind: 'image' | 'file' | 'audio' | 'video' = mimeType.startsWith('image/')
      ? 'image'
      : mimeType.startsWith('video/')
        ? 'video'
        : mimeType.startsWith('audio/')
          ? 'audio'
          : 'file'
    return this.processAttachments({
      projectId,
      taskId,
      messageId,
      items: [
        {
          originalName,
          mimeType,
          kind,
          source,
          sourceMessageId: messageId,
          ...(fileKey ? { fileKey } : {}),
          download: async () => ({ buffer, contentType: mimeType }),
        },
      ],
    })
  }

  /**
   * 定位暂存目录：优先按 messageId 清洗名查找，兼容旧调用方传入 12 位 hash。
   */
  private async resolveStagingDir(projectId: string, messageIdOrHash: string): Promise<string | undefined> {
    const direct = this.getBundleDir(projectId, undefined, messageIdOrHash)
    if (await pathExists(direct)) return direct

    const stagingRoot = this.getStagingAttachmentsRoot(projectId)
    let dirs: string[]
    try {
      dirs = await fs.readdir(stagingRoot)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw err
    }
    for (const d of dirs) {
      const mPath = path.join(stagingRoot, d, 'manifest.json')
      try {
        const parsed = JSON.parse(await fs.readFile(mPath, 'utf8')) as AttachmentBundleManifest
        if (parsed.hash === messageIdOrHash || parsed.messageId === messageIdOrHash) {
          return path.join(stagingRoot, d)
        }
      } catch {
        // 忽略无效目录
      }
    }
    return undefined
  }

  /**
   * 将暂存于 `data/projects/<projectId>/_staging/attachments/<message-id>/` 的附件目录
   * 原子迁入 `data/projects/<projectId>/<taskId>/attachments/<message-id>/`，
   * 对照目标任务台账去重并追加索引到 `attachments-index.jsonl`。
   */
  async promoteAttachmentsToTask(
    projectId: string,
    taskId: string,
    messageIdOrHash: string,
  ): Promise<AttachmentBundleManifest | undefined> {
    const stagingDir = await this.resolveStagingDir(projectId, messageIdOrHash)
    if (!stagingDir) return undefined

    const stagingManifestPath = path.join(stagingDir, 'manifest.json')
    const raw = await fs.readFile(stagingManifestPath, 'utf8')
    const manifest = JSON.parse(raw) as AttachmentBundleManifest

    const dirName = sanitizeMessageDirName(manifest.messageId)
    const targetDir = this.getBundleDir(projectId, taskId, manifest.messageId)
    const existingIndex = await this.readTaskIndex(projectId, taskId)
    const workingIndex = [...existingIndex]
    const newIndexEntries: AttachmentIndexEntry[] = []
    const now = Date.now()

    let keptAnyInBundle = false
    const updatedFiles: AttachmentFileRecord[] = []

    for (const file of manifest.files) {
      const hitByRes = findIndexHitByResource(workingIndex, {
        kind: file.kind,
        source: file.source,
        sourceMessageId: file.sourceMessageId,
        fileKey: file.fileKey,
        download: async () => {
          throw new Error('unreachable')
        },
      })
      const hit =
        (hitByRes && (await pathExists(hitByRes.absolutePath)) ? hitByRes : undefined) ??
        (() => {
          const h = findIndexHitBySha256(workingIndex, file.sha256)
          return h
        })()

      if (hit && (await pathExists(hit.absolutePath))) {
        // 目标任务已有相同文件：删除暂存副本，复用目标路径
        const stagedItemPath = path.join(stagingDir, file.relativePath)
        await fs.rm(stagedItemPath, { recursive: true, force: true }).catch(() => {})
        const extractedEntries =
          hit.archiveStatus === 'extracted' ? collectExtractedFromIndex(workingIndex, hit) : undefined
        updatedFiles.push({
          ...file,
          safeName: hit.safeName,
          relativePath: hit.relativePath,
          absolutePath: hit.absolutePath,
          ...(extractedEntries && extractedEntries.length > 0
            ? {
                extractedFiles: extractedEntries.map((c) => c.relativePath),
                extractedEntries,
              }
            : {}),
          reused: true,
          duplicateOf: hit.absolutePath,
        })
        if (file.fileKey && !hitByRes) {
          const alias: AttachmentIndexEntry = {
            messageId: manifest.messageId,
            ...(file.sourceMessageId ? { sourceMessageId: file.sourceMessageId } : {}),
            fileKey: file.fileKey,
            source: file.source,
            kind: hit.kind,
            originalName: file.originalName,
            safeName: hit.safeName,
            relativePath: hit.relativePath,
            absolutePath: hit.absolutePath,
            size: hit.size,
            mimeType: hit.mimeType,
            sha256: file.sha256,
            createdAt: now,
            ...(hit.archiveStatus ? { archiveStatus: hit.archiveStatus } : {}),
            duplicateOf: hit.absolutePath,
          }
          newIndexEntries.push(alias)
          workingIndex.push(alias)
        }
        continue
      }

      keptAnyInBundle = true
      const newAbsPath = path.join(targetDir, file.relativePath)
      const updatedExtracted = file.extractedEntries?.map((sub) => ({
        ...sub,
        absolutePath: path.resolve(newAbsPath, sub.relativePath),
      }))
      const updated: AttachmentFileRecord = {
        ...file,
        absolutePath: newAbsPath,
        ...(updatedExtracted ? { extractedEntries: updatedExtracted } : {}),
      }
      updatedFiles.push(updated)

      const baseRel = path.posix.join(dirName, file.relativePath)
      const mainEntry: AttachmentIndexEntry = {
        messageId: manifest.messageId,
        ...(file.sourceMessageId ? { sourceMessageId: file.sourceMessageId } : {}),
        ...(file.fileKey ? { fileKey: file.fileKey } : {}),
        source: file.source,
        kind: file.kind,
        originalName: file.originalName,
        safeName: file.safeName,
        relativePath: baseRel,
        absolutePath: newAbsPath,
        size: file.size,
        mimeType: file.mimeType,
        sha256: file.sha256,
        createdAt: now,
        ...(file.archiveStatus ? { archiveStatus: file.archiveStatus } : {}),
      }
      newIndexEntries.push(mainEntry)
      workingIndex.push(mainEntry)

      if (updatedExtracted) {
        for (const sub of updatedExtracted) {
          const subEntry: AttachmentIndexEntry = {
            messageId: manifest.messageId,
            ...(file.sourceMessageId ? { sourceMessageId: file.sourceMessageId } : {}),
            source: file.source,
            kind: 'file',
            originalName: sub.relativePath,
            safeName: path.posix.basename(sub.relativePath),
            relativePath: path.posix.join(baseRel, sub.relativePath),
            absolutePath: sub.absolutePath,
            size: sub.size,
            mimeType: 'application/octet-stream',
            sha256: sub.sha256,
            createdAt: now,
            parentArchive: file.safeName,
          }
          newIndexEntries.push(subEntry)
          workingIndex.push(subEntry)
        }
      }
    }

    manifest.taskId = taskId
    manifest.staged = false
    manifest.dirPath = targetDir
    manifest.files = updatedFiles

    if (keptAnyInBundle) {
      await fs.mkdir(path.dirname(targetDir), { recursive: true })
      await fs.rm(targetDir, { recursive: true, force: true })
      await fs.rename(stagingDir, targetDir)

      const manifestPath = path.join(targetDir, 'manifest.json')
      const tmpManifest = `${manifestPath}.${process.pid}.${Date.now()}.tmp`
      await fs.writeFile(tmpManifest, JSON.stringify(manifest, null, 2), 'utf8')
      await fs.rename(tmpManifest, manifestPath)
    } else {
      await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {})
    }

    if (newIndexEntries.length > 0) {
      await this.appendTaskIndex(projectId, taskId, newIndexEntries)
    }

    return manifest
  }

  private async tryExtractZipSafely(
    buffer: Buffer,
    extractRoot: string,
    finalExtractRoot: string,
  ): Promise<{ ok: true; extractedEntries: ExtractedZipFileRecord[] } | { ok: false; reason: string }> {
    let zip: AdmZip
    try {
      zip = new AdmZip(buffer)
    } catch (err) {
      return { ok: false, reason: `invalid_zip: ${err instanceof Error ? err.message : String(err)}` }
    }

    let entries: AdmZip.IZipEntry[]
    try {
      entries = zip.getEntries()
    } catch (err) {
      return { ok: false, reason: `corrupted_zip: ${err instanceof Error ? err.message : String(err)}` }
    }

    if (entries.length === 0) {
      return { ok: false, reason: 'empty_zip' }
    }

    for (const entry of entries) {
      if (isEncryptedZipEntry(entry)) {
        return { ok: false, reason: 'encrypted_zip' }
      }
      const check = isSafeZipEntryPath(entry.entryName, extractRoot)
      if (!check.safe) {
        return { ok: false, reason: check.reason ?? 'unsafe_path' }
      }
    }

    await fs.mkdir(extractRoot, { recursive: true })
    const extractedEntries: ExtractedZipFileRecord[] = []

    try {
      for (const entry of entries) {
        const normalized = entry.entryName.replace(/\\/g, '/')
        const outPath = path.resolve(extractRoot, normalized)
        if (entry.isDirectory) {
          await fs.mkdir(outPath, { recursive: true })
          continue
        }
        const data = entry.getData()
        await fs.mkdir(path.dirname(outPath), { recursive: true })
        await fs.writeFile(outPath, data)
        extractedEntries.push({
          relativePath: normalized,
          absolutePath: path.resolve(finalExtractRoot, normalized),
          size: data.length,
          sha256: crypto.createHash('sha256').update(data).digest('hex'),
        })
      }
    } catch (err) {
      return { ok: false, reason: `extract_failed: ${err instanceof Error ? err.message : String(err)}` }
    }

    return { ok: true, extractedEntries }
  }
}
