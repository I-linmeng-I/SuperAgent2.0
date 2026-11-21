/**
 * 假子进程：给 createCliPort 的 spawnImpl 接缝用。
 *
 * 不启动真实进程，测试可完全控制：stdout 分片、stderr 分片、退出码、信号、超时不响应。
 */

import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'

export interface FakeChild extends EventEmitter {
  pid: number
  stdout: PassThrough
  stderr: PassThrough
  stdin: PassThrough
  kill(signal?: string): boolean
  /** 测试侧收集到的 stdin 全文 */
  stdinText: string
  stdinClosed: boolean
  /** 测试侧记录 kill 调用 */
  killCalls: string[]
}

export function createFakeChild(pid = 4242): FakeChild {
  const child = new EventEmitter() as unknown as FakeChild
  child.pid = pid
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.stdin = new PassThrough()
  child.stdinText = ''
  child.stdinClosed = false
  child.killCalls = []
  child.stdin.on('data', (c: Buffer) => {
    child.stdinText += c.toString('utf8')
  })
  child.stdin.on('finish', () => {
    child.stdinClosed = true
  })
  child.kill = (signal?: string) => {
    child.killCalls.push(signal ?? 'SIGTERM')
    return true
  }
  return child
}

/** 让 spawn.ts 内的同步挂载先跑完 */
export function tick(times = 1): Promise<void> {
  let p = Promise.resolve()
  for (let i = 0; i < times; i++) p = p.then(() => new Promise<void>((r) => setImmediate(r)))
  return p
}

export function closeChild(child: FakeChild, code: number | null, signal: NodeJS.Signals | null = null): void {
  child.emit('close', code, signal)
}

export function emitError(child: FakeChild, error: Error): void {
  child.emit('error', error)
}
