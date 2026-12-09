/**
 * ① 入站去重：查与记分离（`src/lark/dedup.ts`）。
 *
 * 原实现只有 `isDuplicate`，一调用就把事件记成「已见」。若后续业务处理抛错，
 * 飞书重投的同一条事件被判成重复直接丢弃 —— 用户看到的是「发了消息，机器人没反应」。
 * 现在约定：先 `isSeen` 只读判重，业务成功后再 `markSeen` 记账。
 *
 * 覆盖：
 * - `isSeen` 不记账（处理失败后重投仍会重新处理）；
 * - `markSeen` 记账且落盘，重启后 `init()` 仍认得；
 * - `isDuplicate` 保持「判重 + 立即记账」的兼容语义；
 * - 落盘失败只丢去重记录，不抛错、不影响业务流程。
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { Dedup } from '../../src/lark/dedup.js'

const dirs: string[] = []

function tmpFile(name = 'dedup.jsonl'): string {
  const dir = mkdtempSync(join(tmpdir(), 'dedup-'))
  dirs.push(dir)
  return join(dir, name)
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('① 入站去重', () => {
  it('DEDUP-01 isSeen 只读：判重之后仍需要 markSeen 才记账', async () => {
    const dedup = new Dedup(60_000, { filePath: tmpFile() })
    await dedup.init()

    expect(dedup.isSeen('evt_1')).toBe(false)
    // 只判重不记账，重投（业务处理失败的那条）不会被误判成重复
    expect(dedup.isSeen('evt_1')).toBe(false)

    dedup.markSeen('evt_1')
    expect(dedup.isSeen('evt_1')).toBe(true)
  })

  it('DEDUP-02 markSeen 落盘，重启后 init() 仍认得', async () => {
    const filePath = tmpFile()
    const first = new Dedup(60_000, { filePath })
    await first.init()
    first.markSeen('evt_keep')
    await first.flush()

    const lines = readFileSync(filePath, 'utf8').trim().split(/\r?\n/)
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!)).toMatchObject({ id: 'evt_keep' })

    const second = new Dedup(60_000, { filePath })
    await second.init()
    expect(second.isSeen('evt_keep')).toBe(true)
    expect(second.isSeen('evt_other')).toBe(false)
  })

  it('DEDUP-03 isDuplicate 兼容语义：判重与记账一次完成', async () => {
    const dedup = new Dedup(60_000, { filePath: tmpFile() })
    await dedup.init()

    expect(dedup.isDuplicate('evt_2')).toBe(false)
    expect(dedup.isDuplicate('evt_2')).toBe(true)
    expect(dedup.isSeen('evt_2')).toBe(true)
  })

  it('DEDUP-04 落盘失败只丢去重记录，不抛错', async () => {
    // 目录不存在 → 追加写必失败；去重表是软状态，不应因此打断入站处理
    const filePath = join(tmpFile(), 'missing-dir', 'dedup.jsonl')
    const dedup = new Dedup(60_000, { filePath })
    await dedup.init()

    expect(() => dedup.markSeen('evt_3')).not.toThrow()
    await expect(dedup.flush()).resolves.toBeUndefined()
    // 内存表仍然生效
    expect(dedup.isSeen('evt_3')).toBe(true)
  })

  it('DEDUP-05 过期条目视为未见过', async () => {
    const filePath = tmpFile()

    // 未过期：TTL 给足，别用 1ms —— 那种「刚写进去、下一次读就可能已经过期」的时序
    // 在并行/满载时会随机把这条正例判失败。
    const fresh = new Dedup(60_000, { filePath })
    await fresh.init()
    fresh.markSeen('evt_5')
    expect(fresh.isSeen('evt_5')).toBe(true)

    // 过期：TTL=1ms，等 10ms 必然过期
    const stale = new Dedup(1, { filePath })
    await stale.init()
    stale.markSeen('evt_4')
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(stale.isSeen('evt_4')).toBe(false)
  })
})
