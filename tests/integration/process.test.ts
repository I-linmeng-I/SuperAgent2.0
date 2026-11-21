/**
 * createCliPort 进程生命周期测试。
 *
 * 通过 spawnImpl / terminateImpl 接缝注入假子进程，不启动真实 copilot。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { createJsonlParser } from '../../src/cli/parse.js'
import { createCliPort, type CliRunRequest, type RoleConfig, type SpawnImpl, type TerminateImpl } from '../../src/cli/spawn.js'
import { delta, jsonl, message } from '../helpers/events.js'
import { closeChild, createFakeChild, emitError, tick } from '../helpers/fake-child.js'

const CWD = os.tmpdir()

function roleConfig(over: Partial<RoleConfig> = {}): RoleConfig {
  return {
    provider: { baseUrl: 'https://example.test/v1', type: 'openai', apiKey: 'sk-test' },
    model: 'deepseek-flash',
    reasoning: 'low',
    tools: [],
    allowRules: [],
    ...over,
  }
}

function request(over: Partial<CliRunRequest> = {}): CliRunRequest {
  return { role: 'worker', cwd: CWD, instruction: 'echo hi', roleConfig: roleConfig(), ...over }
}

interface Harness {
  port: ReturnType<typeof createCliPort>
  child: ReturnType<typeof createFakeChild>
  spawnCalls: Array<{ command: string; args: readonly string[]; options: { cwd?: string } }>
  terminateCalls: Array<{ force: boolean }>
}

function harness(over: { child?: ReturnType<typeof createFakeChild> } = {}): Harness {
  const child = over.child ?? createFakeChild()
  const spawnCalls: Harness['spawnCalls'] = []
  const terminateCalls: Harness['terminateCalls'] = []

  const spawnImpl: SpawnImpl = (command, args, options) => {
    spawnCalls.push({ command, args, options: options as { cwd?: string } })
    return child
  }
  const terminateImpl: TerminateImpl = (_child, force) => {
    terminateCalls.push({ force })
  }

  const port = createCliPort({ executable: 'fake-node', spawnImpl, terminateImpl })
  return { port, child, spawnCalls, terminateCalls }
}

describe('正常路径', () => {
  it('输出被解析，退出码透传', async () => {
    const h = harness()
    const promise = h.port.run(request())
    await tick()
    h.child.stdout.write(jsonl(delta('he'), delta('llo')))
    h.child.stdout.end()
    await tick()
    closeChild(h.child, 0)
    const r = await promise
    expect(r.text).toBe('hello')
    expect(r.exitCode).toBe(0)
    expect(r.timedOut).toBe(false)
  })

  it('cwd 与参数传给子进程', async () => {
    const h = harness()
    const promise = h.port.run(request({ cwd: CWD, sessionId: 's-1' }))
    await tick()
    h.child.stdout.end()
    closeChild(h.child, 0)
    await promise
    expect(h.spawnCalls[0]?.options.cwd).toBe(CWD)
    expect(h.spawnCalls[0]?.args).toContain('--session-id')
    expect(h.spawnCalls[0]?.args).toContain('s-1')
  })

  it('非零退出码与非空 signal 透传', async () => {
    const h = harness()
    const p1 = h.port.run(request())
    await tick()
    h.child.stdout.write(jsonl(message('partial')))
    h.child.stdout.end()
    closeChild(h.child, 2)
    const r1 = await p1
    expect(r1.exitCode).toBe(2)

    const h2 = harness()
    const p2 = h2.port.run(request())
    await tick()
    h2.child.stdout.write(jsonl(message('x')))
    h2.child.stdout.end()
    closeChild(h2.child, null, 'SIGTERM')
    const r2 = await p2
    expect(r2.exitCode).toBeNull()
    expect(r2.signal).toBe('SIGTERM')
  })
})

describe('stdin 指令传输', () => {
  it('指令完整写入 stdin，不做命令行拼接', async () => {
    const h = harness()
    const instruction = '第一行\n第二行 "带引号" --not-a-flag\n'
    const promise = h.port.run(request({ instruction }))
    await tick(2)
    h.child.stdout.write(jsonl(message('ok')))
    h.child.stdout.end()
    closeChild(h.child, 0)
    await promise
    expect(h.child.stdinText).toBe(instruction)
  })

  it('5 万字符指令不截断', async () => {
    const h = harness()
    const instruction = 'A'.repeat(50_000) + 'TAIL'
    const promise = h.port.run(request({ instruction }))
    await tick(3)
    h.child.stdout.write(jsonl(message('ok')))
    h.child.stdout.end()
    closeChild(h.child, 0)
    await promise
    expect(h.child.stdinText).toHaveLength(instruction.length)
    expect(h.child.stdinText.endsWith('TAIL')).toBe(true)
  })

  it('子进程提前关闭 stdin 不导致崩溃', async () => {
    const h = harness()
    const promise = h.port.run(request({ instruction: 'x'.repeat(200_000) }))
    await tick()
    h.child.stdin.destroy()
    h.child.stdout.write(jsonl(message('ok')))
    h.child.stdout.end()
    closeChild(h.child, 0)
    await expect(promise).resolves.toMatchObject({ text: 'ok' })
  })
})

describe('stderr 捕获', () => {
  it('stderr 原样带入结果', async () => {
    const h = harness()
    const promise = h.port.run(request())
    await tick()
    h.child.stderr.write('warn: something\n')
    h.child.stdout.write(jsonl(message('ok')))
    h.child.stdout.end()
    closeChild(h.child, 0)
    const r = await promise
    expect(r.stderr).toBe('warn: something\n')
  })

  it('stderr 超过上限时截断并留标记', async () => {
    const h = harness()
    const promise = h.port.run(request())
    await tick()
    const chunk = 'x'.repeat(1024 * 1024)
    h.child.stderr.write(chunk)
    h.child.stderr.write(chunk)
    h.child.stderr.write(chunk)
    h.child.stdout.write(jsonl(message('ok')))
    h.child.stdout.end()
    closeChild(h.child, 0)
    const r = await promise
    expect(r.stderr).toContain('[stderr 超过')
    expect(Buffer.byteLength(r.stderr, 'utf8')).toBeLessThan(2 * 1024 * 1024 + 200)
  })
})

describe('超时', () => {
  it('超时后先 SIGTERM 级再强杀，timedOut 为真', async () => {
    vi.useFakeTimers()
    try {
      const h = harness()
      const promise = h.port.run(request({ timeoutMs: 1000 }))
      await vi.advanceTimersByTimeAsync(1000)
      expect(h.terminateCalls).toEqual([{ force: false }])
      await vi.advanceTimersByTimeAsync(3000)
      expect(h.terminateCalls).toEqual([{ force: false }, { force: true }])

      h.child.stdout.write(jsonl(message('late')))
      h.child.stdout.end()
      closeChild(h.child, null, 'SIGKILL')
      const r = await promise
      expect(r.timedOut).toBe(true)
      expect(r.signal).toBe('SIGKILL')
    } finally {
      vi.useRealTimers()
    }
  })

  it('未超时则不调用终止', async () => {
    vi.useFakeTimers()
    try {
      const h = harness()
      const promise = h.port.run(request({ timeoutMs: 1000 }))
      h.child.stdout.write(jsonl(message('ok')))
      h.child.stdout.end()
      closeChild(h.child, 0)
      await promise
      await vi.advanceTimersByTimeAsync(5000)
      expect(h.terminateCalls).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('错误路径', () => {
  it('spawn 失败时 reject', async () => {
    const h = harness()
    const promise = h.port.run(request())
    await tick()
    emitError(h.child, new Error('ENOENT'))
    await expect(promise).rejects.toThrow('ENOENT')
  })

  it('有事件无文本时以 ParseError reject', async () => {
    const h = harness()
    const promise = h.port.run(request())
    await tick()
    h.child.stdout.write(jsonl(JSON.stringify({ type: 'session.start', data: {} })))
    h.child.stdout.end()
    closeChild(h.child, 0)
    await expect(promise).rejects.toThrow(/没有解析出任何文本/)
  })

  it('DEFECT P2-7: cwd 不存在应当 reject，而不是同步抛', async () => {
    const h = harness()
    const missing = path.join(CWD, 'no-such-dir-' + Date.now())
    await expect(h.port.run(request({ cwd: missing }))).rejects.toThrow(/工作目录不存在/)
  })

  it('DEFECT P2-7: cwd 是文件时应当 reject', async () => {
    const h = harness()
    const file = path.join(CWD, 'sa-not-a-dir-' + Date.now() + '.txt')
    fs.writeFileSync(file, 'x')
    await expect(h.port.run(request({ cwd: file }))).rejects.toThrow(/不是目录/)
  })
})

describe('解析器接缝', () => {
  it('createJsonlParser 可独立驱动，便于上层做流式展示', () => {
    const p = createJsonlParser()
    p.push(delta('a'))
    p.push('\n' + delta('b'))
    expect(p.finish({ exitCode: 0, signal: null }).text).toBe('ab')
  })
})
