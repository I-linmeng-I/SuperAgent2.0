/**
 * 半成品任务的自愈提示（`flows/inbound.ts` `loadSnapshotOrExplain`）。
 *
 * 背景：建单时记忆写入失败会留下「话题已建、轮次已落盘、但没有章程」的任务。
 * 用户在该话题里继续说会反复撞上 `task "..." has no charter`，
 * 这里验证：只给一条可执行的说明并结束本轮，且不调模型。
 */

import { describe, expect, it } from 'vitest'

import type { InboundMessage } from '../../src/domain/message.js'
import { handleInbound } from '../../src/flows/inbound.js'
import type { InboundDeps } from '../../src/flows/inbound.js'
import { PROJECT, TASK, decisionFixture, makeInboundHarness, memEntry } from './inbound-harness.js'

function msg(over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    kind: 'message',
    projectId: PROJECT,
    isDefaultRoute: false,
    text: '继续做',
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

describe('半成品任务（没有章程）', () => {
  it('话题内再发消息 → 给一条「到话题外重发」的说明，不调模型', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture()],
      // 项目已初始化：否则会先撞上「未初始化只允许一个任务」的闸门
      entries: {
        'project-memory': [memEntry('project-memory', 'project-position', { wrong: 'x', right: 'y' })],
      },
    })
    // 模拟真实失败：记忆里没有这条任务的章程
    ;(h.deps as InboundDeps).loadSnapshot = async () => {
      throw new Error(`task "${TASK}" has no charter`)
    }

    const outcome = await handleInbound(h.deps, msg({ taskId: TASK }))

    expect(outcome.kind).toBe('attached')
    expect(h.workerPrompts).toHaveLength(0)
    expect(h.plannerPrompts).toHaveLength(0)
    expect(h.notify.askUser).toHaveBeenCalledTimes(1)
    const text = String(h.notify.askUser.mock.calls[0]![0].text)
    expect(text).toContain('话题之外')
  })

  it('其它错误照常抛出（不把真 bug 伪装成提示）', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture()],
      entries: {
        'project-memory': [memEntry('project-memory', 'project-position', { wrong: 'x', right: 'y' })],
      },
    })
    ;(h.deps as InboundDeps).loadSnapshot = async () => {
      throw new Error('db is locked')
    }

    await expect(handleInbound(h.deps, msg({ taskId: TASK }))).rejects.toThrow('db is locked')
  })
})

