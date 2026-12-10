/**
 * router 返回 attach 时的 task_id 白名单校验。
 *
 * 缺陷背景（2026-12-10 实机）：SkiAdventure 有 0 个活跃任务，模型却返回
 * `decision: 'attach'` 且把归纳出的标题填进了 `task_id`。原代码未校验该 id 是否
 * 真的在活跃任务清单里，直接走 `taskTopic.relay` → `sendToTask` 无绑定抛错，
 * 整条消息丢失、新任务未建。
 */

import { describe, expect, it } from 'vitest'

import type { InboundMessage } from '../../src/domain/message.js'
import { handleInbound } from '../../src/flows/inbound.js'
import { PROJECT, decisionFixture, makeInboundHarness, memEntry } from './inbound-harness.js'

function msg(over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    kind: 'message',
    projectId: PROJECT,
    isDefaultRoute: false,
    text: '角色的朝向旋转逻辑得定一下',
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

const POSITION = memEntry('project-memory', 'project-position', { wrong: 'x', right: 'y' })

describe('router task_id 白名单校验', () => {
  it('零活跃任务时模型误返 attach + 标题 → 降级为 create，沿用误填字段当标题', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      routerDecision: { decision: 'attach', task_id: '角色朝向旋转逻辑与碰撞响应' },
      entries: { 'project-memory': [POSITION] },
      allocatePort: async () => 4401,
    })

    const res = await handleInbound(h.deps, msg())

    expect(res.kind).toBe('created')
    expect(h.relayed).toHaveLength(0)
    expect(h.openedTopics).toHaveLength(1)
    expect(h.openedTopics[0]?.title).toBe('角色朝向旋转逻辑与碰撞响应')
  })

  it('有活跃任务但模型编造了不存在的 task_id → 降级为 create（优先用 decision.title）', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      routerDecision: { decision: 'attach', task_id: 't-nonexistent', title: '新功能标题' },
      entries: {
        'project-memory': [POSITION],
        'active-tasks': [memEntry('active-tasks', 't-real-1', { phase: 'active' }, '已有任务')],
      },
      allocatePort: async () => 4401,
    })

    const res = await handleInbound(h.deps, msg())

    expect(res.kind).toBe('created')
    expect(h.relayed).toHaveLength(0)
    expect(h.openedTopics[0]?.title).toBe('新功能标题')
  })

  it('task_id 命中活跃任务清单 → 正常走 attach + relay', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      routerDecision: { decision: 'attach', task_id: 't-real-1' },
      entries: {
        'project-memory': [POSITION],
        'active-tasks': [memEntry('active-tasks', 't-real-1', { phase: 'active' }, '已有任务')],
      },
    })

    const res = await handleInbound(h.deps, msg())

    expect(res).toEqual({ kind: 'attached', taskId: 't-real-1' })
    expect(h.relayed).toHaveLength(1)
    expect(h.openedTopics).toHaveLength(0)
  })
})
