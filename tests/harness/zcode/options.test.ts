import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  buildPersonalProviderConfig,
  buildZCodeCreateParams,
  isProviderSupportedByZCode,
  listBuiltinSubscriptionModels,
  lookupBuiltinReasoningValues,
  mapProviderApiType,
  mapReasoningLevel,
  mapToolList,
  mapToolName,
  normalizeMcpServers,
  rememberProbedSubscriptionProviders,
  resolveSubscriptionProviderId,
  zcodeProviderId,
} from '../../../src/harness/zcode/options.js'
import type { InferenceSpec } from '../../../src/harness/types.js'
import { expectHarnessError, inference } from '../helpers.js'

describe('zcode/options 翻译与校验', () => {
  it('工具名映射：内建 5 项转 ZCode 名，MCP 与未知工具原样透传并去重', () => {
    expect(mapToolName('view')).toBe('Read')
    expect(mapToolName('glob')).toBe('Glob')
    expect(mapToolName('grep')).toBe('Grep')
    expect(mapToolName('edit')).toBe('Edit')
    expect(mapToolName('bash')).toBe('Bash')
    expect(mapToolName('mcp__github__list_issues')).toBe('mcp__github__list_issues')

    expect(mapToolList(['view', 'glob', 'Read', 'mcp__s__t', 'bash'])).toEqual([
      'Read',
      'Glob',
      'mcp__s__t',
      'Bash',
    ])
  })

  it('Provider 映射：openai/anthropic 支持，azure/google/winml 明确报 invalid-options', () => {
    expect(mapProviderApiType({ name: 'p1', baseUrl: 'https://a.test/v1' })).toBe(
      'openai-chat-completions',
    )
    expect(mapProviderApiType({ name: 'p2', type: 'openai', baseUrl: 'https://a.test/v1' })).toBe(
      'openai-chat-completions',
    )
    expect(mapProviderApiType({ name: 'p3', type: 'anthropic', baseUrl: 'https://a.test' })).toBe(
      'anthropic-messages',
    )

    expect(isProviderSupportedByZCode(undefined)).toBe(true)
    expect(isProviderSupportedByZCode('openai')).toBe(true)
    expect(isProviderSupportedByZCode('anthropic')).toBe(true)
    expect(isProviderSupportedByZCode('azure')).toBe(false)
    expect(isProviderSupportedByZCode('google')).toBe(false)

    expectHarnessError(
      () => mapProviderApiType({ name: 'az', type: 'azure', baseUrl: 'https://az.test' }),
      'invalid-options',
    )
    expectHarnessError(
      () => mapProviderApiType({ name: 'gg', type: 'google', baseUrl: 'https://gg.test' }),
      'invalid-options',
    )
  })

  it('reasoning 映射：none→disabled，有允许值时取最近档，未设时给安全默认', () => {
    expect(mapReasoningLevel('none')).toBe('disabled')
    expect(mapReasoningLevel('minimal')).toBe('low')
    expect(mapReasoningLevel('low')).toBe('low')
    expect(mapReasoningLevel('medium')).toBe('high')
    expect(mapReasoningLevel('high')).toBe('high')
    expect(mapReasoningLevel(undefined)).toBeUndefined()

    const allowed = ['disabled', 'low', 'high', 'max'] as const
    expect(mapReasoningLevel('none', allowed)).toBe('disabled')
    expect(mapReasoningLevel('minimal', allowed)).toBe('low')
    expect(mapReasoningLevel('medium', allowed)).toBe('low')
    expect(mapReasoningLevel('high', allowed)).toBe('high')
    expect(mapReasoningLevel(undefined, allowed)).toBe('low')

    expect(mapReasoningLevel('none', ['low', 'high', 'max'])).toBe('low')
    expect(mapReasoningLevel('high', ['disabled', 'enabled'])).toBe('enabled')
  })

  it('lookupBuiltinReasoningValues 按顺序 overlay：后匹配的精确规则覆盖前面的 .* 兜底规则', () => {
    const dir = mkdtempSync(join(tmpdir(), 'zcode-builtin-test-'))
    const file = join(dir, 'zcode-builtin.json')
    try {
      writeFileSync(
        file,
        JSON.stringify({
          config: {
            modelConfigRules: {
              modelRules: [
                {
                  modelMatch: '.*',
                  config: { optionSpecs: { reasoningLevel: { values: ['disabled', 'enabled'] } } },
                },
                {
                  modelMatch: '.*deepseek-flash.*',
                  config: {
                    optionSpecs: { reasoningLevel: { values: ['disabled', 'low', 'high', 'max'] } },
                  },
                },
              ],
            },
          },
        }),
        'utf8',
      )

      expect(lookupBuiltinReasoningValues('deepseek-flash', file, 'openai-chat-completions')).toEqual([
        'disabled',
        'low',
        'high',
        'max',
      ])
      expect(lookupBuiltinReasoningValues('unknown-model', file, 'openai-chat-completions')).toEqual([
        'disabled',
        'enabled',
      ])

      const params = buildZCodeCreateParams(
        { workingDirectory: dir, availableTools: [], permissionMode: 'allow-all' },
        {
          ...inference,
          models: [{ id: 'deepseek-flash', provider: 'deepseek', reasoningEffort: 'high' }],
        },
        { mode: 'empty', builtinConfigPath: file },
      )
      expect(params.thoughtLevel).toBe('high')
      expect(params.model?.options?.reasoningLevel).toBe('high')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('buildPersonalProviderConfig 生成合法的 standard-personal 配置', () => {
    const spec: InferenceSpec = {
      providers: [
        {
          name: 'my-openai',
          type: 'openai',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-123',
          headers: { 'X-Custom': '1' },
        },
      ],
      models: [
        {
          id: 'my-model',
          provider: 'my-openai',
          wireModel: 'real-model',
          contextLength: 128_000,
        },
      ],
      defaultProvider: 'my-openai',
    }

    const cfg = buildPersonalProviderConfig(spec)
    expect(cfg.schemaVersion).toBe(1)
    expect(cfg.config.providerConfigRules.providerRules).toEqual([
      {
        providerId: zcodeProviderId('my-openai'),
        providerName: 'my-openai',
        enabled: true,
        config: {
          group: 'standard-personal',
          access: { type: 'api-key', apiKey: 'sk-123' },
          api: {
            type: 'openai-chat-completions',
            baseUrl: 'https://api.example.com/v1',
            headers: { 'X-Custom': '1' },
          },
          personalModelIds: ['real-model'],
        },
      },
    ])
    expect(cfg.config.modelConfigRules.providerModelRules).toEqual([
      {
        providerId: zcodeProviderId('my-openai'),
        modelId: 'real-model',
        config: {
          enabled: true,
          properties: { contextWindow: 128_000 },
        },
      },
    ])
  })

  it('buildZCodeCreateParams：manager 强制 toolAllowlist: [] 且不带 mcpServers；worker MCP 强制 scope: user', () => {
    const mcpServers = [
      { name: 'github', scope: 'workspace' as const, command: 'npx', args: ['-y', 'gh'], env: [] },
      { name: 'blocked', scope: 'workspace' as const, command: 'npx', args: ['-y', 'b'], env: [] },
    ]

    const mgr = buildZCodeCreateParams(
      {
        workingDirectory: process.cwd(),
        availableTools: [],
        permissionMode: 'allow-all',
      },
      inference,
      { mode: 'empty', mcpServers },
    )
    expect(mgr.mode).toBe('yolo')
    expect(mgr.toolAllowlist).toEqual([])
    expect(mgr.mcpServers).toBeUndefined()

    const worker = buildZCodeCreateParams(
      {
        workingDirectory: process.cwd(),
        availableTools: ['view', 'edit'],
        disabledMcpServers: ['blocked'],
        permissionMode: 'allow-all',
      },
      inference,
      { mode: 'coding-agent', mcpServers },
    )
    expect(worker.toolAllowlist).toEqual(['Read', 'Edit'])
    expect(worker.mcpServers).toEqual([
      { name: 'github', scope: 'user', command: 'npx', args: ['-y', 'gh'], env: [] },
    ])

    expect(normalizeMcpServers(mcpServers, ['github', 'blocked'])).toBeUndefined()
  })

  it('软件订阅：只列账号套餐模型、解析回账号 provider、不注入 personal provider', () => {
    const dir = mkdtempSync(join(tmpdir(), 'zcode-builtin-'))
    const file = join(dir, 'zcode-builtin.json')
    writeFileSync(
      file,
      JSON.stringify({
        config: {
          providerConfigRules: {
            providerRules: [
              {
                providerId: 'account:bigmodel-individual-coding-plan',
                config: {
                  access: { type: 'zhipu-account' },
                  builtinModelIds: ['GLM-5.4', 'GLM-5.3'],
                },
              },
              {
                providerId: 'byok-provider',
                config: { access: { type: 'api-key' }, builtinModelIds: ['not-subscription'] },
              },
            ],
          },
        },
      }),
      'utf8',
    )

    expect(listBuiltinSubscriptionModels(file).map((model) => model.id)).toEqual([
      'GLM-5.4',
      'GLM-5.3',
    ])
    expect(resolveSubscriptionProviderId('GLM-5.3', file)).toBe(
      'account:bigmodel-individual-coding-plan',
    )

    const subscription: InferenceSpec = {
      providers: [],
      models: [],
      defaultProvider: '',
      subscription: { model: 'GLM-5.4' },
    }
    expect(buildPersonalProviderConfig(subscription)).toEqual({
      schemaVersion: 1,
      config: {
        providerConfigRules: { providerRules: [] },
        modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
      },
    })

    const params = buildZCodeCreateParams(
      { workingDirectory: process.cwd(), availableTools: [] },
      subscription,
      { mode: 'empty', builtinConfigPath: file },
    )
    expect(params.model).toEqual({
      providerId: 'account:bigmodel-individual-coding-plan',
      modelId: 'GLM-5.4',
    })
  })

  it('实测探测结果优先于静态映射：resolveSubscriptionProviderId 命中探测到的 provider', () => {
    const dir = mkdtempSync(join(tmpdir(), 'zcode-builtin-probe-'))
    const file = join(dir, 'zcode-builtin.json')
    try {
      writeFileSync(
        file,
        JSON.stringify({
          config: {
            providerConfigRules: {
              providerRules: [
                {
                  providerId: 'account:bigmodel-individual-coding-plan',
                  config: {
                    access: { type: 'zhipu-account' },
                    builtinModelIds: ['GLM-5.4', 'GLM-5.3', 'GLM-5.2'],
                  },
                },
                {
                  providerId: 'account:bigmodel-team-coding-plan',
                  config: {
                    access: { type: 'zhipu-account' },
                    builtinModelIds: ['GLM-5.4', 'GLM-5.3'],
                  },
                },
              ],
            },
          },
        }),
        'utf8',
      )
      try {
        rememberProbedSubscriptionProviders(['account:bigmodel-team-coding-plan'])
        expect(resolveSubscriptionProviderId('GLM-5.4', file)).toBe(
          'account:bigmodel-team-coding-plan',
        )
      } finally {
        rememberProbedSubscriptionProviders([])
      }
      expect(resolveSubscriptionProviderId('GLM-5.2', file)).toBe(
        'account:bigmodel-individual-coding-plan',
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
