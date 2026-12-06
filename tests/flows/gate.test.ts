/**
 * GATE-*：门禁执行（docs/orchestration.md §8）。
 *
 * 门禁由工人在 `gates.json` 里提出、代码机械校验后**直接执行**；
 * 不再有 `checklist.md` 序列化 / 解析 / 哈希锁定。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, describe, expect, it } from 'vitest'

import { createCommandPort } from '../../src/flows/exec.js'
import { matchPattern, runGates, type GateSpec } from '../../src/flows/gate.js'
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

describe('GATE-07 matchPattern', () => {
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
  it(
    'EXEC-01 Windows 上 .cmd 脚本（npx/npm）回退通过 ComSpec 执行',
    async () => {
      if (process.platform !== 'win32') return
      const result = await createCommandPort().run({
        cmd: 'npx',
        args: ['tsc', '--version'],
        cwd: process.cwd(),
        timeoutMs: 60_000,
      })
      expect(result.rejected).toBeUndefined()
      expect(result.exitCode).toBe(0)
      expect(result.stdoutTail).toContain('Version')
    },
    60_000,
  )

  it('GATE-01 无门禁 → status none', async () => {
    const result = await runGates(
      { command: okCommand, listChangedFiles: async () => [] },
      { gates: [], worktreePath: tempRoot() },
    )
    expect(result.status).toBe('none')
    expect(result.passedKinds).toEqual([])
  })

  it('GATE-02/05 命令退出码为 0 才通过', async () => {
    const gates: GateSpec[] = [{ id: 'C1', type: 'command_pass', cmd: 'node', args: ['-e', '0'] }]
    const dir = tempRoot()
    const pass = await runGates(
      { command: okCommand, listChangedFiles: async () => [] },
      { gates, worktreePath: dir },
    )
    expect(pass.status).toBe('pass')
    expect(pass.passedKinds).toEqual(['command_pass'])

    const fail = await runGates(
      { command: failCommand, listChangedFiles: async () => [] },
      { gates, worktreePath: dir },
    )
    expect(fail.status).toBe('fail')
    expect(fail.failedId).toBe('C1')
  })

  it('GATE-03 超时判失败', async () => {
    const result = await runGates(
      {
        command: {
          async run(): Promise<CommandResult> {
            return { exitCode: null, stdoutTail: '', stderrTail: '', timedOut: true }
          },
        },
        listChangedFiles: async () => [],
      },
      { gates: [{ id: 'C1', type: 'command_pass', cmd: 'node' }], worktreePath: tempRoot() },
    )
    expect(result.status).toBe('fail')
    expect(result.detail).toBe('command timeout')
  })

  it('GATE-03b 命令无法启动（spawn-failed）→ 人话报错，不是 exit null', async () => {
    const result = await runGates(
      {
        command: {
          async run(): Promise<CommandResult> {
            return {
              exitCode: null,
              stdoutTail: '',
              stderrTail: '',
              timedOut: false,
              rejected: 'spawn-failed',
            }
          },
        },
        listChangedFiles: async () => [],
      },
      { gates: [{ id: 'C1', type: 'command_pass', cmd: 'npx', args: ['tsc'] }], worktreePath: tempRoot() },
    )
    expect(result.status).toBe('fail')
    expect(result.detail).toContain('命令无法启动')
    expect(result.detail).toContain('npx tsc')
  })

  it('GATE-06 file_exists 相对 worktree', async () => {
    const dir = tempRoot()
    writeFileSync(join(dir, 'README.md'), '# hi')
    const result = await runGates(
      { command: okCommand, listChangedFiles: async () => [] },
      {
        gates: [
          { id: 'C1', type: 'file_exists', path: 'README.md' },
          { id: 'C2', type: 'file_exists', path: 'missing.md' },
        ],
        worktreePath: dir,
      },
    )
    expect(result.status).toBe('fail')
    expect(result.failedId).toBe('C2')
  })

  it('GATE-07 git_diff 命中 allow / deny', async () => {
    const gates: GateSpec[] = [
      { id: 'C1', type: 'git_diff', allow: ['src/**'], deny: ['src/secret/**'] },
    ]
    const dir = tempRoot()

    const ok = await runGates(
      { command: okCommand, listChangedFiles: async () => ['src/a.ts'] },
      { gates, worktreePath: dir },
    )
    expect(ok.status).toBe('pass')

    const denied = await runGates(
      { command: okCommand, listChangedFiles: async () => ['src/secret/key.ts'] },
      { gates, worktreePath: dir },
    )
    expect(denied.status).toBe('fail')
    expect(denied.violations).toEqual(['src/secret/key.ts'])

    const outside = await runGates(
      { command: okCommand, listChangedFiles: async () => ['docs/readme.md'] },
      { gates, worktreePath: dir },
    )
    expect(outside.status).toBe('fail')
  })

  it('GATE-09 传入 port 时向 command_pass 注入 PORT 与 SUPERAGENT_PORT，真实子进程可读到', async () => {
    const result = await runGates(
      { command: createCommandPort(), listChangedFiles: async () => [] },
      {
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
        worktreePath: tempRoot(),
        port: 4432,
      },
    )
    expect(result.status).toBe('pass')
    expect(result.gates?.[0]?.outputTail?.trim()).toBe('4432')
  })
})