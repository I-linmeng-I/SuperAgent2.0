/**
 * workflow 降级判定（纯函数）：
 * T1 空 / T2 无入口 / T3 悬空交接 / T4 入口角色 .md 丢失。
 *
 * 降级只换角色定义，审计 / 门禁 / 结单链路不受影响 —— 这里只验判定。
 */

import { describe, expect, it } from 'vitest'

import type { MemoryEntry, SourceRef } from '../../src/memory/index.js'
import { BOOTSTRAP_SCRIPT, BOOTSTRAP_WORKFLOW_TITLE } from '../../src/flows/bootstrap.js'
import type { WorkflowRole } from '../../src/flows/lifecycle.js'
import {
  UNIVERSAL_DEFAULT_WORKFLOW,
  applyWorkflowOverride,
  buildBootstrapWorkflowOp,
  buildUniversalDefaultWorkflowOp,
  describeWorkflowFallback,
  isBootstrapPlaceholderWorkflow,
  resolveWorkflow,
} from '../../src/flows/workflow-resolve.js'

function role(over: Partial<WorkflowRole> = {}): WorkflowRole {
  return {
    role: 'writer',
    isEntry: true,
    expectedOutput: '写文档',
    handsOffTo: [],
    maxRejectRounds: 2,
    ...over,
  }
}

describe('WF-RESOLVE 通用默认 workflow', () => {
  it('自指交接：多轮与结单两个出口都在（hands_off_to = [worker]）', () => {
    expect(UNIVERSAL_DEFAULT_WORKFLOW.isEntry).toBe(true)
    expect(UNIVERSAL_DEFAULT_WORKFLOW.role).toBe('worker')
    expect(UNIVERSAL_DEFAULT_WORKFLOW.handsOffTo).toEqual(['worker'])
    expect(UNIVERSAL_DEFAULT_WORKFLOW.maxRejectRounds).toBeGreaterThan(0)
  })
})

describe('WF-OVERRIDE 任务级默认工作流覆盖（/default）', () => {
  it("override = 'default' → 只留通用默认；其他值 → 原样", () => {
    const project = [role({ role: 'writer' }), role({ role: 'checker', isEntry: false })]
    const overridden = applyWorkflowOverride(project, 'default')
    expect(overridden).toHaveLength(1)
    expect(overridden[0]!.role).toBe('worker')
    expect(overridden[0]!.handsOffTo).toEqual(['worker'])

    expect(applyWorkflowOverride(project, undefined)).toEqual(project)
    expect(applyWorkflowOverride(project, 'other')).toEqual(project)
  })

  it('返回副本：改返回值不会污染常量', () => {
    const overridden = applyWorkflowOverride([], 'default')
    overridden[0]!.handsOffTo.push('writer')
    expect(UNIVERSAL_DEFAULT_WORKFLOW.handsOffTo).toEqual(['worker'])
  })
})

describe('WF-RESOLVE 判定', () => {
  it('合法单角色：原样返回，无降级', () => {
    const result = resolveWorkflow({ roles: [role()] })
    expect(result.reasons).toEqual([])
    expect(result.workflow.map((r) => r.role)).toEqual(['writer'])
  })

  it('合法多角色链：原样返回，无降级', () => {
    const result = resolveWorkflow({
      roles: [role({ role: 'writer', handsOffTo: ['checker'] }), role({ role: 'checker', isEntry: false })],
    })
    expect(result.reasons).toEqual([])
    expect(result.workflow).toHaveLength(2)
  })

  it('T1 空 workflow → 降级为通用默认', () => {
    const result = resolveWorkflow({ roles: [] })
    expect(result.reasons).toEqual(['empty'])
    expect(result.workflow).toEqual([
      { ...UNIVERSAL_DEFAULT_WORKFLOW, handsOffTo: ['worker'] },
    ])
  })

  it('T2 无入口角色 → 降级', () => {
    const result = resolveWorkflow({ roles: [role({ isEntry: false })] })
    expect(result.reasons).toEqual(['no-entry'])
    expect(result.workflow).toHaveLength(1)
    expect(result.workflow[0]!.role).toBe('worker')
  })

  it('T3 交接指向不存在的角色 → 降级', () => {
    const result = resolveWorkflow({ roles: [role({ handsOffTo: ['ghost'] })] })
    expect(result.reasons).toEqual(['dangling-handoff'])
  })

  it('T4 入口角色 .md 丢失 → 降级', () => {
    const result = resolveWorkflow({
      roles: [role({ role: 'reviewer' })],
      hasAgentDoc: () => false,
    })
    expect(result.reasons).toEqual(['missing-agent-doc'])
  })

  it('T4 不误伤：.md 存在时不降级', () => {
    const result = resolveWorkflow({
      roles: [role({ role: 'reviewer' })],
      hasAgentDoc: () => true,
    })
    expect(result.reasons).toEqual([])
  })

  it('T4 不查通用默认角色（worker 不需要 .md）', () => {
    const result = resolveWorkflow({
      roles: [role({ role: 'worker' })],
      hasAgentDoc: () => false,
    })
    expect(result.reasons).toEqual([])
  })

  it('未提供 hasAgentDoc 时不做 .md 检查', () => {
    const result = resolveWorkflow({ roles: [role({ role: 'reviewer' })] })
    expect(result.reasons).toEqual([])
  })

  it('多条原因同时命中时全部记录', () => {
    const result = resolveWorkflow({
      roles: [role({ isEntry: false, handsOffTo: ['ghost'] })],
    })
    expect(result.reasons).toEqual(['no-entry', 'dangling-handoff'])
  })
})

describe('WF-RESOLVE 通知文案', () => {
  it('原因拼成中文短语', () => {
    expect(describeWorkflowFallback(['empty', 'dangling-handoff'])).toBe(
      '没有可用的工作流条目；交接目标指向不存在的角色',
    )
  })
})

describe('WF-RESOLVE 初始化占位的替换', () => {
  const REF: SourceRef = {
    kind: 'task_turn',
    project_id: 'p1',
    task_id: 't1',
    turn_seq: 1,
    ts: '2026-01-01T00:00:00.000Z',
  }

  const entry = (extra: Record<string, unknown>): Pick<MemoryEntry, 'extra'> => ({ extra })

  it('expected_output 是剧本 → 认定为初始化占位', () => {
    expect(isBootstrapPlaceholderWorkflow(entry({ expected_output: BOOTSTRAP_SCRIPT }))).toBe(true)
  })

  it('剧本改过之后仍能认出旧条目：bootstrap 标记 / 固定标题', () => {
    // 剧本内容会改，旧条目里存的是改之前的文本
    expect(isBootstrapPlaceholderWorkflow(entry({ bootstrap: true, expected_output: '旧剧本' }))).toBe(
      true,
    )
    expect(
      isBootstrapPlaceholderWorkflow({ extra: { expected_output: '旧剧本' }, title: BOOTSTRAP_WORKFLOW_TITLE }),
    ).toBe(true)
  })

  it('刷新 op：同 key supersede 成当前剧本', () => {
    const op = buildBootstrapWorkflowOp({ entryKey: 'worker', sourceRef: REF })
    expect(op.op).toBe('supersede')
    if (op.op === 'supersede') {
      expect(op.entry_key).toBe('worker')
      expect(op.title).toBe(BOOTSTRAP_WORKFLOW_TITLE)
      expect(op.extra.expected_output).toBe(BOOTSTRAP_SCRIPT)
      expect(op.extra.hands_off_to).toEqual(['worker'])
    }
  })

  it('真实角色定义 → 不是占位', () => {
    expect(isBootstrapPlaceholderWorkflow(entry({ expected_output: '写文档' }))).toBe(false)
  })

  it('替换 op：同 key supersede 成通用默认（自交接，保留多轮）', () => {
    const op = buildUniversalDefaultWorkflowOp({ entryKey: 'worker', sourceRef: REF })
    expect(op.op).toBe('supersede')
    expect(op.bucket).toBe('workflow')
    expect(op.entry_key).toBe('worker')
    if (op.op === 'supersede') {
      expect(op.reason.trim().length).toBeGreaterThan(0)
      expect(op.extra.expected_output).not.toBe(BOOTSTRAP_SCRIPT)
      expect(op.extra.hands_off_to).toEqual([UNIVERSAL_DEFAULT_WORKFLOW.role])
      expect(op.source_ref).toEqual(REF)
    }
  })
})
