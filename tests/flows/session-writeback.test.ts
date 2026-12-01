/**
 * ⑩ 工人会话 id 回写（`src/flows/inbound.ts` 里的 `writeBackWorkerSession`）。
 *
 * 建单时 `worker_session_id` 只能写占位值 `pending-<taskId>`：真实 `sessionId` 要等
 * harness 跑完第一棒才存在。原先没人回写，于是整个任务生命周期里这个字段永远是占位值
 * —— `raw_turns.session_id` 带着假 id、`/stop` 的 rewind 事件也记着假 id，
 * 事后无法从任何一张表还原「这一棒跑在哪个会话里」。
 *
 * 三条断言：
 * 1. 首棒之后章程被改写成真实 id；
 * 2. 改写只动 id，任务正文原样带回（merge 必须带 body，塞标记会覆盖用户目标）；
 * 3. 已经是真实 id 时不重复写（否则每棒都多一条无意义的记忆 op）。
 */

import { describe, expect, it } from 'vitest'

import type { InboundMessage } from '../../src/domain/message.js'
import type { MemoryOp } from '../../src/memory/index.js'
import { continueTask, writeBackWorkerSession } from '../../src/flows/inbound.js'
import {
  PROJECT,
  TASK,
  charterFixture,
  decisionFixture,
  makeInboundHarness,
  memEntry,
} from './inbound-harness.js'

function msg(over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    kind: 'message',
    projectId: PROJECT,
    isDefaultRoute: false,
    text: '开始',
    attachments: [],
    userId: 'u1',
    at: 0,
    chatId: 'oc_1',
    messageId: 'om_1',
    chatMode: 'group',
    mentionedBot: true,
    deliveryMode: 'normal',
    taskId: TASK,
    ...over,
  }
}

/** 从一批 op 里挑出「回写 worker_session_id」的那条 merge */
function sessionMerge(ops: MemoryOp[]): MemoryOp | undefined {
  return ops.find(
    (op) =>
      op.op === 'merge' &&
      op.bucket === 'active-tasks' &&
      (op.extra as { worker_session_id?: string } | undefined)?.worker_session_id === 'sess-real',
  )
}

describe('⑩ 工人会话 id 回写', () => {
  it('WB-01 首棒之后把真实 sessionId 写进章程，正文原样带回', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ verdict: 'PASS', to_agent: null })],
      workerReplies: ['做到一半'],
      workerSessionId: 'sess-real',
      charter: { worker_session_id: `pending-${TASK}` },
      entries: {
        'active-tasks': [
          memEntry('active-tasks', TASK, charterFixture({ worker_session_id: `pending-${TASK}` })),
        ],
      },
    })

    await continueTask(h.deps, msg(), TASK, '开始')

    const merged = sessionMerge(h.ops)
    expect(merged, '没有回写 worker_session_id').toBeDefined()
    // merge 必须带正文，且正文是库里的任务目标，不是任何标记字符串
    expect(merged!.body).toBe(`active-tasks:${TASK}`)

    // 本棒收尾那次 `commitOps`（带 counters 的那条）不得把 id 覆盖回占位值：
    // 它以 `...snapshot.charter` 为底组 extra，快照不同步就会把刚写好的 id 冲掉。
    const finalCharter = [...h.ops]
      .reverse()
      .find(
        (op) =>
          op.op === 'merge' &&
          op.bucket === 'active-tasks' &&
          typeof (op.extra as { counters?: unknown } | undefined)?.counters === 'object',
      )
    expect(finalCharter, '缺少收尾的章程提交').toBeDefined()
    expect(
      (finalCharter!.extra as { worker_session_id: string }).worker_session_id,
    ).toBe('sess-real')
  })

  it('WB-02 章程里的 id 已经是真实值时不再重复写', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ verdict: 'PASS', to_agent: null })],
      workerReplies: ['做到一半'],
      workerSessionId: 'sess-real',
      charter: { worker_session_id: 'sess-real' },
      entries: {
        'active-tasks': [memEntry('active-tasks', TASK, charterFixture({ worker_session_id: 'sess-real' }))],
      },
    })

    const snapshot = await h.deps.loadSnapshot(PROJECT, TASK)
    await writeBackWorkerSession(h.deps, msg(), TASK, snapshot, {
      sessionId: 'sess-real',
      turnSeq: 1,
      createdAt: '2026-11-25T01:00:00.000Z',
    })

    expect(h.commitOps).not.toHaveBeenCalled()
  })

  it('WB-03 执行层没给 sessionId 时保留占位值，不把章程写成空串', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ verdict: 'PASS', to_agent: null })],
      workerReplies: ['做到一半'],
      workerSessionId: '',
      charter: { worker_session_id: `pending-${TASK}` },
      entries: {
        'active-tasks': [
          memEntry('active-tasks', TASK, charterFixture({ worker_session_id: `pending-${TASK}` })),
        ],
      },
    })

    await continueTask(h.deps, msg(), TASK, '开始')

    const emptied = h.ops.find(
      (op) =>
        op.op === 'merge' &&
        op.bucket === 'active-tasks' &&
        (op.extra as { worker_session_id?: string } | undefined)?.worker_session_id === '',
    )
    expect(emptied).toBeUndefined()
  })
})
