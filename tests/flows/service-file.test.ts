/**
 * `service.json` 的读写边界：建单写空、每棒可读、提交前删。
 */

import { existsSync, mkdtempSync, promises as fsp, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { SERVICE_FILE_NAME } from '../../src/domain/service.js'
import {
  parseServiceFile,
  readServiceFile,
  removeServiceFile,
  writeEmptyServiceFile,
} from '../../src/flows/service-file.js'

const tempRoots: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa2-service-'))
  tempRoots.push(dir)
  return dir
}

afterAll(() => {
  for (const dir of tempRoots) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // Windows 上句柄可能仍被占用
    }
  }
})

describe('SVC-IO service.json 读写', () => {
  it('SVC-IO-01 空文件 → 无服务，且 present=true', async () => {
    const dir = makeTempRoot()
    await writeEmptyServiceFile(dir)
    const content = await fsp.readFile(join(dir, SERVICE_FILE_NAME), 'utf8')
    expect(parseServiceFile(content)).toEqual({ present: true, problems: [] })
    const read = await readServiceFile(dir)
    expect(read.service).toBeUndefined()
    expect(read.present).toBe(true)
  })

  it('SVC-IO-02 工人写了服务 → 读得到', async () => {
    const dir = makeTempRoot()
    await fsp.writeFile(
      join(dir, SERVICE_FILE_NAME),
      JSON.stringify({ service: { label: 'API', command: 'node', args: ['server.js'] } }),
      'utf8',
    )
    const read = await readServiceFile(dir)
    expect(read.service).toEqual({ label: 'API', command: 'node', args: ['server.js'] })
  })

  it('SVC-IO-03 文件不存在 → 无服务且 present=false', async () => {
    const dir = makeTempRoot()
    expect(await readServiceFile(dir)).toEqual({ present: false, problems: [] })
  })

  it('SVC-IO-04 removeServiceFile 之后文件消失（提交前清理）', async () => {
    const dir = makeTempRoot()
    await writeEmptyServiceFile(dir)
    expect(existsSync(join(dir, SERVICE_FILE_NAME))).toBe(true)
    await removeServiceFile(dir)
    expect(existsSync(join(dir, SERVICE_FILE_NAME))).toBe(false)
  })
})
