/** buildEnv：BYOK 环境变量契约。依据 `copilot help providers-env`。 */

import { describe, expect, it } from 'vitest'

import { buildEnv, type RoleConfig } from '../../src/cli/spawn.js'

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

describe('清理父进程残留', () => {
  it('删除全部 COPILOT_* 变量，避免 BYOK 被别处配置覆盖', () => {
    const base = {
      PATH: 'x',
      COPILOT_PROVIDERS_CONFIG: 'C:\\somewhere\\providers.json',
      COPILOT_PROVIDER_API_KEY: 'stale',
      COPILOT_PROVIDER_API_KEY_COMMAND: 'stale',
      COPILOT_PROVIDER_BASE_URL: 'https://stale',
      COPILOT_MODEL: 'stale-model',
    }
    const env = buildEnv(roleConfig(), base)
    expect(env['COPILOT_PROVIDERS_CONFIG']).toBeUndefined()
    expect(env['COPILOT_PROVIDER_API_KEY_COMMAND']).toBeUndefined()
    expect(env['COPILOT_PROVIDER_BASE_URL']).toBe('https://example.test/v1')
    expect(env['COPILOT_MODEL']).toBe('deepseek-flash')
  })

  it('保留无关环境变量', () => {
    const env = buildEnv(roleConfig(), { PATH: 'x', HOME: 'y' })
    expect(env['PATH']).toBe('x')
    expect(env['HOME']).toBe('y')
  })
})

describe('写入本角色配置', () => {
  it('baseUrl / type / model / apiKey', () => {
    const env = buildEnv(roleConfig())
    expect(env['COPILOT_PROVIDER_BASE_URL']).toBe('https://example.test/v1')
    expect(env['COPILOT_PROVIDER_TYPE']).toBe('openai')
    expect(env['COPILOT_MODEL']).toBe('deepseek-flash')
    expect(env['COPILOT_PROVIDER_API_KEY']).toBe('sk-test')
  })

  it('没有 apiKey 时不写该变量（本地模型无需 key）', () => {
    const env = buildEnv(roleConfig({ provider: { baseUrl: 'http://127.0.0.1:1234/v1', type: 'openai' } }))
    expect(env['COPILOT_PROVIDER_API_KEY']).toBeUndefined()
    expect(env['COPILOT_PROVIDER_BASE_URL']).toBe('http://127.0.0.1:1234/v1')
  })

  it('不修改传入的 base 对象', () => {
    const base: NodeJS.ProcessEnv = { PATH: 'x' }
    buildEnv(roleConfig(), base)
    expect(base).toEqual({ PATH: 'x' })
  })
})
