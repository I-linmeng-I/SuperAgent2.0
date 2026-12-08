/**
 * 播报卡的「本轮修改」只列**本棒增量**（相对开工快照的树），不再把整轮任务的
 * 累计改动重复列一遍；卡末尾追加执行层上报的「上下文余量」。
 *
 * 这两项都走一条真实链路：inbound → runWorkerRound（快照 + 增量统计）→
 * auditRound → formatHandoffMessage。任何一环漏接线都会在这里露出来。
 */

import { describe, expect, it } from 'vitest'

import type { InboundMessage } from '../../src/domain/message.js'
import { handleInbound } from '../../src/flows/inbound.js'
import { PROJECT, TASK, decisionFixture, makeInboundHarness } from './inbound-harness.js'

function msg(over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    kind: 'message',
    projectId: PROJECT,
    isDefaultRoute: false,
    text: '帮我把这一块改完',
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

function handoffText(call: unknown): string {
  const first = Array.isArray(call) ? call[0] : call
  return (first as { text?: string } | undefined)?.text ?? ''
}

describe('RND 播报卡只算本棒增量', () => {
  it('RND-01 本棒增量进「本轮修改」，上下文余量排在判定之后', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ verdict: 'UNCERTAIN', to_agent: null, reason: '待你确认' })],
      roundChanges: [{ path: 'src/a.ts', insertions: 3, deletions: 1, binary: false }],
      workerContextUsage: { tokens: 61234, limit: 262144 },
    })

    await handleInbound(h.deps, msg())

    const text = handoffText(h.notify.sendHandoff.mock.calls[0])
    expect(text).toContain('# 本轮修改')
    expect(text).toContain("- **a.ts** `src/` <font color='green'>+3</font> <font color='red'>−1</font>")
    // 增量基准必须是开工快照的树，不是 HEAD
    expect(h.git.diffSinceSnapshot).toHaveBeenCalledWith(PROJECT, TASK, expect.any(String))
    // 余量样式对齐截图：61.2K/262K 个令牌（已用 23%）
    expect(text).toContain('61.2K/262K 个令牌')
    expect(text).toContain('已用 23%')
    expect(text).not.toContain('# 上下文余量')
    expect(text.indexOf('61.2K/262K 个令牌')).toBeGreaterThan(text.indexOf('planner 判定'))
  })

  it('RND-02 本棒没改文件、执行层没上报用量时，两节都不出现', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ verdict: 'UNCERTAIN', to_agent: null, reason: '待你确认' })],
    })

    await handleInbound(h.deps, msg())

    const text = handoffText(h.notify.sendHandoff.mock.calls[0])
    expect(text).not.toContain('# 本轮修改')
    expect(text).not.toContain('个令牌')
  })
})
