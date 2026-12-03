/**
 * 网页类任务的端口分配（`flows/port-alloc.ts`）。
 *
 * 单人项目不做反向隧道：多任务并行时靠「分配时排除已登记 + 真在监听的端口」
 * 避免抢占。这里只测选择逻辑，真实 TCP 探测由 `probePort` 单独覆盖。
 */

import { describe, expect, it } from 'vitest'

import { allocateWebPort, killPortOwner, probePort, type PortProbeExec } from '../../src/flows/port-alloc.js'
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

describe('PORT-04 killPortOwner：按登记端口回收残留 dev server', () => {
  /** Windows `netstat -ano -p TCP` 的真实列序；混入干扰行 */
  const NETSTAT = [
    '活动连接',
    '',
    '  协议  本地地址          外部地址        状态           PID',
    '  TCP    0.0.0.0:4400       0.0.0.0:0       LISTENING       62084',
    '  TCP    0.0.0.0:44000      0.0.0.0:0       LISTENING       99991',
    '  TCP    127.0.0.1:4400     127.0.0.1:5000  ESTABLISHED     77777',
    '  TCP    [::]:4401          [::]:0          LISTENING       12345',
  ].join('\r\n')

  function fakeExec(output: Record<string, string>): {
    exec: PortProbeExec
    calls: string[]
  } {
    const calls: string[] = []
    return {
      calls,
      exec: async (file, args) => {
        calls.push([file, ...args].join(' '))
        return output[file] ?? ''
      },
    }
  }

  it('Windows：只认本机监听行（外部地址 :0）+ 端口精确匹配，杀整棵进程树', async () => {
    const { exec, calls } = fakeExec({ netstat: NETSTAT })
    await expect(killPortOwner(4400, exec, 'win32')).resolves.toEqual([62084])
    expect(calls).toContain('taskkill /T /F /PID 62084')
    // 44000 不能被当成 4400
    expect(calls.some((call) => call.includes('99991'))).toBe(false)
    // 同端口的客户端连接（外部地址不是 :0）不是目录占用者
    expect(calls.some((call) => call.includes('77777'))).toBe(false)
  })

  it('Windows：该端口没在监听 → 不动任何进程', async () => {
    const { exec, calls } = fakeExec({ netstat: NETSTAT })
    await expect(killPortOwner(4499, exec, 'win32')).resolves.toEqual([])
    expect(calls.some((call) => call.startsWith('taskkill'))).toBe(false)
  })

  it('POSIX：lsof 的 PID 逐个 kill -9', async () => {
    const { exec, calls } = fakeExec({ lsof: '31415\n27182\n' })
    await expect(killPortOwner(4400, exec, 'linux')).resolves.toEqual([31415, 27182])
    expect(calls).toContain('kill -9 31415')
    expect(calls).toContain('kill -9 27182')
  })

  it('外部命令本身失败（netstat 缺失）→ 当成没找到，不抛', async () => {
    const exec: PortProbeExec = async () => {
      throw new Error('spawn netstat ENOENT')
    }
    await expect(killPortOwner(4400, exec, 'win32')).resolves.toEqual([])
  })
})
