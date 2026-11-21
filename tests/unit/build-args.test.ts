/** buildArgs：参数拼装契约。依据 `copilot --help`（1.0.112）实测。 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  buildArgs,
  CliConfigError,
  REASONING_LEVELS,
  resolveForemanAgentsDir,
  type CliRunRequest,
  type RoleConfig,
} from '../../src/cli/spawn.js'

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

function request(over: Partial<CliRunRequest> = {}): CliRunRequest {
  return {
    role: 'worker',
    cwd: process.cwd(),
    instruction: 'do it',
    roleConfig: roleConfig(),
    ...over,
  }
}

describe('基础参数', () => {
  it('固定参数顺序与取值', () => {
    expect(buildArgs(request())).toEqual([
      '--output-format',
      'json',
      '--no-color',
      '--no-auto-update',
      '--no-ask-user',
      '--disable-builtin-mcps',
      '--model',
      'deepseek-flash',
      '--reasoning-effort',
      'medium',
    ])
  })

  it('不传 -p / -C：指令走 stdin，cwd 走 spawn 选项', () => {
    const args = buildArgs(request())
    expect(args).not.toContain('-p')
    expect(args).not.toContain('--prompt')
    expect(args).not.toContain('-C')
  })

  it('sessionId 与 usageFile 透传', () => {
    const args = buildArgs(request({ sessionId: 'abc-123', usageFile: 'C:\\tmp\\usage.json' }))
    expect(args.slice(-4)).toEqual(['--session-id', 'abc-123', '--usage-output-file', 'C:\\tmp\\usage.json'])
  })
})

describe('reasoning 校验', () => {
  it('7 档全部接受', () => {
    for (const level of REASONING_LEVELS) {
      expect(() => buildArgs(request({ roleConfig: roleConfig({ reasoning: level }) }))).not.toThrow()
    }
  })

  it('未知档位抛 CliConfigError 且标注角色', () => {
    try {
      buildArgs(request({ role: 'planner', roleConfig: roleConfig({ reasoning: 'ultra' as never }) }))
      expect.unreachable('应当抛错')
    } catch (error) {
      expect(error).toBeInstanceOf(CliConfigError)
      expect((error as CliConfigError).role).toBe('planner')
      expect((error as CliConfigError).message).toContain('ultra')
    }
  })
})

describe('工具可见性与授权', () => {
  it('tools 非空时输出 --available-tools 变参', () => {
    const args = buildArgs(
      request({ roleConfig: roleConfig({ tools: ['read', 'write'], allowRules: ['read'] }) }),
    )
    const at = args.indexOf('--available-tools')
    expect(at).toBeGreaterThan(-1)
    expect(args.slice(at + 1, at + 3)).toEqual(['read', 'write'])
  })

  it('allowRules 每条一个 --allow-tool', () => {
    const args = buildArgs(request({ roleConfig: roleConfig({ allowRules: ['read', 'shell(echo:*)'] }) }))
    expect(args.filter((a) => a === '--allow-tool')).toHaveLength(2)
    expect(args).toContain('shell(echo:*)')
  })

  it('allowAll 输出 --allow-all-tools', () => {
    const args = buildArgs(request({ roleConfig: roleConfig({ tools: ['read'], allowAll: true }) }))
    expect(args).toContain('--allow-all-tools')
  })

  it('限制工具却没有任何 allow 规则时提前报错（非交互模式会全拒）', () => {
    expect(() => buildArgs(request({ roleConfig: roleConfig({ tools: ['read'] }) }))).toThrowError(/allow/)
  })

  it('不限制工具且无 allow 规则时不报错', () => {
    expect(() => buildArgs(request({ roleConfig: roleConfig({ tools: [] }) }))).not.toThrow()
  })
})

describe('自定义 agent 与目录隔离', () => {
  it('包工头：输出 --agent 与绝对路径 --add-dir', () => {
    const dir = path.join(os.tmpdir(), 'foreman-agents')
    const args = buildArgs(
      request({
        role: 'planner',
        agentsDir: dir,
        roleConfig: roleConfig({ agent: { name: 'planner' } }),
      }),
    )
    expect(args).toContain('--agent')
    expect(args).toContain('planner')
    expect(args).toContain('--add-dir')
    expect(args).toContain(dir)
    expect(path.isAbsolute(dir)).toBe(true)
  })

  it('工人：只给 --agent，绝不给 --add-dir（不加载包工头定义）', () => {
    const args = buildArgs(
      request({
        role: 'worker',
        agentsDir: path.join(os.tmpdir(), 'foreman-agents'),
        roleConfig: roleConfig({ agent: { name: 'coder' } }),
      }),
    )
    expect(args).toContain('--agent')
    expect(args).not.toContain('--add-dir')
  })

  it('没有 agent 时不输出任何 agent 参数', () => {
    const args = buildArgs(request({ role: 'router', roleConfig: roleConfig() }))
    expect(args).not.toContain('--agent')
    expect(args).not.toContain('--add-dir')
  })

  it('DEFECT P2-8: 包工头 agent 目录必须真实存在', () => {
    expect(fs.existsSync(path.join(resolveForemanAgentsDir(), '.github', 'agents'))).toBe(true)
  })
})
