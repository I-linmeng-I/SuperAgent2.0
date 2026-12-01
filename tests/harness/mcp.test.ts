/**
 * MCP 启用政策（`src/harness/mcp.ts`）。
 *
 * 定于 2026-11-30：
 * - `router` / `planner` / `memory`：MCP **全禁**（输入全由交接包注入）；
 * - `worker`：按 `workerMcpServers` 白名单，`undefined` = 除全局禁用外全开。
 *
 * 为什么是「禁用补集」而不是「启用清单」：SDK 的 `mcp.servers = {}` 拦不住发现来的
 * server，只有 `disabledServers` 生效（`docs/test/harness-byok.md`）。
 */

import { describe, expect, it } from 'vitest'

import {
  MCP_FORBIDDEN_ROLES,
  assertManagerMcpGuarded,
  disabledServersFor,
} from '../../src/harness/mcp.js'

const ALL = ['blender', 'comfy', 'github', 'unity']

describe('MCP 政策：包工头与记忆归纳全禁', () => {
  it('router / planner / memory 在禁用列表里', () => {
    expect([...MCP_FORBIDDEN_ROLES].sort()).toEqual(['memory', 'planner', 'router'])
  })

  it('三个角色都禁用发现到的全部 server', () => {
    for (const role of ['router', 'planner', 'memory'] as const) {
      expect(disabledServersFor({ role, all: ALL })).toEqual([...ALL].sort())
    }
  })

  it('叠加全局禁用（去重、排序）', () => {
    expect(
      disabledServersFor({ role: 'planner', all: ['unity', 'github'], globallyDisabled: ['unity'] }),
    ).toEqual(['github', 'unity'])
  })

  it('清单为空时仍保住全局禁用（不是「什么都不禁」）', () => {
    expect(disabledServersFor({ role: 'planner', all: [], globallyDisabled: ['unity'] })).toEqual([
      'unity',
    ])
    expect(disabledServersFor({ role: 'planner', all: [] })).toEqual([])
  })
})

describe('MCP 政策：工人按白名单', () => {
  it('未设（undefined）= 只叠加全局禁用，不清洗名单外的', () => {
    expect(disabledServersFor({ role: 'worker', all: ALL })).toEqual([])
    expect(
      disabledServersFor({ role: 'worker', all: ALL, globallyDisabled: ['unity'] }),
    ).toEqual(['unity'])
  })

  it('空数组 = 全禁', () => {
    expect(disabledServersFor({ role: 'worker', all: ALL, workerEnabled: [] })).toEqual(
      [...ALL].sort(),
    )
  })

  it('白名单外的全部禁用，名单内的保留', () => {
    expect(
      disabledServersFor({ role: 'worker', all: ALL, workerEnabled: ['github', 'comfy'] }),
    ).toEqual(['blender', 'unity'])
  })

  it('白名单里但发现不到的名字也禁用（写错名不静默全开）', () => {
    expect(
      disabledServersFor({ role: 'worker', all: ['github'], workerEnabled: ['github', '拼错了'] }),
    ).toEqual(['拼错了'])
  })

  it('空白项被忽略', () => {
    expect(
      disabledServersFor({ role: 'worker', all: ['github'], workerEnabled: [' github ', '  '] }),
    ).toEqual([])
  })

  it('白名单与全局禁用冲突时以禁用为准', () => {
    expect(
      disabledServersFor({
        role: 'worker',
        all: ['github', 'unity'],
        workerEnabled: ['github', 'unity'],
        globallyDisabled: ['unity'],
      }),
    ).toEqual(['unity'])
  })
})

describe('MCP 清单降级：包工头宁可拒绝开工', () => {
  it('未降级 → 任何角色都不抛', () => {
    for (const role of ['router', 'planner', 'worker', 'memory']) {
      expect(() => assertManagerMcpGuarded({ role, degraded: false })).not.toThrow()
    }
  })

  it('降级 + 包工头角色 → 抛 runtime（MCP 全禁失效，拒绝启动）', () => {
    for (const role of ['router', 'planner', 'memory']) {
      expect(() => assertManagerMcpGuarded({ role, degraded: true })).toThrowError(
        /MCP 清单获取失败/,
      )
    }
  })

  it('降级 + 工人 → 不抛（工人本来就按白名单，不靠全禁）', () => {
    expect(() => assertManagerMcpGuarded({ role: 'worker', degraded: true })).not.toThrow()
  })

  it('错误码是 runtime，且消息里带上失败原因', () => {
    try {
      assertManagerMcpGuarded({ role: 'planner', degraded: true, error: 'rpc timeout' })
      expect.unreachable('应当抛错')
    } catch (error) {
      expect((error as { code?: string }).code).toBe('runtime')
      expect((error as Error).message).toContain('rpc timeout')
    }
  })
})
