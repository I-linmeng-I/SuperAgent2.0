/**
 * planner 的 `reason` 必须随下一棒交到工人手里。
 *
 * 只有 `REJECT` 一条路原本会把它当「打回原因」递过去；`PASS + 正常流转` 与 `RESTART`
 * 都只递产出与偏离模式，于是 planner 说的「我替你按推荐选了第 1 档」传不到工人，
 * 工人只收到一句「继续」，只好把方案再问一遍。
 */

import { describe, expect, it } from 'vitest'

import type { InboundMessage } from '../../src/domain/message.js'
import { continueTask } from '../../src/flows/inbound.js'
import { decisionFixture, makeInboundHarness } from './inbound-harness.js'

const PROJECT = 'p1'
const TASK = 't1'

const MSG: InboundMessage = {
  kind: 'message',
  projectId: PROJECT,
  taskId: TASK,
  isDefaultRoute: false,
  text: '帮我选个配色',
  attachments: [],
  userId: 'u1',
  at: 0,
  chatId: 'oc_1',
  messageId: 'om_1',
  chatMode: 'group',
  mentionedBot: true,
  deliveryMode: 'normal',
}

describe('HANDOFF-REASON planner 的说明随下一棒投递', () => {
  it('PASS 正常流转时，下一棒工人能看到 planner 的交接说明', async () => {
    const h = makeInboundHarness({
      decisions: [
        decisionFixture({
          to_agent: 'worker',
          action: '正常流转',
          reason: '我替你按推荐选了第 1 档',
        }),
        decisionFixture({ to_agent: null, action: '结单', reason: '做完' }),
      ],
    })

    await continueTask(h.deps, MSG, TASK, MSG.text)

    expect(h.workerPrompts).toHaveLength(2)
    expect(h.workerPrompts[1]).toContain('第 1 棒完成')
    expect(h.workerPrompts[1]).toContain('planner 的交接说明：我替你按推荐选了第 1 档')
  })

  it('RESTART 的重开包带上 planner 判偏离的说法', async () => {
    const h = makeInboundHarness({
      decisions: [
        decisionFixture({
          verdict: 'RESTART',
          action: '偏离重开',
          to_agent: 'worker',
          reason: '它把改个按钮做成了重写整页',
          deviation_pattern: '禁止重写无关页面',
        }),
        decisionFixture({ to_agent: null, action: '结单', reason: '做完' }),
      ],
    })

    await continueTask(h.deps, MSG, TASK, MSG.text)

    // 第 1 棒是被判偏离的那一棒；重开后的复述短轮是第 2 棒
    expect(h.workerPrompts[1]).toContain('上次偏离：禁止重写无关页面')
    expect(h.workerPrompts[1]).toContain('planner 的交接说明：它把改个按钮做成了重写整页')
  })
})
