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
 * 但结单清 worktree 时**必须**回收：工人用 shell 工具起的后台服务是 detach 出来的
 * 孙进程，会话 `disconnect` 杀不到，而它的 cwd 就是 worktree（Windows 下目录删不掉）。
 *
 * 边界：只做端口选择与「按端口回收监听者」；不启动任何进程。
 */

import { execFile } from 'node:child_process'
import dgram from 'node:dgram'
import net from 'node:net'

import { TASK_WEB_PORT_END, TASK_WEB_PORT_START } from '../config/defaults.js'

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
    socket.once('error', () => finish(false))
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
    execFile(file, [...args], { windowsHide: true }, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout)
    })
  })
}

/**
 * 杀掉监听该端口的进程树，返回命中的 PID（找不到属主 = 空数组）。
 *
 * 结单删 worktree 前调用：按建单时写进章程的 `web_port` 找监听者，连子进程一起杀，
 * 否则那个进程一直以 worktree 为 cwd，Windows 上 `git worktree remove` 永远删不掉。
 *
 * shortcut: 只认「监听登记端口」的后台进程；工人起在别的端口的进程由
 * `src/git/reap.ts` 按命令行匹配目录兜底，两边都覆盖不到的形态（`WorkingDirectory`
 * 型、命令行不含路径）只降级为告警，不再阻断结单。
 */
export async function killPortOwner(
  port: number,
  exec: PortProbeExec = defaultExec,
  platform: NodeJS.Platform = process.platform,
): Promise<number[]> {
  const win = platform === 'win32'
  const pids = win
    ? await windowsListenerPids(port, exec)
    : await posixListenerPids(port, exec)
  for (const pid of pids) {
    if (pid === process.pid) continue
    await exec(
      win ? 'taskkill' : 'kill',
      win ? ['/T', '/F', '/PID', String(pid)] : ['-9', String(pid)],
    ).catch(() => '')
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
