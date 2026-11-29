/**
 * D. CLI —— 客户端生命周期（6 条，离线）。
 *
 * 对应 docs/test/harness-copilot.md 的 CLI-01..CLI-06。
 * 全部走 in-process runtime，不联网、不 spawn 子进程。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createClient } from '../../src/harness/copilot/client.js'
import { HarnessError } from '../../src/harness/types.js'

import { expectHarnessError } from './helpers.js'

/** 本次测试创建过的目录，统一回收。 */
const created: string[] = []

function newBaseDirectory(label: string): string {
  const unique = `${label}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const baseDirectory = path.join(os.tmpdir(), 'superagent-harness-client', unique)
  created.push(baseDirectory)
  return baseDirectory
}

afterEach(async () => {
  for (const baseDirectory of created.splice(0)) {
    await fs.rm(baseDirectory, { recursive: true, force: true })
  }
})

describe('CLI 客户端生命周期', () => {
  it('CLI-01 构造客户端（mode:"empty" + forInProcess）→ 实例存在，stop() 可调用', async () => {
    const handle = createClient({ baseDirectory: newBaseDirectory('create') })

    expect(handle.raw).toBeDefined()
    expect(typeof handle.start).toBe('function')
    expect(typeof handle.stop).toBe('function')
    expect(typeof handle.deleteSession).toBe('function')

    await handle.stop()
  })

  it('CLI-02 构造选项里放 env → 抛错（SDK 不支持客户端级 env）', () => {
    const baseDirectory = newBaseDirectory('env')
    const error = expectHarnessError(
      () =>
        createClient({
          baseDirectory,
          env: { DEEPSEEK_API_KEY: 'sk-x' },
        } as unknown as Parameters<typeof createClient>[0]),
      'invalid-options',
    )
    expect(error.message).toContain('env')
  })

  it('CLI-03 构造选项里放 workingDirectory → 抛错', () => {
    const baseDirectory = newBaseDirectory('cwd')
    const error = expectHarnessError(
      () =>
        createClient({
          baseDirectory,
          workingDirectory: baseDirectory,
        } as unknown as Parameters<typeof createClient>[0]),
      'invalid-options',
    )
    expect(error.message).toContain('workingDirectory')
  })

  it('CLI-04 stop() 返回值 → 是 Error[]，正常路径长度 0', async () => {
    const handle = createClient({ baseDirectory: newBaseDirectory('stop') })

    await handle.start()
    const errors = await handle.stop()

    expect(Array.isArray(errors)).toBe(true)
    expect(errors).toHaveLength(0)
  })

  it('CLI-05 stop() 幂等 → 连续调用两次不抛错', async () => {
    const handle = createClient({ baseDirectory: newBaseDirectory('stop-twice') })

    await handle.start()
    const first = await handle.stop()
    expect(first).toHaveLength(0)

    const second = await handle.stop()
    expect(Array.isArray(second)).toBe(true)
    expect(second).toHaveLength(0)
  })

  it('CLI-06 [Symbol.asyncDispose]() → 等价 stop()，不抛错', async () => {
    const handle = createClient({ baseDirectory: newBaseDirectory('dispose') })

    await handle.start()
    await expect(handle[Symbol.asyncDispose]()).resolves.toBeUndefined()

    // 已释放后再 stop 仍安全
    await expect(handle.stop()).resolves.toHaveLength(0)
  })

  it('CLI-07 stop() 首次失败后可以重试（成功前不置位）', async () => {
    const handle = createClient({ baseDirectory: newBaseDirectory('stop-retry') })
    await handle.start()

    const realStop = handle.raw.stop.bind(handle.raw)
    let attempts = 0
    handle.raw.stop = async (): Promise<Error[]> => {
      attempts += 1
      if (attempts === 1) {
        throw new Error('stop boom')
      }
      return realStop()
    }

    await expect(handle.stop()).rejects.toBeInstanceOf(HarnessError)
    // 原实现此处会因 stopped 已置位直接返回 []，底层根本没重试
    await expect(handle.stop()).resolves.toEqual([])
    expect(attempts).toBe(2)
  })
})

describe('CLI 辅助边界', () => {
  it('deleteSession 拒绝空 sessionId', async () => {
    const handle = createClient({ baseDirectory: newBaseDirectory('delete-empty') })
    try {
      await expect(handle.deleteSession('')).rejects.toBeInstanceOf(HarnessError)
      await expect(handle.deleteSession('   ')).rejects.toMatchObject({ code: 'invalid-options' })
    } finally {
      await handle.stop()
    }
  })

  it('baseDirectory 为空 → invalid-options', () => {
    expectHarnessError(() => createClient({ baseDirectory: '' }), 'invalid-options')
  })
})
