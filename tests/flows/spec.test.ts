/**
 * ORC-PORT-04 / ORC-PORT-05：`SessionSpec` 编译（docs/orchestration.md §2.3 / §6.2）。
 */

import { describe, expect, it } from 'vitest'

import { HarnessError } from '../../src/domain/errors.js'
import { compileSessionSpec, RESTATE_READONLY_TOOLS } from '../../src/flows/spec.js'

const cwd = {
  projectRoot: 'D:/data/projects',
  taskRoot: 'D:/data/projects/p1/t1',
  worktreeRoot: 'D:/wt/p1/t1',
}

describe('ORC-PORT-04 availableTools 在两种 mode 下语义相反', () => {
  it('工人 tools 为空 → 省略 availableTools（coding-agent 下省略 = 全开）', () => {
    const spec = compileSessionSpec({ role: 'worker', cwd })
    expect('availableTools' in spec).toBe(false)
  })

  it('工人 tools 只含 * → 省略', () => {
    const spec = compileSessionSpec({ role: 'worker', cwd, tools: ['*'] })
    expect('availableTools' in spec).toBe(false)
  })

  it('工人 tools 是具体清单 → 原样传入', () => {
    const spec = compileSessionSpec({ role: 'worker', cwd, tools: ['read_file', 'edit'] })
    expect(spec.availableTools).toEqual(['read_file', 'edit'])
  })

  it('包工头 tools 为空 → 空数组（empty 下 = 零工具）', () => {
    const spec = compileSessionSpec({ role: 'planner', cwd })
    expect(spec.availableTools).toEqual([])
  })

  it('决策角色忽略项目工具清单并关闭配置发现', () => {
    for (const role of ['router', 'planner', 'memory'] as const) {
      const spec = compileSessionSpec({ role, cwd, tools: ['read_file', '*'] })
      expect(spec.availableTools).toEqual([])
      expect(spec.enableConfigDiscovery).toBe(false)
    }
  })
})

describe('ORC-PORT-05 SessionSpec 与 §6.2 表逐字段一致', () => {  it('router：projectRoot cwd + 显式跳过自定义指令 + 不开文件捕获', () => {
    const spec = compileSessionSpec({ role: 'router', cwd, sessionId: 'sess_r' })
    expect(spec.workingDirectory).toBe(cwd.projectRoot)
    expect(spec.skipCustomInstructions).toBe(true)
    expect(spec.trackFileChanges).toBe(false)
    expect(spec.enableConfigDiscovery).toBe(false)
    // headless：没有审批人，assisted 下请求一律被拒（2026-11-30）
    expect(spec.permissionMode).toBe('allow-all')
    expect(spec.sessionId).toBe('sess_r')
  })

  it('planner：taskRoot cwd', () => {
    const spec = compileSessionSpec({ role: 'planner', cwd })
    expect(spec.workingDirectory).toBe(cwd.taskRoot)
    expect(spec.skipCustomInstructions).toBe(true)
  })

  it('memory：projectRoot cwd', () => {
    const spec = compileSessionSpec({ role: 'memory', cwd })
    expect(spec.workingDirectory).toBe(cwd.projectRoot)
    expect(spec.skipCustomInstructions).toBe(true)
  })

  it('worker：worktree cwd + 读目标仓库指令 + 首轮起捕获文件变更', () => {
    const spec = compileSessionSpec({ role: 'worker', cwd })
    expect(spec.workingDirectory).toBe(cwd.worktreeRoot)
    expect(spec.skipCustomInstructions).toBe(false)
    expect(spec.trackFileChanges).toBe(true)
    // headless 会话没有审批人：assisted 下写盘一律被拒（2026-11-30 实测）
    expect(spec.permissionMode).toBe('allow-all')
  })

  it('复述短轮把工人工具面收窄为只读', () => {
    const spec = compileSessionSpec({ role: 'worker', cwd, restate: true })
    expect(spec.availableTools).toEqual([...RESTATE_READONLY_TOOLS])
  })

  it('缺 cwd 时抛 HarnessError(invalid-options)', () => {
    expect(() => compileSessionSpec({ role: 'worker', cwd: { projectRoot: 'p' } })).toThrow(
      HarnessError,
    )
    expect(() => compileSessionSpec({ role: 'planner', cwd: { projectRoot: 'p' } })).toThrow(
      HarnessError,
    )
  })
})

describe('角色正文注入模式', () => {
  it('planner 用 replace（独占 system，零工具裁决者）', () => {
    const spec = compileSessionSpec({ role: 'planner', cwd, systemPrompt: '正文' })
    expect(spec.systemMessage).toEqual({ mode: 'replace', content: '正文' })
  })

  it('其余角色用 append（保留 SDK 原 system 的工具规范）', () => {
    for (const role of ['router', 'worker', 'memory'] as const) {
      const spec = compileSessionSpec({ role, cwd, systemPrompt: '正文' })
      expect(spec.systemMessage).toEqual({ mode: 'append', content: '正文' })
    }
  })

  it('没传正文 / 空白 → 不写该字段', () => {
    expect('systemMessage' in compileSessionSpec({ role: 'planner', cwd })).toBe(false)
    expect('systemMessage' in compileSessionSpec({ role: 'planner', cwd, systemPrompt: '   ' })).toBe(
      false,
    )
  })
})

describe('禁用的 MCP server 透传', () => {
  it('四个角色都带上 disabledMcpServers', () => {
    for (const role of ['router', 'planner', 'worker', 'memory'] as const) {
      const spec = compileSessionSpec({ role, cwd, disabledMcpServers: ['unity'] })
      expect(spec.disabledMcpServers).toEqual(['unity'])
    }
  })

  it('未设 / 空数组 → 不写该字段（不干预发现）', () => {
    expect('disabledMcpServers' in compileSessionSpec({ role: 'worker', cwd })).toBe(false)
    expect('disabledMcpServers' in compileSessionSpec({ role: 'worker', cwd, disabledMcpServers: [] })).toBe(
      false,
    )
  })
})
