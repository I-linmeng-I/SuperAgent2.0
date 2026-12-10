/**
 * router 判定必须带上自己的角色块（`router.md`）。
 *
 * 缺陷动机：`buildHandoffPrompt` 的 `roleBlock` 一直是可选的，而 `inbound.ts` 从没传过 ——
 * 判定规则与输出协议只写在 `router.md` 里，等于模型全靠一句「判断这条消息是并入已有任务
 * 还是新建任务」猜格式。
 *
 * 另有一个陷阱：不能图省事复用 `deps.roleBlockFor('router')`。那条路走 `executorRoleBlock`，
 * 它对管理角色名会主动回退成 `worker` 提示词，router 拿到的就成了「亲手把活干完」。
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
    text: '帮我查天气',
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

/** 已初始化项目（`project-position` 存在即闸门放行）+ 无任务绑定的消息 → 走 router */
function initialized() {
  return {
    decisions: [decisionFixture({ to_agent: null, action: '结单' })],
    routerDecision: { decision: 'create' as const, title: '查天气' },
    entries: {
      'project-memory': [
        memEntry('project-memory', 'project-position', { wrong: 'x', right: 'y' }),
      ],
    },
  }
}

const RULE_MARK = '判定规则：延续当前话题 → attach'

describe('router 角色块注入', () => {
  it('给了角色块 → 判定 prompt 里带上它', async () => {
    const h = makeInboundHarness({ ...initialized(), routerRoleBlock: RULE_MARK })

    await handleInbound(h.deps, msg())

    expect(h.routerPrompts).toHaveLength(1)
    expect(h.routerPrompts[0]).toContain(RULE_MARK)
  })

  it('没给角色块 → prompt 里没有（保持缺省行为，不凭空造内容）', async () => {
    const h = makeInboundHarness(initialized())

    await handleInbound(h.deps, msg())

    expect(h.routerPrompts).toHaveLength(1)
    expect(h.routerPrompts[0]).not.toContain(RULE_MARK)
  })
})
