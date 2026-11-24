/**
 * C. HOME —— HOME 隔离与 settings 读写（6 条，离线）。
 *
 * 对应 docs/test/harness-copilot.md 的 HOME-01..HOME-06。
 * 全部在系统临时目录下操作，afterEach 清理。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  cleanHome,
  ensureHome,
  readSettings,
  resolveHomePath,
  validateHomePath,
  writeSettings,
} from '../../src/harness/copilot/home.js'

import { expectHarnessError, expectHarnessErrorAsync } from './helpers.js'

/** 本次测试创建过的目录，统一回收。 */
const created: string[] = []

function newHomePath(label: string): string {
  const unique = `${label}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const homePath = path.join(os.tmpdir(), 'superagent-harness-test', unique)
  created.push(homePath)
  return homePath
}

afterEach(async () => {
  for (const homePath of created.splice(0)) {
    await fs.rm(homePath, { recursive: true, force: true })
  }
})

describe('HOME 目录管理', () => {
  it('HOME-01 创建隔离目录 → 目录存在且可写', async () => {
    const homePath = newHomePath('create')

    await ensureHome(homePath)

    const stat = await fs.stat(homePath)
    expect(stat.isDirectory()).toBe(true)

    // 可写性：真正写一个文件进去
    const probe = path.join(homePath, 'probe.txt')
    await fs.writeFile(probe, 'ok', 'utf8')
    expect(await fs.readFile(probe, 'utf8')).toBe('ok')
  })

  it('HOME-02 重复创建同一目录 → 幂等不抛错', async () => {
    const homePath = newHomePath('idempotent')

    await ensureHome(homePath)
    await expect(ensureHome(homePath)).resolves.toBeUndefined()
    await expect(ensureHome(homePath)).resolves.toBeUndefined()

    expect((await fs.stat(homePath)).isDirectory()).toBe(true)
  })

  it('HOME-03 目录路径含角色名 → 路径片段与给定名字一致', () => {
    const baseDirectory = path.join(os.tmpdir(), 'superagent-harness-test', 'base')
    const resolved = resolveHomePath(baseDirectory, 'coder')

    expect(resolved).toBe(path.join(baseDirectory, 'coder'))
    expect(path.basename(resolved)).toBe('coder')
    expect(resolved.split(path.sep)).toContain('coder')
  })

  it('HOME-04 写入 settings.json 后读取 → 内容逐字一致', async () => {
    const homePath = newHomePath('settings')
    const settings = {
      theme: 'dark',
      nested: { retries: 3, tags: ['a', 'b'] },
      enabled: true,
    }

    await writeSettings(homePath, settings)
    const readBack = await readSettings(homePath)

    expect(readBack).toEqual(settings)

    // 落盘是缩进 2 空格 + 结尾换行的 JSON
    const raw = await fs.readFile(path.join(homePath, 'settings.json'), 'utf8')
    expect(raw).toBe(`${JSON.stringify(settings, null, 2)}\n`)
  })

  it('HOME-05 清理目录 → 目录及其子项全部删除', async () => {
    const homePath = newHomePath('clean')

    await ensureHome(homePath)
    await writeSettings(homePath, { a: 1 })
    const nestedDir = path.join(homePath, 'nested')
    await fs.mkdir(nestedDir, { recursive: true })
    await fs.writeFile(path.join(nestedDir, 'x.txt'), 'x', 'utf8')

    await cleanHome(homePath)

    await expect(fs.stat(homePath)).rejects.toThrow()

    // 幂等：已不存在的目录再清理不抛错
    await expect(cleanHome(homePath)).resolves.toBeUndefined()
  })

  it('HOME-06 非法路径（空字符串 / 含 NUL）→ invalid-options', () => {
    expectHarnessError(() => validateHomePath(''), 'invalid-options')
    expectHarnessError(() => validateHomePath('   '), 'invalid-options')
    expectHarnessError(() => validateHomePath('bad\u0000path'), 'invalid-options')
    expectHarnessError(() => validateHomePath(undefined as unknown as string), 'invalid-options')
  })
})

describe('HOME 辅助边界', () => {
  it('readSettings 对不存在的 settings.json 返回 undefined', async () => {
    const homePath = newHomePath('missing')
    await ensureHome(homePath)
    expect(await readSettings(homePath)).toBeUndefined()
  })

  it('readSettings 对损坏的 JSON 抛 invalid-options', async () => {
    const homePath = newHomePath('broken')
    await ensureHome(homePath)
    await fs.writeFile(path.join(homePath, 'settings.json'), '{ not json', 'utf8')

    await expectHarnessErrorAsync(() => readSettings(homePath), 'invalid-options')
  })

  it('readSettings 对顶层非对象的 JSON 抛 invalid-options', async () => {
    const homePath = newHomePath('array')
    await ensureHome(homePath)
    await fs.writeFile(path.join(homePath, 'settings.json'), '[1,2,3]', 'utf8')

    await expectHarnessErrorAsync(() => readSettings(homePath), 'invalid-options')
  })

  it('resolveHomePath 拒绝空 role', () => {
    expectHarnessError(
      () => resolveHomePath(path.join(os.tmpdir(), 'superagent-harness-test', 'base'), ''),
      'invalid-options',
    )
  })
})
