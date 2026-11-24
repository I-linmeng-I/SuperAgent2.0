/**
 * G. CAP —— 能力面 → 工具集（2 条，离线）。
 *
 * 对应 docs/test/harness-copilot.md 的 CAP-01..CAP-02。
 * fail closed：角色未声明能力面时产出空集，绝不默认放开。
 */

import { describe, expect, it } from 'vitest'

import { toToolArray, toToolSet } from '../../src/agents/capability.js'

import { expectHarnessError } from './helpers.js'

describe('CAP 能力面转换', () => {
  it('CAP-01 capabilities → ToolSet → toArray() 与声明一致', () => {
    const tools = toToolSet({
      builtIn: ['bash', 'read'],
      custom: ['my_tool'],
      mcp: ['github'],
    })
    const array = tools.toArray()

    // 顺序固定 builtIn → custom → mcp
    expect(array).toEqual(['builtin:bash', 'builtin:read', 'custom:my_tool', 'mcp:github'])

    // toToolArray 与 toToolSet().toArray() 恒等
    expect(
      toToolArray({ builtIn: ['bash', 'read'], custom: ['my_tool'], mcp: ['github'] }),
    ).toEqual(array)
  })

  it('CAP-02 角色缺省 capabilities → fail closed，产出空集', () => {
    expect(toToolSet(undefined).toArray()).toEqual([])
    expect(toToolArray(undefined)).toEqual([])
    expect(toToolArray()).toEqual([])

    // 空对象声明同样产出空集
    expect(toToolArray({})).toEqual([])
  })
})

describe('CAP 辅助边界', () => {
  it('非法工具名 → 包成 HarnessError，code=invalid-options', () => {
    expectHarnessError(() => toToolSet({ builtIn: ['bad name!'] }), 'invalid-options')
  })

  it('通配符 * 被接受', () => {
    expect(toToolArray({ builtIn: ['*'] })).toEqual(['builtin:*'])
  })

  it('toArray() 返回防御性拷贝', () => {
    const tools = toToolSet({ builtIn: ['bash'] })
    const first = tools.toArray()
    first.push('mutated')
    expect(tools.toArray()).toEqual(['builtin:bash'])
  })
})
