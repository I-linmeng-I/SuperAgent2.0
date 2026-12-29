/**
 * 任务本地端口分配与回收（TCP + UDP）。
 *
 * 单人项目不建反向隧道、不做预览路由：任务需要起本地服务（网页、API、游戏服或
 * 带端口的集成测试）时，编排层在**建单时**分配一个端口写进章程，工人与门禁测试
 * 照着监听，用户按 `127.0.0.1:<port>` 访问即可。
 *
 * 分配时同时排除两类占用：
 * 1. 其他活跃任务章程里**已登记**的端口（服务还没起来也算占用）；
 * 2. 真在被监听的端口（TCP 或 UDP，包含上一个任务残留的后台服务）。
 *
 * 分配时**不杀进程**：残留进程导致端口被占时，下次分配自然跳过它。
 * 重启、撤回和删除前用工作目录核对监听者。无法确认归属时不关闭进程。
 */

import { execFile, type ChildProcess } from 'node:child_process'
import dgram from 'node:dgram'
import net from 'node:net'
import { posix } from 'node:path'

import { TASK_WEB_PORT_END, TASK_WEB_PORT_START } from '../config/defaults.js'
import { windowsProcessesUnder } from '../git/reap.js'

/** 单个端口探测的超时（毫秒）：连接被拒绝会立刻返回，只有防火墙丢包才会等到超时 */
const PROBE_TIMEOUT_MS = 200

/**
 * 探测 TCP 端口是否已被监听（`true` = 已占用）。
 *
 * 用 `net.connect` 而不是读系统端口表：跨平台、不依赖外部命令，
 * 且只关心「本机回环上这个端口还能不能绑」。
 */
export function probeTcpPort(
  port: number,
  host = '127.0.0.1',
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host })
    let settled = false
    const finish = (listening: boolean): void => {
      if (settled) return
      settled = true
      socket.removeAllListeners()
      socket.destroy()
      resolve(listening)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EACCES' && error.code !== 'EPERM') return finish(false)
      // 禁止回环连接的环境里，connect 被拒不能证明端口空闲。仅在此时试绑一次。
      const server = net.createServer((client) => client.destroy())
      server.once('error', (err: NodeJS.ErrnoException) => finish(err.code === 'EADDRINUSE'))
      server.listen({ host, port, exclusive: true }, () => server.close(() => finish(false)))
    })
  })
}

/**
 * 探测 UDP 端口是否已被占用（`true` = 已占用）。
 *
 * UDP 无连接，靠尝试独占绑定 `host:port`（`exclusive: true`）判断：
 * 收到 `EADDRINUSE` / `EACCES` 视为已被占；绑上就立刻关闭并返回 `false`。
 */
export function probeUdpPort(
  port: number,
  host = '127.0.0.1',
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: false })
    let settled = false
    const timer = setTimeout(() => finish(false), timeoutMs)
    const finish = (occupied: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeAllListeners()
      try {
        socket.close()
      } catch {
        // 未打开或已关闭时忽略
      }
      resolve(occupied)
    }
    socket.once('error', (error: NodeJS.ErrnoException) => {
      finish(error.code === 'EADDRINUSE' || error.code === 'EACCES')
    })
    socket.once('listening', () => finish(false))
    try {
      socket.bind({ port, address: host, exclusive: true })
    } catch {
      finish(true)
    }
  })
}

/**
 * 探测端口是否已被占用（TCP 或 UDP 任一被占即返回 `true`）。
 */
export async function probePort(
  port: number,
  host = '127.0.0.1',
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<boolean> {
  if (await probeTcpPort(port, host, timeoutMs)) return true
  return probeUdpPort(port, host, timeoutMs)
}

export interface PortAllocOptions {
  /** 其他活跃任务已登记的端口 */
  taken?: readonly number[]
  /** 起始端口（含）；缺省 `TASK_WEB_PORT_START` */
  start?: number
  /** 结束端口（含）；缺省 `TASK_WEB_PORT_END` */
  end?: number
  /** 端口是否已被监听；缺省用真实 TCP 探测，测试注入 fake */
  isListening?: (port: number) => Promise<boolean>
}

/**
 * 取第一个既未被登记、也没在监听的端口；整段都被占满时返回 `undefined`。
 *
 * 返回 `undefined` 不阻断建单：那说明本机并行任务已经多到端口池耗尽，
 * 任务照常跑，只是「本棒的网页预览端口」这一行不会注入。
 */
export async function allocateWebPort(options: PortAllocOptions = {}): Promise<number | undefined> {
  const start = options.start ?? TASK_WEB_PORT_START
  const end = options.end ?? TASK_WEB_PORT_END
  if (end < start) return undefined
  const taken = new Set(options.taken ?? [])
  const isListening = options.isListening ?? ((port: number) => probePort(port))

  for (let port = start; port <= end; port += 1) {
    if (taken.has(port)) continue
    if (await isListening(port)) continue
    return port
  }
  return undefined
}

/** 跑外部命令拿 stdout；失败（含非零退出）由调用方决定 */
export type PortProbeExec = (file: string, args: readonly string[]) => Promise<string>

function defaultExec(file: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
  })
}

export async function listenerPids(
  port: number,
  exec: PortProbeExec = defaultExec,
  platform: NodeJS.Platform = process.platform,
): Promise<number[]> {
  return platform === 'win32' ? windowsListenerPids(port, exec) : posixListenerPids(port, exec)
}

// 启动卡可能用相对路径（如 node server.js），此时命令行里没有工作目录。
const serviceChildren = new Map<number, { child: ChildProcess; dir: string }>()

export function rememberServiceChild(child: ChildProcess, dir: string): void {
  const pid = child.pid
  if (!pid) return
  serviceChildren.set(pid, { child, dir })
  child.once('exit', () => {
    if (serviceChildren.get(pid)?.child === child) serviceChildren.delete(pid)
  })
}

// 整组监听者都要归属本任务。无法识别、或 TCP 和 UDP 分属不同目录时不杀任何一个。
async function verifiedListeners(
  port: number,
  dir: string,
  exec: PortProbeExec,
  platform: NodeJS.Platform,
): Promise<number[] | undefined> {
  const pids = await listenerPids(port, exec, platform)
  if (!pids.length) return []
  const unknown: number[] = []
  for (const pid of pids) {
    const owner = serviceChildren.get(pid)
    if (!owner) unknown.push(pid)
    else if (owner.dir !== dir) return undefined
  }
  if (!unknown.length) return pids
  if (platform === 'win32') {
    const local = await windowsProcessesUnder(dir, exec)
    return unknown.every((pid) => local.includes(pid)) ? pids : undefined
  }
  const root = posix.resolve(dir)
  for (const pid of unknown) {
    const out = await exec('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']).catch(() => '')
    const cwd = out.split('\n').find((line) => line.startsWith('n/'))?.slice(1)
    if (!cwd || (cwd !== root && !cwd.startsWith(root + posix.sep))) return undefined
  }
  return pids
}

export async function taskOwnsPort(port: number, dir: string): Promise<boolean> {
  return Boolean((await verifiedListeners(port, dir, defaultExec, process.platform))?.length)
}

export async function killTaskPortOwner(
  port: number,
  dir: string,
  exec: PortProbeExec = defaultExec,
  platform: NodeJS.Platform = process.platform,
): Promise<number[]> {
  const pids = await verifiedListeners(port, dir, exec, platform)
  if (!pids || (!pids.length && await probePort(port))) {
    throw new Error(`无法确认端口 ${port} 的进程属于本任务，已跳过关闭。`)
  }
  return killPids(pids, exec, platform)
}

/** 底层探针测试使用，任务入口统一走 killTaskPortOwner。 */
export async function killPortOwner(
  port: number,
  exec: PortProbeExec = defaultExec,
  platform: NodeJS.Platform = process.platform,
): Promise<number[]> {
  return killPids(await listenerPids(port, exec, platform), exec, platform)
}

async function killPids(pids: number[], exec: PortProbeExec, platform: NodeJS.Platform) {
  const win = platform === 'win32'
  for (const pid of pids) {
    if (pid === process.pid) continue
    await exec(
      win ? 'taskkill' : 'kill',
      win ? ['/T', '/F', '/PID', String(pid)] : ['-9', String(pid)],
    )
  }
  return pids
}

async function windowsListenerPids(port: number, exec: PortProbeExec): Promise<number[]> {
  const [tcpOut, udpOut] = await Promise.all([
    exec('netstat', ['-ano', '-p', 'TCP']).catch(() => ''),
    exec('netstat', ['-ano', '-p', 'UDP']).catch(() => ''),
  ])
  const pids: number[] = []
  const suffix = `:${port}`
  for (const line of tcpOut.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/)
    // Proto · Local · Foreign · State · PID。不认 State 文案（部分语言会本地化），
    // 只认「外部地址 :0」= 本机在监听这一行；客户端连接的本地端口再撞上也排除。
    if (cols.length < 5 || !cols[2]?.endsWith(':0')) continue
    if (!cols[1]?.endsWith(suffix)) continue
    const pid = Number(cols[4])
    if (Number.isInteger(pid) && pid > 0) pids.push(pid)
  }
  for (const line of udpOut.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/)
    // UDP 无 State 列：Proto · Local · Foreign(*:*) · PID
    if (cols.length < 4 || cols[0]?.toUpperCase() !== 'UDP') continue
    if (!cols[1]?.endsWith(suffix)) continue
    const pid = Number(cols[3])
    if (Number.isInteger(pid) && pid > 0) pids.push(pid)
  }
  return [...new Set(pids)]
}

async function posixListenerPids(port: number, exec: PortProbeExec): Promise<number[]> {
  const [tcpOut, udpOut] = await Promise.all([
    exec('lsof', ['-ti', `tcp:${port}`, '-sTCP:LISTEN']).catch(() => ''),
    exec('lsof', ['-ti', `udp:${port}`]).catch(() => ''),
  ])
  const pids = `${tcpOut}\n${udpOut}`
    .split(/\s+/)
    .map((item) => Number(item))
    .filter((pid) => Number.isInteger(pid) && pid > 0)
  return [...new Set(pids)]
}
