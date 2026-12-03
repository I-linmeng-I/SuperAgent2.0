/**
 * GATE-*：checklist 序列化 / 解析 / 哈希锁定 / 执行（docs/orchestration.md §8）。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { createCommandPort } from '../../src/flows/exec.js'
import {
  computeLockedHash,
  matchPattern,
  parseChecklist,
  runGates,
  serializeChecklist,
} from '../../src/flows/gate.js'
import type { CommandResult, CommandPort } from '../../src/flows/ports.js'

const roots: string[] = []
function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sa2-gate-'))
  roots.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true })
})

const okCommand: CommandPort = {
  async run(): Promise<CommandResult> {
    return { exitCode: 0, stdoutTail: 'ok', stderrTail: '', timedOut: false }
  },
}
const failCommand: CommandPort = {
  async run(): Promise<CommandResult> {
    return { exitCode: 1, stdoutTail: '', stderrTail: 'boom', timedOut: false }
  },
}

describe('checklist 解析与哈希', () => {
  it('序列化 → 解析 往返一致，且 lockedHash 自洽', () => {
    const raw = serializeChecklist({
      taskId: 't1',
      gates: [
        { id: 'C1', type: 'command_pass', cmd: 'node', args: ['--test'], cwd: 'worktree', timeoutMs: 1000 },
        { id: 'C2', type: 'file_exists', path: 'README.md' },
        { id: 'C3', type: 'git_diff', allow: ['src/**'], deny: ['docs/**'] },
      ],
      body: '| id | 说明 |\n| --- | --- |\n| C1 | 单测 |',
    })
    const parsed = parseChecklist(raw)
    expect(parsed.taskId).toBe('t1')
    expect(parsed.gates.map((gate) => gate.type)).toEqual([
      'command_pass',
      'file_exists',
      'git_diff',
    ])
    expect(parsed.gates[0]?.args).toEqual(['--test'])
    expect(parsed.gates[2]?.allow).toEqual(['src/**'])
    expect(computeLockedHash(raw)).toBe(parsed.lockedHash)
  })

  it('GATE-08 改动任意一行 → 哈希失配', () => {
    const raw = serializeChecklist({ taskId: 't1', gates: [], body: 'x' })
    const tampered = raw.replace('taskId: t1', 'taskId: t2')
    expect(computeLockedHash(tampered)).not.toBe(parseChecklist(raw).lockedHash)
  })

  it('GATE-07 matchPattern 的 ** 与 * 语义', () => {
    expect(matchPattern('src/**', 'src/a/b.ts')).toBe(true)
    expect(matchPattern('src/*.ts', 'src/a.ts')).toBe(true)
    expect(matchPattern('src/*.ts', 'src/a/b.ts')).toBe(false)
    expect(matchPattern('docs/**', 'src/a.ts')).toBe(false)
  })

  it('GATE-07b matchPattern 的 ? 只吃一个字符且不跨 /', () => {
    expect(matchPattern('src/?.ts', 'src/a.ts')).toBe(true)
    expect(matchPattern('src/?.ts', 'src/ab.ts')).toBe(false)
    expect(matchPattern('src/?.ts', 'src/a/b.ts')).toBe(false)
    expect(matchPattern('src/??.ts', 'src/ab.ts')).toBe(true)
    expect(matchPattern('src/a?.ts', 'src/a1.ts')).toBe(true)
    expect(matchPattern('src/a?.ts', 'src/a.ts')).toBe(false)
  })
})

describe('GATE 执行', () => {
  it('GATE-01 无门禁 → status none', async () => {
    const checklist = parseChecklist(serializeChecklist({ taskId: 't', gates: [], body: '' }))
    const result = await runGates(
      { command: okCommand, listChangedFiles: async () => [] },
      { checklist, worktreePath: tempRoot() },
    )
    expect(result.summary.status).toBe('none')
    expect(result.tampered).toBe(false)
  })

  it('GATE-02/05 命令退出码为 0 才通过', async () => {
    const checklist = parseChecklist(
      serializeChecklist({
        taskId: 't',
        gates: [{ id: 'C1', type: 'command_pass', cmd: 'node', args: ['-e', '0'] }],
        body: '',
      }),
    )
    const dir = tempRoot()
    const pass = await runGates(
      { command: okCommand, listChangedFiles: async () => [] },
      { checklist, worktreePath: dir },
    )
    expect(pass.summary.status).toBe('pass')
    expect(pass.summary.passedKinds).toEqual(['command_pass'])

    const fail = await runGates(
      { command: failCommand, listChangedFiles: async () => [] },
      { checklist, worktreePath: dir },
    )
    expect(fail.summary.status).toBe('fail')
    expect(fail.summary.failedId).toBe('C1')
  })

  it('GATE-03 超时判失败', async () => {
    const checklist = parseChecklist(
      serializeChecklist({
        taskId: 't',
        gates: [{ id: 'C1', type: 'command_pass', cmd: 'node' }],
        body: '',
      }),
    )
    const result = await runGates(
      {
        command: {
          async run(): Promise<CommandResult> {
            return { exitCode: null, stdoutTail: '', stderrTail: '', timedOut: true }
          },
        },
        listChangedFiles: async () => [],
      },
      { checklist, worktreePath: tempRoot() },
    )
    expect(result.summary.status).toBe('fail')
    expect(result.summary.detail).toBe('command timeout')
  })

  it('GATE-06 file_exists 相对 worktree', async () => {
    const dir = tempRoot()
    writeFileSync(join(dir, 'README.md'), '# hi')
    const checklist = parseChecklist(
      serializeChecklist({
        taskId: 't',
        gates: [
          { id: 'C1', type: 'file_exists', path: 'README.md' },
          { id: 'C2', type: 'file_exists', path: 'missing.md' },
        ],
        body: '',
      }),
    )
    const result = await runGates(
      { command: okCommand, listChangedFiles: async () => [] },
      { checklist, worktreePath: dir },
    )
    expect(result.summary.status).toBe('fail')
    expect(result.summary.failedId).toBe('C2')
  })

  it('GATE-07 git_diff 命中 allow / deny', async () => {
    const checklist = parseChecklist(
      serializeChecklist({
        taskId: 't',
        gates: [{ id: 'C1', type: 'git_diff', allow: ['src/**'], deny: ['src/secret/**'] }],
        body: '',
      }),
    )
    const dir = tempRoot()

    const ok = await runGates(
      { command: okCommand, listChangedFiles: async () => ['src/a.ts'] },
      { checklist, worktreePath: dir },
    )
    expect(ok.summary.status).toBe('pass')

    const denied = await runGates(
      { command: okCommand, listChangedFiles: async () => ['src/secret/key.ts'] },
      { checklist, worktreePath: dir },
    )
    expect(denied.summary.status).toBe('fail')
    expect(denied.summary.violations).toEqual(['src/secret/key.ts'])

    const outside = await runGates(
      { command: okCommand, listChangedFiles: async () => ['docs/readme.md'] },
      { checklist, worktreePath: dir },
    )
    expect(outside.summary.status).toBe('fail')
  })

  it('GATE-08 清单被改 → tampered，且不执行任何命令', async () => {
    let called = 0
    const command: CommandPort = {
      async run(): Promise<CommandResult> {
        called += 1
        return { exitCode: 0, stdoutTail: '', stderrTail: '', timedOut: false }
      },
    }
    const raw = serializeChecklist({
      taskId: 't',
      gates: [{ id: 'C1', type: 'command_pass', cmd: 'node' }],
      body: '',
    })
    const tamperedRaw = raw.replace('cmd: node', 'cmd: rm')
    const result = await runGates(
      { command, listChangedFiles: async () => [] },
      { checklist: parseChecklist(tamperedRaw), worktreePath: tempRoot() },
    )
    expect(result.tampered).toBe(true)
    expect(result.summary.failedId).toBe('lockedHash')
    expect(called).toBe(0)
  })

  it('GATE-09 传入 port 时向 command_pass 注入 PORT 与 SUPERAGENT_PORT，真实子进程可读到', async () => {
    const checklist = parseChecklist(
      serializeChecklist({
        taskId: 't-port',
        gates: [
          {
            id: 'C1',
            type: 'command_pass',
            cmd: process.execPath,
            args: [
              '-e',
              'if (process.env.PORT !== "4432" || process.env.SUPERAGENT_PORT !== "4432") process.exit(2); console.log(process.env.PORT);',
            ],
          },
        ],
        body: '',
      }),
    )
    const result = await runGates(
      { command: createCommandPort(), listChangedFiles: async () => [] },
      { checklist, worktreePath: tempRoot(), port: 4432 },
    )
    expect(result.tampered).toBe(false)
    expect(result.summary.status).toBe('pass')
    expect(result.summary.gates?.[0]?.outputTail?.trim()).toBe('4432')
  })
})
