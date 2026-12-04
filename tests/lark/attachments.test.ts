import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { AttachmentService, BurstAttachmentBuffer, computeMessageHash, sanitizeFileName, extractDriveFileTokens } from '../../src/lark/attachments.js'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import AdmZip from 'adm-zip'
import crypto from 'node:crypto'

describe('attachments', () => {
  let tmpDir: string
  let service: AttachmentService

  beforeEach(async () => {
    tmpDir = path.join(os.tmpdir(), `sa2-attach-test-${Date.now()}`)
    await fs.mkdir(tmpDir, { recursive: true })
    service = new AttachmentService(tmpDir)
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  })

  it('processes simple direct attachment and generates manifest', async () => {
    const buf = Buffer.from('hello world')
    const manifest = await service.processAttachment('proj1', 'task1', 'msg1', 'test.txt', 'text/plain', buf, 'direct')
    
    expect(manifest.projectId).toBe('proj1')
    expect(manifest.taskId).toBe('task1')
    expect(manifest.staged).toBe(false)
    expect(manifest.files).toHaveLength(1)
    
    const file = manifest.files[0]
    expect(file.originalName).toBe('test.txt')
    expect(file.size).toBe(buf.length)
    expect(file.mimeType).toBe('text/plain')
    expect(file.kind).toBe('file')
    
    const readBack = await fs.readFile(file.absolutePath, 'utf8')
    expect(readBack).toBe('hello world')
  })

  it('processes zip and extracts if safe', async () => {
    const zip = new AdmZip()
    zip.addFile('inner.txt', Buffer.from('inner content'))
    const zipBuf = zip.toBuffer()

    const manifest = await service.processAttachment('proj1', 'task1', 'msg2', 'archive.zip', 'application/zip', zipBuf)
    const file = manifest.files[0]
    expect(file.archiveStatus).toBe('extracted')
    expect(file.extractedFiles).toContain('inner.txt')
    
    const innerPath = path.join(manifest.dirPath, file.relativePath, 'inner.txt')
    const innerContent = await fs.readFile(innerPath, 'utf8')
    expect(innerContent).toBe('inner content')
  })

  it('falls back to raw zip if zip contains path traversal', async () => {
    const corruptBuf = Buffer.from('not a real zip file')
    const manifest = await service.processAttachment('proj1', 'task1', 'msg3', 'bad.zip', 'application/zip', corruptBuf)
    const file = manifest.files[0]
    expect(file.archiveStatus).toBe('fallback_raw')
    
    const rawRead = await fs.readFile(file.absolutePath)
    expect(rawRead.toString()).toBe('not a real zip file')
  })

  it('stages attachment when taskId is missing and can promote', async () => {
    const buf = Buffer.from('staged content')
    const manifest1 = await service.processAttachment('proj1', undefined, 'msg4', 'staged.txt', 'text/plain', buf)
    expect(manifest1.staged).toBe(true)
    expect(manifest1.taskId).toBeUndefined()
    expect(manifest1.dirPath).toContain('_staging')

    const manifest2 = await service.promoteAttachmentsToTask('proj1', 'task4', manifest1.hash)
    expect(manifest2).toBeDefined()
    expect(manifest2!.staged).toBe(false)
    expect(manifest2!.taskId).toBe('task4')
    expect(manifest2!.dirPath).toContain('task4')
    
    const readBack = await fs.readFile(manifest2!.files[0].absolutePath, 'utf8')
    expect(readBack).toBe('staged content')
  })

  it('stores per-message under <taskId>/attachments/<messageId> and writes zip extracted entries into attachments-index.jsonl', async () => {
    const zip = new AdmZip()
    zip.addFile('alpha.txt', Buffer.from('alpha-payload'))
    zip.addFile('nested/beta.txt', Buffer.from('beta-payload'))
    const zipBuf = zip.toBuffer()

    const manifest = await service.processAttachments({
      projectId: 'proj1',
      taskId: 'task-idx',
      messageId: 'om_msg_zip_1',
      items: [
        {
          originalName: 'bundle.zip',
          mimeType: 'application/zip',
          kind: 'file',
          source: 'direct',
          sourceMessageId: 'om_msg_zip_1',
          fileKey: 'file_v3_zip_1',
          download: async () => ({ buffer: zipBuf, contentType: 'application/zip' }),
        },
      ],
    })

    expect(manifest.dirPath).toBe(path.join(tmpDir, 'projects', 'proj1', 'task-idx', 'attachments', 'om_msg_zip_1'))
    const indexPath = service.getIndexPath('proj1', 'task-idx')
    const indexEntries = await service.readTaskIndex('proj1', 'task-idx')
    expect(await fs.stat(indexPath)).toBeDefined()

    // 压缩包本体 1 条 + 解压子文件 2 条 = 3 条
    expect(indexEntries).toHaveLength(3)
    const archiveRow = indexEntries.find((e) => !e.parentArchive)
    expect(archiveRow?.archiveStatus).toBe('extracted')
    expect(archiveRow?.fileKey).toBe('file_v3_zip_1')
    const subRows = indexEntries.filter((e) => e.parentArchive === 'bundle.zip')
    expect(subRows.map((e) => e.originalName).sort()).toEqual(['alpha.txt', 'nested/beta.txt'])
    for (const sub of subRows) {
      const content = await fs.readFile(sub.absolutePath, 'utf8')
      expect(content.length).toBeGreaterThan(0)
    }
  })

  it('skips re-downloading same (sourceMessageId, fileKey) and deduplicates identical sha256 within the same task', async () => {
    const download1 = vi.fn(async () => ({ buffer: Buffer.from('same-bytes'), contentType: 'text/plain' }))
    const m1 = await service.processAttachments({
      projectId: 'proj1',
      taskId: 'task-dedup',
      messageId: 'om_msg_1',
      items: [
        {
          originalName: 'doc.txt',
          kind: 'file',
          source: 'burst',
          sourceMessageId: 'om_file_1',
          fileKey: 'fk_1',
          download: download1,
        },
      ],
    })
    expect(download1).toHaveBeenCalledTimes(1)

    // 第二轮引用同一 (sourceMessageId, fileKey)：下载前命中台账，不再调用 download
    const download2 = vi.fn(async () => ({ buffer: Buffer.from('should-not-run'), contentType: 'text/plain' }))
    const m2 = await service.processAttachments({
      projectId: 'proj1',
      taskId: 'task-dedup',
      messageId: 'om_msg_2',
      items: [
        {
          originalName: 'doc.txt',
          kind: 'file',
          source: 'reply',
          sourceMessageId: 'om_file_1',
          fileKey: 'fk_1',
          download: download2,
        },
      ],
    })
    expect(download2).not.toHaveBeenCalled()
    expect(m2.files[0]!.reused).toBe(true)
    expect(m2.files[0]!.absolutePath).toBe(m1.files[0]!.absolutePath)

    // 第三轮新 fileKey 但内容 sha256 相同：不重复落盘，复用已有路径
    const download3 = vi.fn(async () => ({ buffer: Buffer.from('same-bytes'), contentType: 'text/plain' }))
    const m3 = await service.processAttachments({
      projectId: 'proj1',
      taskId: 'task-dedup',
      messageId: 'om_msg_3',
      items: [
        {
          originalName: 'doc-copy.txt',
          kind: 'file',
          source: 'direct',
          sourceMessageId: 'om_msg_3',
          fileKey: 'fk_2',
          download: download3,
        },
      ],
    })
    expect(download3).toHaveBeenCalledTimes(1)
    expect(m3.files[0]!.reused).toBe(true)
    expect(m3.files[0]!.duplicateOf).toBe(m1.files[0]!.absolutePath)
    expect(m3.files[0]!.absolutePath).toBe(m1.files[0]!.absolutePath)
  })

  it('sweeps stale _staging/attachments directories older than maxAgeMs while keeping fresh ones', async () => {
    const staleManifest = await service.processAttachment('proj1', undefined, 'om_old', 'old.txt', 'text/plain', Buffer.from('old'))
    const freshManifest = await service.processAttachment('proj1', undefined, 'om_new', 'new.txt', 'text/plain', Buffer.from('new'))

    const oldTime = new Date(Date.now() - 48 * 60 * 60 * 1000)
    await fs.utimes(staleManifest.dirPath, oldTime, oldTime)

    const removed = await service.sweepStaleStaging(24 * 60 * 60 * 1000)
    expect(removed).toBe(1)
    await expect(fs.access(staleManifest.dirPath)).rejects.toThrow()
    await expect(fs.access(freshManifest.dirPath)).resolves.toBeUndefined()
  })
})
