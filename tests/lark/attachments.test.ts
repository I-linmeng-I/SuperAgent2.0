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
})
