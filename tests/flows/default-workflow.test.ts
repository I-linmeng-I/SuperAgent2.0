/**
 * `/default`：任务级「回归默认单角色工作流」（docs/orchestration.md §4.3）。
 *
 * 验四件事：
 * 1. 话题内：只写任务级覆盖（`workflow_override`），不动项目 `workflow` 桶；
 * 2. 指令后面的文字原样作为本轮输入投给工人；
 * 3. 话题外：新建任务，建单即带覆盖；
 * 4. 不带文字：只回用法，不跑任何一棒。
 */

import { describe, expect, it } from 'vitest'

import type { InboundMessage } from '../../src/domain/message.js'
import { handleInbound } from '../../src/flows/inbound.js'
import {
  PROJECT,
  TASK,
  decisionFixture,
  makeInboundHarness,
  memEntry,
} from './inbound-harness.js'

function msg(over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    kind: 'message',
    projectId: PROJECT,
    isDefaultRoute: false,
    text: '/default 请算一下 1+1 等于几',
    attachments: [],
    userId: 'u1',
    at: 0,
    chatId: 'oc_1',
    messageId: 'om_1',
    chatMode: 'group',
    mentionedBot: true,
    deliveryMode: 'normal',
    ...over,
  }
}

const POSITION = () =>
  memEntry('calibration', 'project-position', { wrong: '未成文', right: '自动化工厂' })

/** 项目里已有一套真实工作流：覆盖不能碰它 */
const REAL_WORKFLOW = () => [
  memEntry('workflow', 'writer', {
    role: 'writer',
    is_entry: true,
    expected_output: '写文档',
    hands_off_to: ['checker'],
    max_reject_rounds: 2,
  }),
  memEntry('workflow', 'checker', {
    role: 'checker',
    is_entry: false,
    expected_output: '审文档',
    hands_off_to: ['writer'],
    max_reject_rounds: 2,
  }),
]

describe('ORC-DEFAULT 话题内切换', () => {
  it('只写章程覆盖 + 原样投递指令后的文字', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ verdict: 'PASS', to_agent: null })],
      entries: { calibration: [POSITION()], workflow: REAL_WORKFLOW() },
    })

    const outcome = await handleInbound(h.deps, msg({ taskId: TASK }))
    expect(outcome.kind).toBe('command')

    const merge = h.ops.find(
      (op) => op.op === 'merge' && op.bucket === 'active-tasks' && op.entry_key === TASK,
    )
    expect(merge).toBeDefined()
    if (merge?.op === 'merge') {
      expect(merge.extra?.['workflow_override']).toBe('default')
      expect(merge.extra?.['current_agent']).toBe('worker')
      expect(merge.extra?.['phase']).toBe('active')
    }

    // 项目 workflow 桶没被 supersede / invalidate
    expect(h.ops.some((op) => op.bucket === 'workflow')).toBe(false)

    // 工人拿到的是「指令后面的文字」，不是整条 `/default ...`
    expect(h.workerPrompts).toHaveLength(1)
    expect(h.workerPrompts[0]).toContain('请算一下 1+1 等于几')
    expect(h.workerPrompts[0]).not.toContain('/default')

    expect(h.notify.sendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('已切到默认单角色工作流') }),
    )
  })

  it('不带文字：只切工作流并提示，不跑任何一棒', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ verdict: 'PASS', to_agent: null })],
      entries: { calibration: [POSITION()] },
    })

    await handleInbound(h.deps, msg({ taskId: TASK, text: '/default' }))

    expect(h.workerPrompts).toHaveLength(0)
    expect(h.ops.some((op) => op.op === 'merge' && op.bucket === 'active-tasks')).toBe(true)
    expect(h.notify.sendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining('下一条消息按默认流程处理') }),
    )
  })
})

describe('ORC-DEFAULT 话题外新建', () => {
  it('建单即带覆盖，且不写 workflow 桶条目', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ verdict: 'PASS', to_agent: null })],
      entries: { calibration: [POSITION()], workflow: REAL_WORKFLOW() },
    })

    const outcome = await handleInbound(h.deps, msg())
    expect(outcome.kind).toBe('command')

    expect(h.openedTopics).toHaveLength(1)
    expect(h.openedTopics[0]!.initialText).toContain('默认单角色流程')

    const add = h.ops.find(
      (op) => op.op === 'add' && op.bucket === 'active-tasks' && op.entry_key === TASK,
    )
    expect(add).toBeDefined()
    if (add?.op === 'add') {
      expect(add.extra['workflow_override']).toBe('default')
      expect(add.body).toContain('1+1')
    }

    // 项目真实工作流原样保留：既没被 supersede，也没被新建覆盖条目取代
    expect(h.ops.some((op) => op.bucket === 'workflow')).toBe(false)
    expect(h.workerPrompts[0]).toContain('请算一下 1+1 等于几')
  })

  it('不带文字：不建任务', async () => {
    const h = makeInboundHarness({ decisions: [decisionFixture()] })
    await handleInbound(h.deps, msg({ text: '/default' }))
    expect(h.openedTopics).toHaveLength(0)
    expect(h.notify.askUser).toHaveBeenCalled()
  })
})
