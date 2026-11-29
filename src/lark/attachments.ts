import { promises as fs } from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import AdmZip from 'adm-zip'
import { DEFAULT_LARK_CONFIG } from '../config/defaults.js'
import type {
  AttachmentBundleManifest,
  AttachmentFileRecord,
  AttachmentSource,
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

/** 根据平台消息 ID 生成 12 位十六进制短哈希（类似 git commit hash），重试幂等 */
export function computeMessageHash(messageId: string): string {
  return crypto.createHash('sha256').update(messageId).digest('hex').slice(0, 12)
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

export class AttachmentService {
  private readonly downloadConcurrency: number
  private readonly downloadTimeoutMs: number

  constructor(private readonly dataDir: string = 'data', options: AttachmentServiceOptions = {}) {
    this.downloadConcurrency = Math.max(1, options.downloadConcurrency ?? DEFAULT_LARK_CONFIG.attachments.downloadConcurrency)
    this.downloadTimeoutMs = Math.max(0, options.downloadTimeoutMs ?? DEFAULT_LARK_CONFIG.attachments.downloadTimeoutMs)
  }

  getBundleDir(projectId: string, taskId: string | undefined, hash: string): string {
    return taskId
      ? path.join(this.dataDir, 'projects', projectId, taskId, 'attachfile', hash)
      : path.join(this.dataDir, 'projects', projectId, '_staging', 'attachfile', hash)
  }

  /**
   * 批量下载并原子落盘一条入站消息的全部附件：
   * 1. 先全部下载到 `<targetDir>.tmp/`；任一下载失败或字节校验失败直接清理 `.tmp/` 并抛错，绝不留残缺目录。
   * 2. 对 `.zip` 先校验路径安全与是否加密；可安全解压则解压到子目录，否则清理半解压结果并原样保留 `.zip`（标记 fallback_raw）。
   * 3. 写入 `manifest.json`（status: 'ready'），再原子 rename 到最终目录。
   */
  async processAttachments(params: {
    projectId: string
    taskId?: string
    messageId: string
    items: PendingAttachmentInput[]
  }): Promise<AttachmentBundleManifest> {
    const { projectId, taskId, messageId, items } = params
    const hash = computeMessageHash(messageId)
    const targetDir = this.getBundleDir(projectId, taskId, hash)
    const tmpDir = `${targetDir}.${process.pid}.${Date.now()}.tmp`

    await fs.mkdir(tmpDir, { recursive: true })
    const usedNames = new Set<string>(['manifest.json'])
    const records: AttachmentFileRecord[] = []

    try {
      // 阶段 1：并发下载 + 完整性校验。网络 I/O 并行，命名与落盘仍在阶段 2 顺序进行以保证确定性。
      const downloads = await mapWithConcurrency(
        items,
        this.downloadConcurrency,
        async (item, i) => {
          if (!item) return undefined
          const downloaded = await withDownloadTimeout(
            item.download(),
            this.downloadTimeoutMs,
            item,
            i,
          )
          const buffer = downloaded.buffer

          if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
            throw new Error(
              `Downloaded attachment is empty (index=${i}, name=${item.originalName ?? 'unknown'})`,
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
          return { item, downloaded }
        },
      )

      // 阶段 2：按原顺序落盘 / 解压 / 记账
      for (let i = 0; i < downloads.length; i++) {
        const entry = downloads[i]
        if (!entry) continue
        const { item, downloaded } = entry
        const buffer = downloaded.buffer

        const effectiveMime = downloaded.contentType ?? item.mimeType ?? 'application/octet-stream'
        const originalName = item.originalName ?? downloaded.fileName ?? `${item.kind}_${i + 1}`
        const safeBase = sanitizeFileName(originalName, effectiveMime, `${item.kind}_${i + 1}`)
        const safeName = deduplicateFileName(safeBase, usedNames)
        const sha256 = crypto.createHash('sha256').update(buffer).digest('hex')

        if (isZipCandidate(safeName, effectiveMime)) {
          const extractDirName = deduplicateFileName(
            safeName.replace(/\.zip$/i, '') || `archive_${i + 1}`,
            usedNames,
          )
          const tmpExtractDir = path.join(tmpDir, extractDirName)
          const extractResult = await this.tryExtractZipSafely(buffer, tmpExtractDir)

          if (extractResult.ok) {
            records.push({
              originalName,
              safeName,
              relativePath: extractDirName,
              absolutePath: path.join(targetDir, extractDirName),
              size: buffer.length,
              mimeType: effectiveMime,
              sha256,
              kind: item.kind,
              source: item.source,
              ...(item.sourceMessageId ? { sourceMessageId: item.sourceMessageId } : {}),
              archiveStatus: 'extracted',
              extractedFiles: extractResult.extractedFiles,
            })
          } else {
            // 解压失败/加密/越界：清理临时解压目录，回退原样保存 .zip
            await fs.rm(tmpExtractDir, { recursive: true, force: true })
            const tmpRawPath = path.join(tmpDir, safeName)
            await fs.writeFile(tmpRawPath, buffer)
            records.push({
              originalName,
              safeName,
              relativePath: safeName,
              absolutePath: path.join(targetDir, safeName),
              size: buffer.length,
              mimeType: effectiveMime,
              sha256,
              kind: item.kind,
              source: item.source,
              ...(item.sourceMessageId ? { sourceMessageId: item.sourceMessageId } : {}),
              archiveStatus: 'fallback_raw',
              fallbackReason: extractResult.reason,
            })
          }
        } else {
          const tmpFilePath = path.join(tmpDir, safeName)
          await fs.writeFile(tmpFilePath, buffer)
          records.push({
            originalName,
            safeName,
            relativePath: safeName,
            absolutePath: path.join(targetDir, safeName),
            size: buffer.length,
            mimeType: effectiveMime,
            sha256,
            kind: item.kind,
            source: item.source,
            ...(item.sourceMessageId ? { sourceMessageId: item.sourceMessageId } : {}),
          })
        }
      }

      const manifest: AttachmentBundleManifest = {
        hash,
        messageId,
        projectId,
        ...(taskId ? { taskId } : {}),
        staged: !taskId,
        dirPath: targetDir,
        status: 'ready',
        createdAt: Date.now(),
        files: records,
      }

      await fs.writeFile(path.join(tmpDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
      await fs.mkdir(path.dirname(targetDir), { recursive: true })
      await fs.rm(targetDir, { recursive: true, force: true })
      await fs.rename(tmpDir, targetDir)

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
          download: async () => ({ buffer, contentType: mimeType }),
        },
      ],
    })
  }

  /**
   * 将暂存于 `data/projects/<projectId>/_staging/attachfile/<hash>/` 的附件目录
   * 原子迁入 `data/projects/<projectId>/<taskId>/attachfile/<hash>/` 并刷新 manifest.json 路径。
   */
  async promoteAttachmentsToTask(
    projectId: string,
    taskId: string,
    hash: string,
  ): Promise<AttachmentBundleManifest | undefined> {
    const stagingDir = this.getBundleDir(projectId, undefined, hash)
    const targetDir = this.getBundleDir(projectId, taskId, hash)

    try {
      await fs.access(stagingDir)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined
      }
      throw err
    }

    await fs.mkdir(path.dirname(targetDir), { recursive: true })
    await fs.rm(targetDir, { recursive: true, force: true })
    await fs.rename(stagingDir, targetDir)

    const manifestPath = path.join(targetDir, 'manifest.json')
    const raw = await fs.readFile(manifestPath, 'utf8')
    const manifest = JSON.parse(raw) as AttachmentBundleManifest

    manifest.taskId = taskId
    manifest.staged = false
    manifest.dirPath = targetDir
    for (const file of manifest.files) {
      file.absolutePath = path.join(targetDir, file.relativePath)
    }

    const tmpManifest = `${manifestPath}.${process.pid}.${Date.now()}.tmp`
    await fs.writeFile(tmpManifest, JSON.stringify(manifest, null, 2), 'utf8')
    await fs.rename(tmpManifest, manifestPath)
    return manifest
  }

  private async tryExtractZipSafely(
    buffer: Buffer,
    extractRoot: string,
  ): Promise<{ ok: true; extractedFiles: string[] } | { ok: false; reason: string }> {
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
    const extractedFiles: string[] = []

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
        extractedFiles.push(normalized)
      }
    } catch (err) {
      return { ok: false, reason: `extract_failed: ${err instanceof Error ? err.message : String(err)}` }
    }

    return { ok: true, extractedFiles }
  }
}
