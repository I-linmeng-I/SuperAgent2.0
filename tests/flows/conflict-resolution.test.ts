/**
 * `conflict-resolution.md` 的读 / 删（工人自述冲突处理说明）。
 *
 * 核心不变量：这是**附加信息**，不是结单的必要条件 ——
 * 文件不存在 / 读失败 / 空内容一律返回 `undefined`，绝不抛错、绝不挡住结单。
 */

import { mkdtempSync, promises as fs, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import {
  CONFLICT_RESOLUTION_FILE_NAME,
  CONFLICT_RESOLUTION_MAX_CHARS,
} from '../../src/domain/conflict-resolution.js'
import {
  readConflictResolutionFile,
  removeConflictResolutionFile,
} from '../../src/flows/conflict-resolution.js'

const tempRoots: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa2-conflict-'))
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

describe('CONF-01 读：缺失 / 空 / 纯空白一律 undefined，不抛错', () => {
  it('文件不存在', async () => {
    const root = makeTempRoot()
    await expect(readConflictResolutionFile(root)).resolves.toBeUndefined()
  })

  it('空文件', async () => {
    const root = makeTempRoot()
    await fs.writeFile(join(root, CONFLICT_RESOLUTION_FILE_NAME), '', 'utf8')
    await expect(readConflictResolutionFile(root)).resolves.toBeUndefined()
  })

  it('纯空白', async () => {
    const root = makeTempRoot()
    await fs.writeFile(join(root, CONFLICT_RESOLUTION_FILE_NAME), '  \n\t\n ', 'utf8')
    await expect(readConflictResolutionFile(root)).resolves.toBeUndefined()
  })

  it('目录不存在', async () => {
    await expect(
      readConflictResolutionFile(join(tmpdir(), 'sa2-conflict-not-exist-xyz')),
    ).resolves.toBeUndefined()
  })
})

describe('CONF-02 读：正常内容原样返回并 trim', () => {
  it('返回 trim 后的原文', async () => {
    const root = makeTempRoot()
    const body = '把 src/a.ts 的 merge 逻辑改成了重试两次。\n顺手删了重复的 import。'
    await fs.writeFile(join(root, CONFLICT_RESOLUTION_FILE_NAME), `\n\n${body}\n\n`, 'utf8')
    await expect(readConflictResolutionFile(root)).resolves.toBe(body)
  })

  it('保留内部换行与列表结构', async () => {
    const root = makeTempRoot()
    const body = '- 把 `src/a.ts` 的冲突段改成了取上游版本\n- 删掉了 `src/b.ts` 里重复的函数'
    await fs.writeFile(join(root, CONFLICT_RESOLUTION_FILE_NAME), body, 'utf8')
    await expect(readConflictResolutionFile(root)).resolves.toBe(body)
  })
})

describe('CONF-03 读：超长截断到上限并加省略号', () => {
  it('超过上限 → 截断 + …', async () => {
    const root = makeTempRoot()
    const body = 'x'.repeat(CONFLICT_RESOLUTION_MAX_CHARS + 500)
    await fs.writeFile(join(root, CONFLICT_RESOLUTION_FILE_NAME), body, 'utf8')

    const read = await readConflictResolutionFile(root)
    expect(read).toBeDefined()
    expect(read).toBe(`${'x'.repeat(CONFLICT_RESOLUTION_MAX_CHARS)}…`)
    expect(read?.length).toBe(CONFLICT_RESOLUTION_MAX_CHARS + 1)
  })

  it('恰好等于上限 → 不截断', async () => {
    const root = makeTempRoot()
    const body = 'y'.repeat(CONFLICT_RESOLUTION_MAX_CHARS)
    await fs.writeFile(join(root, CONFLICT_RESOLUTION_FILE_NAME), body, 'utf8')
    await expect(readConflictResolutionFile(root)).resolves.toBe(body)
  })
})

describe('CONF-04 删：幂等，文件不存在也不抛错', () => {
  it('删除已存在的文件', async () => {
    const root = makeTempRoot()
    const file = join(root, CONFLICT_RESOLUTION_FILE_NAME)
    await fs.writeFile(file, '内容', 'utf8')

    await removeConflictResolutionFile(root)

    await expect(fs.access(file).then(() => 'exists', () => 'missing')).resolves.toBe('missing')
    await expect(readConflictResolutionFile(root)).resolves.toBeUndefined()
  })

  it('文件不存在时静默通过', async () => {
    const root = makeTempRoot()
    await expect(removeConflictResolutionFile(root)).resolves.toBeUndefined()
  })

  it('目录不存在时静默通过', async () => {
    await expect(
      removeConflictResolutionFile(join(tmpdir(), 'sa2-conflict-not-exist-abc')),
    ).resolves.toBeUndefined()
  })
})
