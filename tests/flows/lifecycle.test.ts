/**
 * ORC-BOOT-02 / ORC-CHARTER-02 的纯函数面：建单、推进、结单、reset 的 op 可被写闸门接受。
 */

import { describe, expect, it } from 'vitest'

import {
  buildCloseTaskOp,
  buildCreateTaskOps,
  buildResetOps,
  parseWorkflow,
  buildTaskPatchOp,
} from '../../src/flows/lifecycle.js'
import { planMemoryBatch } from '../../src/memory/apply.js'
import type { ActiveTaskExtra, MemoryEntry, SourceRef } from '../../src/memory/index.js'

const REF: SourceRef = {
  kind: 'task_turn',
  project_id: 'p1',
  task_id: 't1',
  turn_seq: 1,
  ts: '2026-11-28T00:00:00.000Z',
}

function extra(over: Partial<ActiveTaskExtra> = {}): ActiveTaskExtra {
  return {
    task_id: 't1',
    topic_id: 'omt_1',
    chat_id: 'oc_1',
    root_message_id: 'om_1',
    worker_session_id: 's1',
    phase: 'active',
    current_agent: 'writer',
    next_step: '等待审计',
    confirmed_facts: [{ id: 'F1', text: '只改 src/', source_turn: 1, status: 'active' }],
    non_goals: ['不改 docs'],
    gate_types: ['command_pass'],
    checklist_path: 'data/projects/p1/t1/checklist.md',
    counters: { auto_restart: 0, reject_streak: 0, gate_fail_streak: 0 },
    deviation_patterns: ['上次把优化当重写'],
    ...over,
  }
}

function entry(ex: ActiveTaskExtra): MemoryEntry {
  return {
    id: 'mem_task_1',
    bucket: 'active-tasks',
    entryKey: 't1',
    title: '任务',
    body: '目标',
    extra: ex,
    status: 'active',
    supersededByKey: null,
    invalidatedReason: null,
    proofCount: 1,
    sourceRefs: [REF],
    origin: 'user',
    createdAt: REF.ts,
    updatedAt: REF.ts,
  }
}

describe('建单 op', () => {
  it('首次建单：active-tasks + workflow 默认条目，整批可接受', () => {
    const ops = buildCreateTaskOps({
      projectId: 'p1',
      taskId: 't1',
      topicId: 'omt_1',
      chatId: 'oc_1',
      rootMessageId: 'om_1',
      workerSessionId: 's1',
      title: '任务标题',
      body: '原始需求',
      checklistPath: 'data/projects/p1/t1/checklist.md',
      gateTypes: ['command_pass'],
      sourceRef: REF,
      bootstrap: true,
      hasWorkflow: false,
    })

    const result = planMemoryBatch([], {
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'bootstrap',
      caller: 'flow',
      ops,
    })
    expect(result.accepted).toBe(true)
    if (result.accepted) {
      const workflow = result.nextActive.find((item) => item.bucket === 'workflow')
      // 初始化占位角色用 `worker`：它是四个运行时角色之一，不需要 `.md` 角色块即可运行，
      // 从而不会被 `resolveWorkflow` 的「入口角色定义文件丢失」误判降级。
      expect(workflow?.extra.hands_off_to).toEqual(['worker'])
      expect(workflow?.extra.role).toBe('worker')
      expect(String(workflow?.extra.expected_output)).toContain('初始化')
    }
  })

  it('含换行/代码块/标题标记的标题在建单时折叠为单行纯文本，单行目标占位可被接受', () => {
    const ops = buildCreateTaskOps({
      projectId: 'p1',
      taskId: 't1',
      topicId: 'omt_1',
      chatId: 'oc_1',
      rootMessageId: 'om_1',
      workerSessionId: 's1',
      title: '## 标题带\n换行 ```ts```',
      body: '标题带 换行 ts',
      sourceRef: REF,
      hasWorkflow: true,
    })

    const result = planMemoryBatch([], {
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'task_lifecycle',
      caller: 'flow',
      ops,
    })
    expect(result.accepted).toBe(true)
    if (result.accepted) {
      const task = result.nextActive.find((item) => item.bucket === 'active-tasks')
      expect(task?.title).toBe('标题带 换行 ts')
      expect(task?.body).toBe('标题带 换行 ts')
    }
  })

  it('已有真实 workflow 时不再写默认条目', () => {
    const ops = buildCreateTaskOps({
      projectId: 'p1',
      taskId: 't1',
      topicId: 'omt_1',
      chatId: 'oc_1',
      rootMessageId: 'om_1',
      workerSessionId: 's1',
      title: 't',
      body: 'b',
      checklistPath: 'x',
      gateTypes: [],
      sourceRef: REF,
      hasWorkflow: true,
    })
    expect(ops).toHaveLength(1)
    expect(ops[0]?.bucket).toBe('active-tasks')
  })

  it('初始化任务沿用已有 workflow 的入口角色，不再写死 worker', () => {
    const ops = buildCreateTaskOps({
      projectId: 'p1',
      taskId: 't1',
      topicId: 'omt_1',
      chatId: 'oc_1',
      rootMessageId: 'om_1',
      workerSessionId: 's1',
      title: 't',
      body: 'b',
      sourceRef: REF,
      hasWorkflow: true,
      bootstrap: true,
      entryAgent: 'solo-executor',
    })
    const charter = ops[0]?.extra as ActiveTaskExtra
    expect(charter.current_agent).toBe('solo-executor')
  })
})

describe('推进 / 结单 / reset', () => {
  it('推进：counters 与 current_agent 可被 flow 改写', () => {
    const op = buildTaskPatchOp({
      taskId: 't1',
      currentTitle: '任务',
      currentBody: '目标',
      extra: extra(),
      patch: { current_agent: 'checker', counters: { auto_restart: 0, reject_streak: 1, gate_fail_streak: 0 } },
      sourceRef: REF,
    })
    const result = planMemoryBatch([entry(extra())], {
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'task_lifecycle',
      caller: 'flow',
      ops: [op],
    })
    expect(result.accepted).toBe(true)
    if (result.accepted) {
      expect(result.nextActive[0]?.extra.current_agent).toBe('checker')
    }
  })

  it('结单：invalidate 可被接受', () => {
    const result = planMemoryBatch([entry(extra())], {
      scope: 'L1',
      project_id: 'p1',
      trigger_source: 'task_close',
      caller: 'flow',
      ops: [buildCloseTaskOp({ taskId: 't1', reason: '已合并' })],
    })
    expect(result.accepted).toBe(true)
    if (result.accepted) expect(result.nextActive).toHaveLength(0)
  })

  it('reset plain 保留事实与偏离模式，只回 active 并清计数器', () => {
    const [op] = buildResetOps({
      tier: 'plain',
      purgeDeviationPatterns: false,
      taskId: 't1',
      currentTitle: '任务',
      currentBody: '目标',
      extra: extra({ phase: 'waiting_user', counters: { auto_restart: 1, reject_streak: 2, gate_fail_streak: 1 } }),
      sourceRef: REF,
    })
    const next = (op as { extra: ActiveTaskExtra }).extra
    expect(next.phase).toBe('active')
    expect(next.confirmed_facts).toHaveLength(1)
    expect(next.deviation_patterns).toEqual(['上次把优化当重写'])
    expect(next.counters).toEqual({ auto_restart: 0, reject_streak: 0, gate_fail_streak: 0 })
  })

  it('reset all 清事实但默认保留偏离模式，purge 才清', () => {
    const base = {
      tier: 'all' as const,
      taskId: 't1',
      currentTitle: '任务',
      currentBody: '目标',
      extra: extra(),
      sourceRef: REF,
    }
    const keep = buildResetOps({ ...base, purgeDeviationPatterns: false })[0] as {
      extra: ActiveTaskExtra
    }
    expect(keep.extra.confirmed_facts).toHaveLength(0)
    expect(keep.extra.deviation_patterns).toHaveLength(1)

    const purge = buildResetOps({ ...base, purgeDeviationPatterns: true })[0] as {
      extra: ActiveTaskExtra
    }
    expect(purge.extra.deviation_patterns).toHaveLength(0)
  })

  it('parseWorkflow 只读 active 的 workflow 条目', () => {
    const entries: MemoryEntry[] = [
      {
        ...entry(extra()),
        id: 'mem_wf',
        bucket: 'workflow',
        entryKey: 'writer',
        extra: {
          role: 'writer',
          is_entry: true,
          expected_output: '写',
          hands_off_to: ['checker'],
          max_reject_rounds: 2,
        },
      },
      {
        ...entry(extra()),
        id: 'mem_wf_old',
        bucket: 'workflow',
        entryKey: 'legacy',
        status: 'invalidated',
        extra: {
          role: 'legacy',
          is_entry: false,
          expected_output: '',
          hands_off_to: [],
          max_reject_rounds: 0,
        },
      },
    ]
    const roles = parseWorkflow(entries)
    expect(roles.map((role) => role.role)).toEqual(['writer'])
    expect(roles[0]?.isEntry).toBe(true)
  })
})
