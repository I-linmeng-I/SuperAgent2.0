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

  it('OPT-06 BYOK 缺 defaultProvider → invalid-options', () => {
    const broken: InferenceSpec = { ...inference, defaultProvider: '' }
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
