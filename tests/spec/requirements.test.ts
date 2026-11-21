/**
 * 规格测试：尚未实现、但已确认要做的能力。
 *
 * 这些用例失败是预期的 —— 它们就是改造清单。修完后转绿即为验收。
 * 用动态 import + 变量 specifier，模块不存在时给出一条明确失败，而不是整份测试无法加载。
 */

import fs from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import { buildArgs, type CliRunRequest, type RoleConfig } from '../../src/cli/spawn.js'

const REPO = path.resolve(import.meta.dirname, '../..')

async function importOptional(relative: string): Promise<Record<string, unknown> | null> {
  const url = new URL(relative, import.meta.url).href
  try {
    return (await import(/* @vite-ignore */ url)) as Record<string, unknown>
  } catch {
    return null
  }
}

function roleConfig(over: Partial<RoleConfig> = {}): RoleConfig {
  return {
    provider: { baseUrl: 'https://example.test/v1', type: 'openai', apiKey: 'sk-test' },
    model: 'deepseek-flash',
    reasoning: 'medium',
    tools: [],
    allowRules: [],
    ...over,
  }
}

function request(role: CliRunRequest['role'], over: Partial<CliRunRequest> = {}): CliRunRequest {
  return { role, cwd: process.cwd(), instruction: 'x', roleConfig: roleConfig(), ...over }
}

describe('REQ-6 MCP 按角色配置', () => {
  it('project.json 的 worker 需要 mcp 设置', () => {
    const file = path.join(REPO, 'data/projects/html-tools/project.json')
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8')) as { models?: Record<string, Record<string, unknown>> }
    expect(cfg.models?.['worker']).toHaveProperty('mcp')
  })

  it('包工头角色默认不加载任何用户级 MCP', () => {
    const req = request('router')
    // 期望实现：buildArgs 默认给包工头加 --disable-mcp-server（或统一 --mcp 白名单为空）
    const args = buildArgs(req)
    expect(args).toContain('--disable-mcp-server')
  })

  it('角色配置指定启用的 MCP 时才允许连接', () => {
    const cfg = roleConfig({ mcp: { enabled: ['projectOnly'] } } as unknown as Partial<RoleConfig>)
    const args = buildArgs(request('worker', { roleConfig: cfg }))
    expect(args).toContain('--enable-mcp-server')
    expect(args).toContain('projectOnly')
  })
})

describe('REQ-5 安全底线：deny 规则', () => {
  it('RoleConfig 支持 denyRules 并输出 --deny-tool', () => {
    const cfg = roleConfig({ denyRules: ['shell(git push)'] } as unknown as Partial<RoleConfig>)
    const args = buildArgs(request('worker', { roleConfig: cfg }))
    expect(args).toContain('--deny-tool')
    expect(args).toContain('shell(git push)')
  })
})

describe('REQ-7 所有 agent 错误都要能一键 retry', () => {
  it('LarkPort 需要错误卡片出口', () => {
    const ports = fs.readFileSync(path.join(REPO, 'src/domain/ports.ts'), 'utf8')
    expect(ports).toContain('sendErrorCard')
  })

  it('错误分类模块存在并能给出可重试判定', async () => {
    const mod = await importOptional('../../src/agents/error-recovery.ts')
    expect(mod, '缺少 src/agents/error-recovery.ts').not.toBeNull()
    const classify = mod?.['classifyError']
    expect(typeof classify).toBe('function')
  })

  it('token 用尽要归为可重试，并带用户可读原因', async () => {
    const mod = await importOptional('../../src/agents/error-recovery.ts')
    const classify = mod?.['classifyError'] as
      | ((input: { exitCode: number | null; stderr: string; errors: string[]; timedOut: boolean }) => {
          kind: string
          retryable: boolean
          reason: string
        })
      | undefined
    expect(typeof classify).toBe('function')
    const verdict = classify?.({
      exitCode: 1,
      stderr: 'Error: quota exceeded: token limit reached',
      errors: [],
      timedOut: false,
    })
    expect(verdict?.kind).toBe('token_exhausted')
    expect(verdict?.retryable).toBe(true)
    expect(verdict?.reason.length).toBeGreaterThan(0)
  })

  it('错误卡片必须带一键 retry 动作', async () => {
    const mod = await importOptional('../../src/agents/error-recovery.ts')
    const build = mod?.['buildErrorCard'] as
      | ((input: { taskId: string; kind: string; reason: string }) => {
          title: string
          actions: Array<{ id: string; label: string }>
        })
      | undefined
    expect(typeof build).toBe('function')
    const card = build?.({ taskId: 't1', kind: 'token_exhausted', reason: '额度用尽' })
    expect(card?.actions.map((a) => a.id)).toContain('retry')
  })
})
