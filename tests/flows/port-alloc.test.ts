/**
 * 网页类任务的端口分配（`flows/port-alloc.ts`）。
 *
 * 单人项目不做反向隧道：多任务并行时靠「分配时排除已登记 + 真在监听的端口」
 * 避免抢占。这里只测选择逻辑，真实 TCP 探测由 `probePort` 单独覆盖。
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import dgram from 'node:dgram'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  allocateWebPort,
  killPortOwner,
  killTaskPortOwner,
  listenerPids,
  rememberServiceChild,
  probePort,
  probeTcpPort,
  probeUdpPort,
  type PortProbeExec,
} from '../../src/flows/port-alloc.js'
import { reapProcessesUnder } from '../../src/git/reap.js'
import { TASK_WEB_PORT_END, TASK_WEB_PORT_START } from '../../src/config/defaults.js'

const testPort = Number(process.env.SUPERAGENT_PORT ?? process.env.PORT ?? 0)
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

describe('PORT-03 probePort：TCP / UDP 未监听返回 false，占用返回 true', () => {
  it('空闲端口 → TCP 探测为 false', async () => {
    await expect(probeTcpPort(testPort || 1, '127.0.0.1', 100)).resolves.toBe(false)
  })

  it('真实 TCP 监听中的端口 → probePort 与 probeTcpPort 均返回 true', async () => {
    const server = net.createServer()
    await new Promise<void>((resolve) => server.listen(testPort, '127.0.0.1', resolve))
    const addr = server.address() as net.AddressInfo
    try {
      await expect(probeTcpPort(addr.port, '127.0.0.1', 200)).resolves.toBe(true)
      await expect(probePort(addr.port, '127.0.0.1', 200)).resolves.toBe(true)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('真实 UDP 监听中的端口 → probePort 与 probeUdpPort 均返回 true，释放后返回 false', async () => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: false })
    await new Promise<void>((resolve) => sock.bind(testPort, '127.0.0.1', resolve))
    const { port } = sock.address()
    try {
      await expect(probeUdpPort(port, '127.0.0.1', 200)).resolves.toBe(true)
      await expect(probePort(port, '127.0.0.1', 200)).resolves.toBe(true)
    } finally {
      await new Promise<void>((resolve) => sock.close(() => resolve()))
    }
    await expect(probeUdpPort(port, '127.0.0.1', 200)).resolves.toBe(false)
  })
})

describe('PORT-04 killPortOwner：按登记端口回收残留服务（TCP + UDP）', () => {
  /** Windows `netstat -ano -p TCP` 的真实列序；混入干扰行 */
  const NETSTAT_TCP = [
    '活动连接',
    '',
    '  协议  本地地址          外部地址        状态           PID',
    '  TCP    0.0.0.0:4400       0.0.0.0:0       LISTENING       62084',
    '  TCP    0.0.0.0:44000      0.0.0.0:0       LISTENING       99991',
    '  TCP    127.0.0.1:4400     127.0.0.1:5000  ESTABLISHED     77777',
    '  TCP    [::]:4401          [::]:0          LISTENING       12345',
  ].join('\r\n')

  /** Windows `netstat -ano -p UDP` 的真实列序（无 State 列） */
  const NETSTAT_UDP = [
    'Active Connections',
    '',
    '  Proto  Local Address          Foreign Address        State           PID',
    '  UDP    0.0.0.0:4402           *:*                                    88123',
    '  UDP    0.0.0.0:44020          *:*                                    88999',
    '  UDP    [::]:4400              *:*                                    62084',
  ].join('\r\n')

  function fakeExec(output: Record<string, string>): {
    exec: PortProbeExec
    calls: string[]
  } {
    const calls: string[] = []
    return {
      calls,
      exec: async (file, args) => {
        const key = `${file} ${args.join(' ')}`
        calls.push(key)
        return output[key] ?? output[file] ?? ''
      },
    }
  }

  it('Windows：只认本机监听行（外部地址 :0）+ 端口精确匹配，TCP+UDP 去重并杀整棵进程树', async () => {
    const { exec, calls } = fakeExec({
      'netstat -ano -p TCP': NETSTAT_TCP,
      'netstat -ano -p UDP': NETSTAT_UDP,
    })
    await expect(killPortOwner(4400, exec, 'win32')).resolves.toEqual([62084])
    expect(calls).toContain('taskkill /T /F /PID 62084')
    // 同 PID 同时占 TCP/UDP 只杀一次
    expect(calls.filter((c) => c === 'taskkill /T /F /PID 62084')).toHaveLength(1)
    // 44000 不能被当成 4400
    expect(calls.some((call) => call.includes('99991'))).toBe(false)
    // 同端口的客户端连接（外部地址不是 :0）不是目录占用者
    expect(calls.some((call) => call.includes('77777'))).toBe(false)
  })

  it('GP-5 Windows：必须匹配任务目录边界，目录前缀相似的监听者不能关闭', async () => {
    const dir = join(tmpdir(), 'project', 't-1')
    const { exec, calls } = fakeExec({
      'netstat -ano -p TCP': NETSTAT_TCP,
      powershell: JSON.stringify([{ ProcessId: 62084, CommandLine: 'node "' + join(dir + '0', 'server.js') + '"' }]),
    })
    await expect(killTaskPortOwner(4400, dir, exec, 'win32')).rejects.toThrow('无法确认')
    expect(calls.some((call) => call.startsWith('taskkill'))).toBe(false)
    await expect(killTaskPortOwner(4400, dir + '0', exec, 'win32')).resolves.toEqual([62084])
    expect(calls).toContain('taskkill /T /F /PID 62084')
  })

  it('GP-5 启动卡直属进程只归启动目录，退出后同 PID 不再可信', async () => {
    const child = Object.assign(new EventEmitter(), { pid: 62084 }) as ChildProcess
    const { exec, calls } = fakeExec({ 'netstat -ano -p TCP': NETSTAT_TCP })
    rememberServiceChild(child, 'alpha')
    try {
      await expect(killTaskPortOwner(4400, 'beta', exec, 'win32')).rejects.toThrow('无法确认')
      await expect(killTaskPortOwner(4400, 'alpha', exec, 'win32')).resolves.toEqual([62084])
    } finally {
      child.emit('exit')
    }
    await expect(killTaskPortOwner(4400, 'alpha', exec, 'win32')).rejects.toThrow('无法确认')
    expect(calls.filter((call) => call.startsWith('taskkill'))).toHaveLength(1)
  })

  it('GP-5 POSIX：同号 TCP 和 UDP 分属两个目录时不关闭任何进程', async () => {
    const { exec, calls } = fakeExec({
      'lsof -ti tcp:4400 -sTCP:LISTEN': '111',
      'lsof -ti udp:4400': '222',
      'lsof -a -p 111 -d cwd -Fn': 'p111\nn/tmp/alpha/app',
      'lsof -a -p 222 -d cwd -Fn': 'p222\nn/tmp/beta',
    })
    await expect(killTaskPortOwner(4400, '/tmp/alpha', exec, 'linux')).rejects.toThrow('无法确认')
    expect(calls.some((call) => call.startsWith('kill '))).toBe(false)
  })

  it('Windows：纯 UDP 监听进程（如游戏服/MC 基岩版）能精确命中并杀掉，不误伤 44020', async () => {
    const { exec, calls } = fakeExec({
      'netstat -ano -p TCP': NETSTAT_TCP,
      'netstat -ano -p UDP': NETSTAT_UDP,
    })
    await expect(killPortOwner(4402, exec, 'win32')).resolves.toEqual([88123])
    expect(calls).toContain('taskkill /T /F /PID 88123')
    expect(calls.some((call) => call.includes('88999'))).toBe(false)
  })

  it('Windows：该端口没在监听 → 不动任何进程', async () => {
    const { exec, calls } = fakeExec({
      'netstat -ano -p TCP': NETSTAT_TCP,
      'netstat -ano -p UDP': NETSTAT_UDP,
    })
    await expect(killPortOwner(4499, exec, 'win32')).resolves.toEqual([])
    expect(calls.some((call) => call.startsWith('taskkill'))).toBe(false)
  })

  it('POSIX：合并 TCP 与 UDP 的 lsof 结果并去重后 kill -9', async () => {
    const { exec, calls } = fakeExec({
      'lsof -ti tcp:4400 -sTCP:LISTEN': '31415\n27182\n',
      'lsof -ti udp:4400': '27182\n16180\n',
    })
    await expect(killPortOwner(4400, exec, 'linux')).resolves.toEqual([31415, 27182, 16180])
    expect(calls).toContain('kill -9 31415')
    expect(calls).toContain('kill -9 27182')
    expect(calls).toContain('kill -9 16180')
  })

  it('外部命令本身失败（netstat 缺失）→ 当成没找到，不抛', async () => {
    const exec: PortProbeExec = async () => {
      throw new Error('spawn netstat ENOENT')
    }
    await expect(killPortOwner(4400, exec, 'win32')).resolves.toEqual([])
  })
})

describe('PORT-05 对抗测试：真实子进程（TCP / UDP / 偏离端口 / 无路径 cwd 锁）', () => {
  const spawned: ChildProcess[] = []
  const tempDirs: string[] = []

  afterEach(async () => {
    for (const child of spawned.splice(0)) {
      if (child.exitCode === null && !child.killed) {
        try {
          child.kill('SIGKILL')
        } catch {
          // 已退出
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 150))
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  function spawnReady(args: string[], cwd: string): Promise<{ child: ChildProcess; port: number }> {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      spawned.push(child)
      let out = ''
      let err = ''
      const timer = setTimeout(() => reject(new Error(`spawn timeout: ${err || out}`)), 5000)
      child.stdout?.on('data', (chunk: Buffer) => {
        out += chunk.toString('utf8')
        const m = /READY:(\d+)/.exec(out)
        if (m) {
          clearTimeout(timer)
          resolve({ child, port: Number(m[1]) })
        }
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        err += chunk.toString('utf8')
      })
      child.once('exit', (code) => {
        clearTimeout(timer)
        reject(new Error(`early exit ${String(code)}: ${err}`))
      })
    })
  }

  function waitExit(child: ChildProcess, timeoutMs = 4000): Promise<boolean> {
    if (child.exitCode !== null) return Promise.resolve(true)
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve(true)
      })
    })
  }

  async function expectBusyPortSkipped(port: number): Promise<void> {
    // 任务内只探测分配的端口。独立运行时留出窗口，避开 Windows 的连续保留端口。
    const end = testPort ? port : Math.min(65535, port + 1000)
    const allocated = await allocateWebPort({ start: port, end })
    if (testPort) {
      expect(allocated).toBeUndefined()
    } else {
      expect(allocated).toBeGreaterThan(port)
      expect(allocated).toBeLessThanOrEqual(end)
      expect(await probePort(allocated!)).toBe(false)
    }
  }

  it('对抗 1：工人按分配端口起 TCP 服务（模拟游戏服/MC Java 版）→ 探测命中、killPortOwner 彻底回收', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa2-adv-tcp-'))
    tempDirs.push(dir)
    const { child, port } = await spawnReady(
      [
        '-e',
        'const net=require("net");const s=net.createServer();s.listen(Number(process.env.SUPERAGENT_PORT ?? process.env.PORT ?? 0),"127.0.0.1",()=>{console.log("READY:"+s.address().port)});setInterval(()=>{},60000);',
      ],
      dir,
    )
    expect(await probePort(port)).toBe(true)
    await expectBusyPortSkipped(port)

    const killed = await killPortOwner(port)
    expect(killed).toContain(child.pid)
    expect(await waitExit(child)).toBe(true)
    expect(await probePort(port)).toBe(false)
  })

  it('对抗 2：工人按分配端口起 UDP 服务（模拟 MC 基岩版 / 联机服）→ 探测命中、分配跳过、killPortOwner 彻底回收', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa2-adv-udp-'))
    tempDirs.push(dir)
    const { child, port } = await spawnReady(
      [
        '-e',
        'const dgram=require("dgram");const s=dgram.createSocket({type:"udp4",reuseAddr:false});s.bind(Number(process.env.SUPERAGENT_PORT ?? process.env.PORT ?? 0),"127.0.0.1",()=>{console.log("READY:"+s.address().port)});setInterval(()=>{},60000);',
      ],
      dir,
    )
    expect(await probePort(port)).toBe(true)
    await expectBusyPortSkipped(port)

    const killed = await killPortOwner(port)
    expect(killed).toContain(child.pid)
    expect(await waitExit(child)).toBe(true)
    expect(await probePort(port)).toBe(false)
  })

  it.skipIf(process.platform !== 'win32')(
    '对抗 3：工人无视分配端口改绑别的端口，但命令行含 worktree 路径 → killPortOwner 漏网，reapProcessesUnder 兜底击杀',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'sa2-adv-rogue-'))
      tempDirs.push(dir)
      const script = join(dir, 'rogue-server.cjs')
      writeFileSync(
        script,
        'const net=require("net");const s=net.createServer();s.listen(Number(process.env.SUPERAGENT_PORT ?? process.env.PORT ?? 0),"127.0.0.1",()=>{console.log("READY:"+s.address().port)});setInterval(()=>{},60000);\n',
      )
      const { child, port: roguePort } = await spawnReady([script], dir)
      const assignedPort = roguePort === 4499 ? 4498 : roguePort + 1

      // 工人没听话：按分配端口杀不到它
      expect(await listenerPids(assignedPort)).not.toContain(child.pid)
      expect(child.exitCode).toBeNull()

      // 兜底按 worktree 路径查命令行能把它收掉
      const reaped = await reapProcessesUnder(dir)
      expect(reaped).toContain(child.pid)
      expect(await waitExit(child)).toBe(true)
    },
  )

  it.skipIf(process.platform !== 'win32')(
    '对抗 4（已知盲区边界）：无视分配端口 + 命令行不含 worktree 路径（纯靠 cwd 启动）→ 两者都抓不到，记录现状边界',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'sa2-adv-blind-'))
      tempDirs.push(dir)
      writeFileSync(
        join(dir, 'srv.cjs'),
        'const net=require("net");const s=net.createServer();s.listen(Number(process.env.SUPERAGENT_PORT ?? process.env.PORT ?? 0),"127.0.0.1",()=>{console.log("READY:"+s.address().port)});setInterval(()=>{},60000);\n',
      )
      // 相对路径启动：命令行里只有 `srv.cjs`，没有任何 worktree 绝对路径
      const { child, port: roguePort } = await spawnReady(['srv.cjs'], dir)
      const assignedPort = roguePort === 4499 ? 4498 : roguePort + 1

      expect(await listenerPids(assignedPort)).not.toContain(child.pid)
      expect(await reapProcessesUnder(dir)).not.toContain(child.pid)
      expect(child.exitCode).toBeNull()
    },
  )
})
