/**
 * 网页类任务的本地端口分配。
 *
 * 单人项目不建反向隧道、不做预览路由：任务需要让用户看网页时，
 * 编排层在**建单时**分配一个端口写进章程，工人照着监听，
 * 用户在飞书里点 `http://127.0.0.1:<port>` 即可。
 *
 * 分配时同时排除两类占用：
 * 1. 其他活跃任务章程里**已登记**的端口（服务还没起来也算占用）；
 * 2. 真在被监听的端口（上一个任务残留的 dev server）。
 *
 * **不做进程回收**：残留进程导致端口被占时，下次分配自然跳过它，
 * 不需要在任务结束时杀进程（单人环境，杀错进程的代价大于收益）。
 *
 * 边界：只做端口选择；不启动、不杀死任何进程。
 */

import net from 'node:net'

import { TASK_WEB_PORT_END, TASK_WEB_PORT_START } from '../config/defaults.js'

/** 单个端口探测的超时（毫秒）：连接被拒绝会立刻返回，只有防火墙丢包才会等到超时 */
const PROBE_TIMEOUT_MS = 200

/**
 * 探测端口是否已被监听（`true` = 已占用）。
 *
 * 用 `net.connect` 而不是读系统端口表：跨平台、不依赖外部命令，
 * 且只关心「本机回环上这个端口还能不能绑」。
 */
export function probePort(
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
