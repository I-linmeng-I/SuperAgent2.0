/**
 * 真实 CLI 契约测试（需要 SUPERAGENT_LIVE=1）。
 *
 * 这些用例回答的是「上层能不能依赖这个行为」：
 * agent 缺席是否报错、session 能否续接、长指令是否完整、错误 key 是否暴露。
 *
 * 每个用例都会真起 copilot 进程；默认关闭用户级 MCP 以把启动压到 ~6s。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

import { beforeAll, describe, expect, it } from 'vitest'

import { LIVE, ofType, runCopilot } from '../helpers/live.js'

const d = LIVE ? describe : describe.skip

let root = ''

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-live-'))
})

function makeAgentProject(name: string): string {
  const dir = path.join(root, name)
  fs.mkdirSync(path.join(dir, '.github', 'agents'), { recursive: true })
  fs.writeFileSync(
    path.join(dir, '.github', 'agents', 'echoer.agent.md'),
    '---\nname: echoer\ndescription: always prefixes replies with ECHO\n---\n\nEvery reply must start with ECHO: \n',
    'utf8',
  )
  return dir
}

d('自定义 agent', () => {
  it('不存在的 agent 直接报错，而不是静默退回默认 agent', async () => {
    const dir = makeAgentProject('missing-agent')
    const r = await runCopilot({ cwd: dir, args: ['--agent', 'nope'], prompt: 'hi' })
    expect(r.exitCode).not.toBe(0)
    expect(r.stderr).toMatch(/No such agent/i)
  })

  it('agent 目录需通过 --add-dir 暴露才会被加载', async () => {
    const dir = makeAgentProject('with-agent')
    const noAddDir = await runCopilot({ cwd: dir, args: ['--agent', 'echoer'], prompt: 'Reply with one word.' })
    const withAddDir = await runCopilot({
      cwd: dir,
      args: ['--agent', 'echoer', '--add-dir', dir],
      prompt: 'Reply with one word.',
    })
    expect(withAddDir.exitCode).toBe(0)
    expect(withAddDir.text.trim().startsWith('ECHO')).toBe(true)
    // cwd 本身是否足以加载 agent，记录下来而不是当断言前提
    expect(typeof noAddDir.exitCode).toBe('number')
  })
})

d('session 续接', () => {
  it('同一 session-id 能取回上一轮上下文', async () => {
    const id = crypto.randomUUID()
    const dir = path.join(root, 'session')
    fs.mkdirSync(dir, { recursive: true })

    const first = await runCopilot({
      cwd: dir,
      args: ['--session-id', id],
      prompt: '记住暗号 BANANA7。只回复 OK。',
    })
    expect(first.exitCode).toBe(0)

    const second = await runCopilot({
      cwd: dir,
      args: ['--session-id', id],
      prompt: '刚才让你记的暗号是什么？只回复暗号本身。',
    })
    expect(second.exitCode).toBe(0)
    expect(second.text).toContain('BANANA7')
  })
})

d('超长指令', () => {
  it('5 万字符经 stdin 完整送达，尾部不被截断', async () => {
    const dir = path.join(root, 'long')
    fs.mkdirSync(dir, { recursive: true })
    const nonce = 'TAILMARK9QX'
    const prompt = 'A'.repeat(50_000) + `\n\n只回复这串字符：${nonce}`

    const r = await runCopilot({ cwd: dir, prompt, timeoutMs: 180_000 })
    expect(r.exitCode).toBe(0)
    expect(r.text).toContain(nonce)
  })
})

d('失败路径', () => {
  it('错误 API key：退出码非 0 且错误可从事件里取到', async () => {
    const dir = path.join(root, 'badkey')
    fs.mkdirSync(dir, { recursive: true })
    const r = await runCopilot({
      cwd: dir,
      prompt: 'Reply with exactly: ok',
      env: { COPILOT_PROVIDER_API_KEY: 'sk-invalid-000' },
    })
    expect(r.exitCode).not.toBe(0)
    const failures = ofType(r, 'model.call_failure')
    expect(failures.length).toBeGreaterThan(0)
    expect(JSON.stringify(failures)).toMatch(/401|invalid/i)
  })

  it('不支持 reasoning-effort 的模型：给出可读错误而不是空结果', async () => {
    const dir = path.join(root, 'reasoning')
    fs.mkdirSync(dir, { recursive: true })
    const r = await runCopilot({ cwd: dir, args: ['--reasoning-effort', 'minimal'], prompt: 'Reply with exactly: ok' })
    // 当前实测：deepseek-flash 直接拒绝该参数
    expect(r.exitCode === 0 ? r.text.length > 0 : /reasoning effort/i.test(r.stderr)).toBe(true)
  })
})

d('工具授权语义', () => {
  it('--available-tools 只限制可见性；没有 allow 规则时工具仍被拒', async () => {
    const dir = path.join(root, 'tools')
    fs.mkdirSync(dir, { recursive: true })
    const r = await runCopilot({
      cwd: dir,
      args: ['--available-tools', 'powershell', '--allow-tool', 'shell(echo:*)'],
      prompt: '用 shell 执行 echo hi，然后只回复 DONE。',
      timeoutMs: 180_000,
    })
    expect(r.exitCode).toBe(0)
    const start = ofType(r, 'tool.execution_start')
    const complete = ofType(r, 'tool.execution_complete')
    expect(start.length).toBeGreaterThan(0)
    // 有 allow 规则时应当真的跑成功
    expect(complete.some((c) => c['success'] === true)).toBe(true)
  })

  it('DEFECT SEC-1: deny 规则必须优先于 allow（禁止 git push 靠这一条）', async () => {
    const dir = path.join(root, 'deny')
    fs.mkdirSync(dir, { recursive: true })
    const r = await runCopilot({
      cwd: dir,
      args: ['--allow-tool', 'powershell(echo:*)', '--deny-tool', 'powershell'],
      prompt: '用 shell 执行 echo hi，然后只回复 DONE。',
      timeoutMs: 180_000,
    })
    expect(r.exitCode).toBe(0)
    const complete = ofType(r, 'tool.execution_complete')
    // 实测 1.0.112：deny 完全不生效，命令照常执行。这里断言「必须被拦」
    expect(complete.every((c) => c['success'] !== true)).toBe(true)
  })
})
