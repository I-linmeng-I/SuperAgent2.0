/**
 * 初始化期间的「单任务闸门」+ 用户回话落盘（docs/orchestration.md §3.3）。
 *
 * 用户 2026-11-30 明确要求：
 * 1. 用户回话必须落 `raw_turns`（`memory-agent` 归纳 `project-position` 靠它）；
 * 2. 项目未初始化期间只允许一个初始化任务；落在别处的消息**只回一句**，
 *    不落盘、不推进、不新建任务或话题。
 */

import { describe, expect, it } from 'vitest'

import type { InboundMessage } from '../../src/domain/message.js'
import {
  BOOTSTRAP_SCRIPT,
  BOOTSTRAP_START_OUTSIDE_NOTICE,
  findBootstrapTask,
} from '../../src/flows/bootstrap.js'
import { UNBOUND_TOPIC_NOTICE, handleInbound } from '../../src/flows/inbound.js'
import { PROJECT, TASK, decisionFixture, makeInboundHarness, memEntry } from './inbound-harness.js'

function msg(over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    kind: 'message',
    projectId: PROJECT,
    isDefaultRoute: false,
    text: '网页版五子棋',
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

/** 未初始化 + 已存在初始化任务 t1 */
function bootstrapTaskEntry(): ReturnType<typeof memEntry> {
  return memEntry('active-tasks', TASK, { bootstrap: true, topic_id: 'omt_init' })
}

const BOOTSTRAP_WORKFLOW = [
  {
    role: 'worker',
    isEntry: true,
    expectedOutput: BOOTSTRAP_SCRIPT,
    handsOffTo: ['worker'],
    maxRejectRounds: 0,
  },
]

describe('findBootstrapTask', () => {
  it('只认 active 且带 bootstrap 标记的 active-tasks 条目', () => {
    expect(findBootstrapTask([])).toBeUndefined()
    expect(findBootstrapTask([memEntry('active-tasks', 't2', {})])).toBeUndefined()
    expect(
      findBootstrapTask([memEntry('active-tasks', 't3', { bootstrap: true }, 'invalidated')]),
    ).toBeUndefined()
    expect(findBootstrapTask([bootstrapTaskEntry()])?.entryKey).toBe(TASK)
  })
})

describe('未初始化期间的单任务闸门', () => {
  it('落在初始化话题里 → 正常推进（并落用户轮次）', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      workflow: BOOTSTRAP_WORKFLOW,
      entries: { 'active-tasks': [bootstrapTaskEntry()] },
    })

    const outcome = await handleInbound(h.deps, msg({ taskId: TASK, text: '网页版五子棋' }))

    expect(outcome.kind).toBe('attached')
    expect(h.workerPrompts).toHaveLength(1)
    // 用户回话必须落盘：否则 memory-agent 归纳不出 project-position
    expect(h.turns).toContainEqual({ speakerRole: 'user', content: '网页版五子棋' })
  })

  it('建初始化任务时：原文落 user 轮次，但投递给工人的是固定输入', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      workflow: BOOTSTRAP_WORKFLOW,
    })

    const outcome = await handleInbound(h.deps, msg({ text: '顺便建个 hello.txt' }))

    expect(outcome.kind).toBe('created')
    // 原文进 raw_turns（记忆归纳要用），
    expect(h.turns).toContainEqual({ speakerRole: 'user', content: '顺便建个 hello.txt' })
    // 但工人看不到它，也不会为它多记一条假发言
    expect(h.turns.filter((turn) => turn.speakerRole === 'user')).toHaveLength(1)
    expect(h.workerPrompts[0]).not.toContain('hello.txt')
  })

  it('落在话题外 + 已有初始化任务 → 只回一句，不新建、不落盘、不调模型', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      workflow: BOOTSTRAP_WORKFLOW,
      entries: { 'active-tasks': [bootstrapTaskEntry()] },
    })

    const outcome = await handleInbound(h.deps, msg({ text: '再开一个新任务' }))

    expect(outcome.kind).toBe('ignored')
    expect(h.openedTopics).toHaveLength(0)
    expect(h.workerPrompts).toHaveLength(0)
    expect(h.plannerPrompts).toHaveLength(0)
    expect(h.writeChecklist).not.toHaveBeenCalled()
    expect(h.commitOps).not.toHaveBeenCalled()
    // 原文不落盘：只有一句话回执，且显式带 target 回复用户原消息
    expect(h.notify.askUser).toHaveBeenCalledTimes(1)
    const call = h.notify.askUser.mock.calls[0]![0] as { text: string; target?: unknown }
    expect(call.text).toContain('未被处理，也未记录')
    expect(call.text).toContain('active-tasks:t1')
    expect(call.target).toEqual({ chatId: 'oc_1', messageId: 'om_1' })
  })

  it('落在别的任务话题 + 已有初始化任务 → 只在该话题回一句，不推进', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      workflow: BOOTSTRAP_WORKFLOW,
      entries: { 'active-tasks': [bootstrapTaskEntry()] },
    })

    const outcome = await handleInbound(h.deps, msg({ taskId: 't-other' }))

    expect(outcome.kind).toBe('ignored')
    expect(h.workerPrompts).toHaveLength(0)
    const call = h.notify.askUser.mock.calls[0]![0] as { taskId?: string; target?: unknown }
    expect(call.taskId).toBe('t-other')
    expect(call.target).toEqual({ chatId: 'oc_1', messageId: 'om_1' })
  })

  it('没有初始化任务 + 话题内发消息 → 提示到话题外开始，不落盘', async () => {
    const h = makeInboundHarness({ decisions: [decisionFixture()] })

    const outcome = await handleInbound(h.deps, msg({ taskId: 't-old', topicId: 'omt_old' }))

    expect(outcome.kind).toBe('ignored')
    expect(h.workerPrompts).toHaveLength(0)
    expect(h.notify.askUser).toHaveBeenCalledWith(
      expect.objectContaining({
        text: BOOTSTRAP_START_OUTSIDE_NOTICE,
        target: { chatId: 'oc_1', messageId: 'om_1', threadId: 'omt_old' },
      }),
    )
  })

  it('没有初始化任务 + 未绑定旧话题（无 taskId 但有 topicId）→ 不新建初始化任务，回提示', async () => {
    const h = makeInboundHarness({ decisions: [decisionFixture()] })

    const outcome = await handleInbound(h.deps, msg({ topicId: 'omt_closed' }))

    expect(outcome.kind).toBe('ignored')
    expect(h.openedTopics).toHaveLength(0)
    expect(h.notify.askUser).toHaveBeenCalledWith(
      expect.objectContaining({
        text: BOOTSTRAP_START_OUTSIDE_NOTICE,
        target: { chatId: 'oc_1', messageId: 'om_1', threadId: 'omt_closed' },
      }),
    )
  })

  it('初始化完成后闸门不再生效（走正常归属判定）', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      routerDecision: { decision: 'create', title: '查天气' },
      entries: {
        'project-memory': [memEntry('project-memory', 'project-position', { wrong: 'x', right: 'y' })],
      },
    })

    const outcome = await handleInbound(h.deps, msg({ text: '帮我查天气' }))

    expect(outcome.kind).toBe('created')
    expect(h.routerPrompts).toHaveLength(1)
  })

  it('初始化完成后，未绑定话题内（有 topicId 无 taskId）→ 不走项目包工头，原话题提示', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      routerDecision: { decision: 'create', title: '不应创建' },
      entries: {
        'project-memory': [memEntry('project-memory', 'project-position', { wrong: 'x', right: 'y' })],
      },
    })

    const outcome = await handleInbound(h.deps, msg({ text: '继续', topicId: 'omt_closed' }))

    expect(outcome.kind).toBe('ignored')
    expect(h.routerPrompts).toHaveLength(0)
    expect(h.openedTopics).toHaveLength(0)
    expect(h.notify.askUser).toHaveBeenCalledWith(
      expect.objectContaining({
        text: UNBOUND_TOPIC_NOTICE,
        target: { chatId: 'oc_1', messageId: 'om_1', threadId: 'omt_closed' },
      }),
    )
  })
})

