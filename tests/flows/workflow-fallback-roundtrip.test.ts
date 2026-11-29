/**
 * 降级后的实际行为：多轮继续 + 正常结单发合并卡片。
 *
 * 用 fake runtime 模拟一个小任务（问天气 → 追问日期 → 结单），
 * 断言 `continueTask` 在通用默认 workflow 下：
 * 1. `PASS + to_agent = worker` 能继续下一棒；
 * 2. `PASS + to_agent = null` 能结单并发合并卡片；
 * 3. 降级通知只发一次，且不影响任务。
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
  text: '帮我看看明天天气',
  attachments: [],
  userId: 'u1',
  at: 0,
  chatId: 'oc_1',
  messageId: 'om_1',
  chatMode: 'group',
  mentionedBot: true,
  deliveryMode: 'normal',
}

describe('WF-FALLBACK 降级后仍可多轮并正常结单', () => {
  it('PASS+worker 继续下一棒，PASS+null 结单发卡片', async () => {
    const h = makeInboundHarness({
      decisions: [
        decisionFixture({ to_agent: 'worker', action: '正常流转' }),
        decisionFixture({ to_agent: null, action: '结单' }),
      ],
      fallback: true,
    })

    await continueTask(h.deps, MSG, TASK, MSG.text)

    // 多轮：工人跑了两棒
    expect(h.workerPrompts).toHaveLength(2)
    expect(h.plannerPrompts).toHaveLength(2)
    // 第二轮提示词带上一棒产出，证明是同一任务内的连续对话
    expect(h.workerPrompts[1]).toContain('第 1 棒完成')

    // 收尾：结单走合并卡片，不是静默退出
    expect(h.notify.sendMergeCard).toHaveBeenCalledTimes(1)
    expect(String(h.notify.sendMergeCard.mock.calls[0]![0].title)).toContain(TASK)

    // 降级通知：同一原因只发一次（第二次被 `sourceId` 判为 duplicate）
    const fallbackNotices = h.notify.sendText.mock.calls.filter((call) =>
      String(call[0].text).includes('工作流不可用'),
    )
    const distinctSourceIds = new Set(fallbackNotices.map((call) => call[0].sourceId))
    expect(distinctSourceIds.size).toBe(1)
    expect([...distinctSourceIds][0]).toContain('workflow-fallback')
  })

  it('一轮做完也能直接结单', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      fallback: true,
    })

    await continueTask(h.deps, MSG, TASK, MSG.text)

    expect(h.workerPrompts).toHaveLength(1)
    expect(h.notify.sendMergeCard).toHaveBeenCalledTimes(1)
  })

  it('workflow 正常时不发降级通知', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      fallback: false,
    })

    await continueTask(h.deps, MSG, TASK, MSG.text)

    const fallbackNotices = h.notify.sendText.mock.calls.filter((call) =>
      String(call[0].text).includes('工作流不可用'),
    )
    expect(fallbackNotices).toHaveLength(0)
    expect(h.notify.sendMergeCard).toHaveBeenCalledTimes(1)
  })
})
