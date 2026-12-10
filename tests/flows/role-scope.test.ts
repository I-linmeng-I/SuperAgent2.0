import { describe, expect, it } from 'vitest'
import type { WorkflowRole } from '../../src/flows/lifecycle.js'
import { renderRoleScope } from '../../src/flows/role-scope.js'

const CHAIN: WorkflowRole[] = [
  {
    role: 'design',
    isEntry: true,
    expectedOutput: '给出方案并等用户确认；用户认可后即交给 coder',
    handsOffTo: ['coder'],
    maxRejectRounds: 0,
  },
  {
    role: 'coder',
    isEntry: false,
    expectedOutput: '按方案改代码并跑验证',
    handsOffTo: ['reviewer'],
    maxRejectRounds: 2,
  },
  {
    role: 'reviewer',
    isEntry: false,
    expectedOutput: '只读审查并给放行或打回结论',
    handsOffTo: [],
    maxRejectRounds: 2,
  },
]

describe('renderRoleScope 多角色工作流本棒边界', () => {
  it('初始化任务或单角色工作流返回空串，不叠多余文案', () => {
    expect(renderRoleScope({ workflow: CHAIN, role: 'design', bootstrap: true })).toBe('')
    expect(renderRoleScope({ workflow: [CHAIN[0]!], role: 'design' })).toBe('')
    expect(renderRoleScope({ workflow: CHAIN, role: 'unknown' })).toBe('')
  })

  it('入口/中间角色：第一人称说明下游交接对象，并提示放行时不带等待用户确认标记', () => {
    const text = renderRoleScope({ workflow: CHAIN, role: 'design' })
    expect(text).toContain('我这一棒扮演「design」')
    expect(text).toContain('入口角色')
    expect(text).toContain('下游角色「coder」')
    expect(text).toContain('不再加「等待用户确认：…」')
    expect(text).not.toMatch(/你这一棒|不要替下游/)
  })

  it('收尾角色（无下游）：明确为最后一棒、无需再交接', () => {
    const text = renderRoleScope({ workflow: CHAIN, role: 'reviewer' })
    expect(text).toContain('我这一棒扮演「reviewer」')
    expect(text).toContain('收尾角色')
    expect(text).toContain('最后一棒，没有下游角色')
  })
})
