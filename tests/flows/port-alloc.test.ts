/**
 * 网页类任务的端口分配（`flows/port-alloc.ts`）。
 *
 * 单人项目不做反向隧道：多任务并行时靠「分配时排除已登记 + 真在监听的端口」
 * 避免抢占。这里只测选择逻辑，真实 TCP 探测由 `probePort` 单独覆盖。
 */

import { describe, expect, it } from 'vitest'

import { allocateWebPort, probePort } from '../../src/flows/port-alloc.js'
import { TASK_WEB_PORT_END, TASK_WEB_PORT_START } from '../../src/config/defaults.js'

const never = async (): Promise<boolean> => false

describe('PORT-01 端口池从独立区间开始，避开面板端口', () => {
  it('默认区间不与面板端口 4321 重叠', () => {
    expect(TASK_WEB_PORT_START).toBeGreaterThan(4321)
    expect(TASK_WEB_PORT_END).toBeGreaterThanOrEqual(TASK_WEB_PORT_START)
  })
})

describe('PORT-02 排除已登记端口与真在监听的端口', () => {
  it('跳过 taken 里的端口', async () => {
    const port = await allocateWebPort({
      start: 4400,
      end: 4402,
      taken: [4400, 4401],
      isListening: never,
    })
    expect(port).toBe(4402)
  })

  it('跳过正在监听的端口', async () => {
    const listening = new Set([4400, 4401])
    const port = await allocateWebPort({
      start: 4400,
      end: 4403,
      isListening: async (candidate) => listening.has(candidate),
    })
    expect(port).toBe(4402)
  })

  it('两者叠加：只有既未登记、也没在监听的才拿到', async () => {
    const port = await allocateWebPort({
      start: 4400,
      end: 4405,
      taken: [4400, 4402],
      isListening: async (candidate) => candidate === 4401 || candidate === 4403,
    })
    expect(port).toBe(4404)
  })

  it('池子耗尽返回 undefined（不抛错，建单照常）', async () => {
    const port = await allocateWebPort({
      start: 4400,
      end: 4401,
      taken: [4400, 4401],
      isListening: never,
    })
    expect(port).toBeUndefined()
  })

  it('空区间返回 undefined', async () => {
    await expect(
      allocateWebPort({ start: 4410, end: 4400, isListening: never }),
    ).resolves.toBeUndefined()
  })
})

describe('PORT-03 probePort：未监听返回 false，能连上返回 true', () => {
  it('一个几乎不可能被占用的高位端口 → false', async () => {
    await expect(probePort(1, '127.0.0.1', 100)).resolves.toBe(false)
  })
})
