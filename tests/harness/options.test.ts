/**
 * A. OPT —— 选项构造（8 条，离线）。
 *
 * 对应 docs/test/harness-copilot.md 的 OPT-01..OPT-08。
 */

import { describe, expect, it } from 'vitest'
import { ToolSet } from '@microsoft/copilot-sdk'

import {
  buildSessionOptions,
  toToolArray,
  validateInference,
  validateSessionName,
} from '../../src/harness/copilot/options.js'
import type { InferenceSpec } from '../../src/harness/types.js'

import { expectHarnessError, inference } from './helpers.js'

/** `CreateSessionOptions.tools` 的结构视图，便于断言。 */
interface ToolsShape {
  availableTools?: string[]
  excludedTools?: string[]
}

function toolsOf(options: ReturnType<typeof buildSessionOptions>): ToolsShape {
  return options.tools as unknown as ToolsShape
}

describe('OPT 选项构造', () => {
  it('OPT-01 mode:"empty" 下不给 availableTools → invalid-options', () => {
    expectHarnessError(() => buildSessionOptions({}, inference), 'invalid-options')
  })

  it('OPT-02 availableTools 传 ToolSet 实例 → 转成 string[]，元素与 toArray() 一致', () => {
    const toolSet = new ToolSet()
    toolSet.addBuiltIn(['bash', 'read'])
    toolSet.addCustom('my_tool')

    const options = buildSessionOptions({ availableTools: toolSet }, inference)
    const expected = toolSet.toArray()

    expect(expected.length).toBeGreaterThan(0)
    expect(toolsOf(options).availableTools).toEqual(expected)
    expect(Array.isArray(toolsOf(options).availableTools)).toBe(true)
  })

  it('OPT-03 availableTools 传裸 string[] → 原样透传，不重排', () => {
    const raw = ['builtin:read', 'builtin:bash', 'custom:my_tool']
    const options = buildSessionOptions({ availableTools: raw }, inference)

    expect(toolsOf(options).availableTools).toEqual(raw)
    // 原数组未被就地重排
    expect(raw).toEqual(['builtin:read', 'builtin:bash', 'custom:my_tool'])
    // 是拷贝，不是同一引用
    expect(toolsOf(options).availableTools).not.toBe(raw)
  })

  it('OPT-04 availableTools + excludedTools 同时给 → 两者都保留，互不覆盖', () => {
    const options = buildSessionOptions(
      { availableTools: ['builtin:bash'], excludedTools: ['builtin:write'] },
      inference,
    )
    const tools = toolsOf(options)

    expect(tools.availableTools).toEqual(['builtin:bash'])
    expect(tools.excludedTools).toEqual(['builtin:write'])
  })

  it('OPT-05 BYOK 单 provider 单模型 → 产出 providers/models/defaultProvider 三件套', () => {
    const options = buildSessionOptions({ availableTools: [] }, inference)

    expect(options.inference.providers).toHaveLength(1)
    expect(options.inference.models).toHaveLength(1)
    expect(options.inference.defaultProvider).toBe('deepseek')
    expect(options.inference.providers[0]?.name).toBe('deepseek')
    expect(options.inference.providers[0]?.baseUrl).toBe('https://api.deepseek.com/v1')
    expect(options.inference.models[0]?.id).toBe('deepseek-flash')
    expect(options.inference.models[0]?.provider).toBe('deepseek')
  })

  it('软件订阅：保留 CAPI、不注入 BYOK，只选模型与思考强度', () => {
    const options = buildSessionOptions(
      { availableTools: [] },
      {
        providers: [],
        models: [],
        defaultProvider: '',
        subscription: { model: 'auto', reasoningEffort: 'medium' },
      },
    )

    expect(options.github).toBeUndefined()
    expect(options.model).toBe('auto')
    expect(options.inference.providers).toBeUndefined()
    expect(options.inference.models).toBeUndefined()
    expect(options.inference.defaultProvider).toBeUndefined()
    expect(options.inference.reasoningEffort).toBe('medium')
  })

  it('OPT-05b 模型的 contextLength 同值透传到 maxContextWindowTokens 与 maxPromptTokens', () => {
    const withLimit: InferenceSpec = {
      ...inference,
      models: [{ id: 'deepseek-flash', provider: 'deepseek', name: 'Flash', contextLength: 8192 }],
    }
    const options = buildSessionOptions({ availableTools: [] }, withLimit)
    expect(options.inference.models[0]?.maxContextWindowTokens).toBe(8192)
    expect(options.inference.models[0]?.maxPromptTokens).toBe(8192)
    expect(options.inference.models[0]?.name).toBe('Flash')
  })

  it('OPT-05c 未声明 contextLength 时不写上下文字段，且永不写 maxOutputTokens', () => {
    const options = buildSessionOptions({ availableTools: [] }, inference)
    expect(options.inference.models[0]).not.toHaveProperty('maxContextWindowTokens')
    expect(options.inference.models[0]).not.toHaveProperty('maxPromptTokens')
    expect(options.inference.models[0]).not.toHaveProperty('maxOutputTokens')
  })

  it('OPT-06 BYOK 缺 defaultProvider → invalid-options', () => {    const broken: InferenceSpec = { ...inference, defaultProvider: '' }
    expectHarnessError(() => buildSessionOptions({ availableTools: [] }, broken), 'invalid-options')
    expectHarnessError(() => validateInference(broken), 'invalid-options')
  })

  it('OPT-07 defaultProvider 指向不存在的 provider → invalid-options', () => {
    const broken: InferenceSpec = { ...inference, defaultProvider: 'nonexistent' }
    expectHarnessError(() => buildSessionOptions({ availableTools: [] }, broken), 'invalid-options')
    expectHarnessError(() => validateInference(broken), 'invalid-options')
  })

  it('OPT-08 provider 缺 baseUrl → invalid-options', () => {
    const broken: InferenceSpec = {
      ...inference,
      providers: [{ name: 'deepseek', type: 'openai', baseUrl: '' }],
    }
    expectHarnessError(() => buildSessionOptions({ availableTools: [] }, broken), 'invalid-options')
    expectHarnessError(() => validateInference(broken), 'invalid-options')
  })
})

describe('OPT 辅助导出', () => {
  it('toToolArray 归一化裸数组与工具集对象', () => {
    expect(toToolArray(['a', 'b'])).toEqual(['a', 'b'])

    const toolSet = new ToolSet()
    toolSet.addBuiltIn('bash')
    expect(toToolArray(toolSet)).toEqual(toolSet.toArray())
  })

  it('validateSessionName 接受合法名字', () => {
    expect(() => validateSessionName('coder')).not.toThrow()
    expect(() => validateSessionName('a'.repeat(100))).not.toThrow()
  })
})

describe('OPT 客户端 mode（工人构造路径）', () => {
  it('OPT-09 coding-agent 下可省略 availableTools 且不写 tools 字段', () => {
    const options = buildSessionOptions({}, inference, 'coding-agent')
    expect(options.tools).toBeUndefined()
  })

  it('OPT-10 coding-agent 下显式给 availableTools 仍会透传', () => {
    const options = buildSessionOptions({ availableTools: ['builtin:bash'] }, inference, 'coding-agent')
    expect(toolsOf(options).availableTools).toEqual(['builtin:bash'])
  })

  it('OPT-11 empty 下缺 availableTools 仍报错（不能因 mode 参数消失而放宽）', () => {
    expectHarnessError(() => buildSessionOptions({}, inference, 'empty'), 'invalid-options')
  })

  it('OPT-12 enableConfigDiscovery 透传到会话选项', () => {
    const enabled = buildSessionOptions(
      { availableTools: [], enableConfigDiscovery: true },
      inference,
    )
    expect((enabled as unknown as { enableConfigDiscovery?: boolean }).enableConfigDiscovery).toBe(
      true,
    )

    const omitted = buildSessionOptions({ availableTools: [] }, inference)
    expect(
      (omitted as unknown as { enableConfigDiscovery?: boolean }).enableConfigDiscovery,
    ).toBeUndefined()
  })

  it('OPT-13 createClient 默认 empty，显式 coding-agent 时句柄暴露该模式', async () => {
    const { createClient } = await import('../../src/harness/copilot/client.js')
    const empty = createClient({ baseDirectory: 'C:/tmp/sa2-opt-empty' })
    expect(empty.mode).toBe('empty')

    const coding = createClient({ baseDirectory: 'C:/tmp/sa2-opt-coding', mode: 'coding-agent' })
    expect(coding.mode).toBe('coding-agent')
  })
})

describe('OPT 思考强度（reasoningEffort）', () => {
  interface InferenceShape {
    reasoningEffort?: string
    models: Array<{ capabilities?: unknown }>
  }

  it('模型声明 reasoningEffort → 写会话级字段并声明模型能力', () => {
    const withReasoning: InferenceSpec = {
      ...inference,
      models: [{ id: 'deepseek-flash', provider: 'deepseek', reasoningEffort: 'none' }],
    }
    const options = buildSessionOptions(
      { model: 'deepseek-flash', availableTools: [] },
      withReasoning,
    )
    const spec = options.inference as unknown as InferenceShape

    expect(spec.reasoningEffort).toBe('none')
    // 不声明支持的话 SDK 会把 BYOK 模型上的这个值当无效丢掉
    expect(spec.models[0]!.capabilities).toEqual({ supports: { reasoningEffort: true } })
  })

  it('未声明 → 两者都不写（交给 provider 默认，不等于「不思考」）', () => {
    const options = buildSessionOptions({ model: 'deepseek-flash', availableTools: [] }, inference)
    const spec = options.inference as unknown as InferenceShape

    expect(spec.reasoningEffort).toBeUndefined()
    expect(spec.models[0]!.capabilities).toBeUndefined()
  })
})

describe('OPT 禁用的 MCP server', () => {
  interface McpShape {
    mcp?: { disabledServers?: string[] }
  }

  it('disabledMcpServers → mcp.disabledServers（拷贝，不共享入参数组）', () => {
    const list = ['unity']
    const options = buildSessionOptions({ availableTools: [], disabledMcpServers: list }, inference)
    const mcp = (options as unknown as McpShape).mcp

    expect(mcp).toEqual({ disabledServers: ['unity'] })
    expect(mcp!.disabledServers).not.toBe(list)
  })

  it('未设 / 空数组 → 不写 mcp 字段', () => {
    expect('mcp' in buildSessionOptions({ availableTools: [] }, inference)).toBe(false)
    expect(
      'mcp' in buildSessionOptions({ availableTools: [], disabledMcpServers: [] }, inference),
    ).toBe(false)
  })
})
