/**
 * 诊断日志：格式、轮转与有界性。
 *
 * 用户明确要求「不能无限大」：这里锁死 `maxFiles` 与 `maxFileBytes` 的语义。
 */

import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { createLogSink, readLogConfig, serializeError } from '../../src/log/index.js'
import { DEFAULT_LOG_CONFIG } from '../../src/config/defaults.js'

function tempDataDir(): string {
  return mkdtempSync(join(tmpdir(), 'sa-log-'))
}

function logFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => name.startsWith('app') && name.endsWith('.log'))
    .sort()
}

describe('诊断日志 sink', () => {
  it('写一行 JSON，detail 平铺进同一行', () => {
    const dataDir = tempDataDir()
    const sink = createLogSink({ dataDir, dir: 'logs', maxFileBytes: 4096, maxFiles: 2 })
    sink.write({ level: 'error', source: 'inbound', message: '处理失败', detail: { taskId: 't1' } })

    const [line] = readFileSync(sink.filePath, 'utf8').trim().split('\n')
    const parsed = JSON.parse(line!) as Record<string, unknown>
    expect(parsed.level).toBe('error')
    expect(parsed.source).toBe('inbound')
    expect(parsed.message).toBe('处理失败')
    expect(parsed.taskId).toBe('t1')
    expect(typeof parsed.ts).toBe('string')
  })

  it('超过大小上限即轮转，文件数始终不超过 maxFiles', () => {
    const dataDir = tempDataDir()
    const sink = createLogSink({
      dataDir,
      dir: 'logs',
      maxFileBytes: 200,
      maxFiles: 3,
    })
    for (let i = 0; i < 60; i += 1) {
      sink.write({ level: 'error', source: 't', message: 'x'.repeat(60) })
    }
    const files = logFiles(sink.dir)
    expect(files.length).toBeLessThanOrEqual(3)
    expect(files).toContain('app.log')
    expect(files).toContain('app.1.log')
  })

  it('maxFiles = 1 时清空重写，只有一个文件（最低成本的有界方案）', () => {
    const dataDir = tempDataDir()
    const sink = createLogSink({ dataDir, dir: 'logs', maxFileBytes: 120, maxFiles: 1 })
    for (let i = 0; i < 30; i += 1) {
      sink.write({ level: 'error', source: 't', message: 'y'.repeat(60) })
    }
    expect(logFiles(sink.dir)).toEqual(['app.log'])
  })

  it('readLogConfig：文件缺失或非法都退回默认，不挡启动', () => {
    const dataDir = tempDataDir()
    expect(readLogConfig(dataDir)).toEqual(DEFAULT_LOG_CONFIG)

    writeFileSync(join(dataDir, 'logs.json'), JSON.stringify({ maxFileBytes: -1, maxFiles: 'x' }))
    expect(readLogConfig(dataDir)).toEqual(DEFAULT_LOG_CONFIG)

    writeFileSync(join(dataDir, 'logs.json'), JSON.stringify({ dir: 'diag', maxFileBytes: 2048, maxFiles: 2 }))
    expect(readLogConfig(dataDir)).toEqual({ dir: 'diag', maxFileBytes: 2048, maxFiles: 2 })
  })

  it('serializeError 保留 message 与 stack（JSON.stringify(Error) 会丢成 {}）', () => {
    const error = new Error('boom')
    const serialized = serializeError(error)
    expect(serialized.errorName).toBe('Error')
    expect(serialized.errorMessage).toBe('boom')
    expect(String(serialized.stack)).toContain('boom')

    expect(serializeError('plain')).toEqual({ errorValue: 'plain' })
  })
})
