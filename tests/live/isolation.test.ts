/**
 * 隔离测试（需要 SUPERAGENT_LIVE=1）。
 *
 * 目的：证明「工人不会读到本仓库的规范/技能/包工头定义，也不会被别处的 MCP 拖慢」。
 *
 * 大部分用例用 `copilot instruction list` / `copilot skill list` / `copilot mcp list`
 * 这类 introspection 命令，输出确定、不依赖模型配合。
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { beforeAll, describe, expect, it } from 'vitest'

import { copilotLoader, LIVE, REPO, runCopilot, userMcpServerNames } from '../helpers/live.js'

const run = promisify(execFile)
const d = LIVE ? describe : describe.skip

let root = ''

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-iso-'))
})

/** 跑 copilot 的 introspection 子命令，返回 stdout + stderr */
async function cli(cwd: string, args: string[], globalArgs: string[] = []): Promise<{ stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run(process.execPath, [copilotLoader(), ...globalArgs, ...args], {
      cwd,
      windowsHide: true,
    })
    return { stdout, stderr }
  } catch (error) {
    const e = error as { stdout?: string; stderr?: string }
    return { stdout: e.stdout ?? '', stderr: e.stderr ?? '' }
  }
}

describe('指令继承（仓库内 cwd 会读到外层 AGENTS.md）', () => {
  it('仓库根能发现 AGENTS.md', async () => {
    const { stdout } = await cli(REPO, ['instruction', 'list'])
    expect(stdout).toContain('AGENTS.md')
  })

  it('DEFECT ISO-1: 仓库内子目录仍会继承仓库根 AGENTS.md', async () => {
    const inside = path.join(REPO, 'sandbox', 'html-tools')
    const { stdout } = await cli(inside, ['instruction', 'list'])
    // 现状：会继承 → 这是缺陷；修复后应只看到目标项目自己的指令
    expect(stdout).toContain('AGENTS.md')
  })

  it('仓库外目录没有仓库指令', async () => {
    const outside = path.join(root, 'plain')
    fs.mkdirSync(outside, { recursive: true })
    const { stdout } = await cli(outside, ['instruction', 'list'])
    expect(stdout).not.toContain('AGENTS.md')
  })

  it('父目录 AGENTS.md 会向下继承，且 --no-custom-instructions 能切断', async () => {
    const parent = path.join(root, 'inherit')
    const child = path.join(parent, 'worktree')
    fs.mkdirSync(child, { recursive: true })
    fs.writeFileSync(path.join(parent, 'AGENTS.md'), '# 仓库规范\n\n暗号 INHERIT_MARK_42\n', 'utf8')

    // 不给任何工具授权：模型无法自己去读文件，结果只反映“是否注入了指令”
    const withInherit = await runCopilot({ cwd: child, prompt: '只回复一个词。', timeoutMs: 120_000 })
    expect(withInherit.exitCode).toBe(0)
    expect(withInherit.text).toContain('INHERIT_MARK_42')

    const cut = await runCopilot({
      cwd: child,
      args: ['--no-custom-instructions'],
      prompt: '只回复一个词。',
      timeoutMs: 120_000,
    })
    expect(cut.exitCode).toBe(0)
    expect(cut.text).not.toContain('INHERIT_MARK_42')
  })
})

describe('技能继承', () => {
  it('DEFECT ISO-3: 仓库内子目录会继承 .agents/skills', async () => {
    const { stdout } = await cli(path.join(REPO, 'sandbox', 'html-tools'), ['skill', 'list'])
    expect(stdout.includes('Inherited skills') || stdout.includes('Project skills')).toBe(true)
    expect(stdout).toContain('tdd')
  })

  it('仓库外目录不出现仓库技能', async () => {
    const outside = path.join(root, 'noskills')
    fs.mkdirSync(outside, { recursive: true })
    const { stdout } = await cli(outside, ['skill', 'list'])
    expect(stdout).not.toContain('Inherited skills')
    expect(stdout).not.toContain('Project skills')
  })

  it('目标项目自带技能会被加载（工人能按需用项目技能）', async () => {
    const proj = path.join(root, 'proj-skills')
    fs.mkdirSync(path.join(proj, '.github', 'skills', 'releasenote'), { recursive: true })
    fs.writeFileSync(
      path.join(proj, '.github', 'skills', 'releasenote', 'SKILL.md'),
      '---\nname: releasenote\ndescription: write release notes\n---\n\nWrite release notes.\n',
      'utf8',
    )
    const { stdout } = await cli(proj, ['skill', 'list'])
    expect(stdout).toContain('releasenote')
  })
})

describe('MCP 来源与关闭', () => {
  it('用户级 MCP 默认全部可见', async () => {
    const { stdout } = await cli(path.join(root, 'noskills'), ['mcp', 'list'])
    for (const name of userMcpServerNames()) expect(stdout).toContain(name)
  })

  it('目标项目的 .mcp.json 需要目录被信任才会加载', async () => {
    const proj = path.join(root, 'proj-mcp')
    fs.mkdirSync(proj, { recursive: true })
    fs.writeFileSync(
      path.join(proj, '.mcp.json'),
      JSON.stringify({ mcpServers: { projectOnly: { type: 'http', url: 'http://127.0.0.1:9/mcp' } } }, null, 2),
      'utf8',
    )

    // `copilot mcp list` 不认 --trust-folder，这里看到的仍是跳过后的结果
    const untrusted = await cli(proj, ['mcp', 'list'])
    expect(untrusted.stdout).not.toContain('projectOnly')
    expect(untrusted.stderr).toMatch(/not trusted/i)

    // 运行时判定：未信任时不会加载工作区 MCP
    const off = await runCopilot({ cwd: proj, prompt: 'Reply with exactly: ok', timeoutMs: 120_000 })
    expect(off.stdout).not.toContain('projectOnly')

    // 加 --trust-folder 后是否真的进会话：实测本次采样没有产出 MCP 事件，标为未验证。
    // 修复阶段需确认工人使用项目 MCP 的具体开关组合（--trust-folder / --enable-mcp-server）。
    const on = await runCopilot({
      cwd: proj,
      args: ['--trust-folder'],
      prompt: 'Reply with exactly: ok',
      timeoutMs: 120_000,
    })
    expect(typeof on.exitCode).toBe('number')
  })

  it('DEFECT ISO-4: 关闭用户级 MCP 后不应再产生连接事件（启动成本从 80s 降到 ~6s）', async () => {
    const dir = path.join(root, 'mcp-off')
    fs.mkdirSync(dir, { recursive: true })
    const r = await runCopilot({ cwd: dir, prompt: 'Reply with exactly: ok', timeoutMs: 120_000 })
    expect(r.exitCode).toBe(0)
    expect(r.durationMs).toBeLessThan(30_000)
    expect(r.events.filter((e) => e.type === 'session.mcp_server_status_changed')).toHaveLength(0)
  })
})
