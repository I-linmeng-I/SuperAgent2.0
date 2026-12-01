/**
 * ⑤ 指令写回必须保留任务正文（`docs/orchestration.md` §4.1）。
 *
 * `normalizeBatch` 里 `merge` 的 `body` 是**必填**的：它整段覆盖条目正文。所以
 * `/stop`（`src/flows/inbound.ts:580`）、`/reset`（`:611`）、`/default`（`:923`）
 * 这些「只想改 `extra`」的写回，原先塞的是标记串（`（用户 /stop 中止）` 之类），
 * 结果用户写的任务目标被这一句永久覆盖 —— 之后无论 planner 还是工人读到的
 * `taskBody` 都只剩标记，任务意图丢失且无法恢复。
 *
 * 修法是统一走 `currentTaskBody(deps, projectId, taskId)`（`:1176`）：从
 * `active-tasks` 桶里按 `entryKey === taskId` 取回**当前正文**再原样带回。
 *
 * 四条断言：
 * 1. `/stop` 写回的正文 = 记忆里的原正文；
 * 2. `/reset` 同上；
 * 3. `/default` 同上；
 * 4. 记忆里没有该条目时正文是空串，**绝不允许**退化成任何标记串（反例守卫）。
 */

import { describe, expect, it } from 'vitest'

import type { InboundMessage } from '../../src/domain/message.js'
import type { MemoryOp } from '../../src/memory/index.js'
import { handleInbound } from '../../src/flows/inbound.js'
import {
  PROJECT,
  TASK,
  charterFixture,
  makeInboundHarness,
  memEntry,
} from './inbound-harness.js'

/** 用户写的任务目标，与快照里的 `taskBody`（脚手架固定为「任务」）必须不同 */
const ORIGINAL_BODY = '把 outbox 的补发逻辑重排，并补上失败重试；顺手核对 /stop 的回退'

const TURN = { turnSeq: 3, createdAt: '2026-01-01T00:00:03.000Z' }

function msg(text: string, over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    kind: 'message',
    projectId: PROJECT,
    isDefaultRoute: false,
    text,
    attachments: [],
    userId: 'u1',
    at: 0,
    chatId: 'oc_1',
    messageId: 'om_9',
    chatMode: 'group',
    mentionedBot: true,
    deliveryMode: 'normal',
    taskId: TASK,
    ...over,
  }
}

/** 记忆里的 `active-tasks` 条目：正文是用户的原始任务目标 */
function taskEntry(body = ORIGINAL_BODY) {
  return { ...memEntry('active-tasks', TASK, charterFixture()), body }
}

/** 取出写回 `active-tasks` 的那条 merge（`body` 是必填字段） */
function activeTaskMerge(ops: MemoryOp[]): MemoryOp & { body: string } {
  const found = ops.find((op) => op.op === 'merge' && op.bucket === 'active-tasks')
  expect(
    found,
    `没有找到写回 active-tasks 的 merge，实际 ops = ${JSON.stringify(ops)}`,
  ).toBeDefined()
  return found as MemoryOp & { body: string }
}

describe('⑤ 指令写回保留任务正文', () => {
  it('CMD-01 `/stop` 只改阶段，正文原样带回', async () => {
    const h = makeInboundHarness({
      entries: { 'active-tasks': [taskEntry()] },
      lastWorkerTurn: TURN,
    })

    await handleInbound(h.deps, msg('/stop'))

    const op = activeTaskMerge(h.ops)
    expect(op.body).toBe(ORIGINAL_BODY)
    expect(op.extra).toMatchObject({ phase: 'waiting_user' })
  })

  it('CMD-02 `/reset` 只改阶段与计数器，正文原样带回', async () => {
    const h = makeInboundHarness({
      entries: { 'active-tasks': [taskEntry()] },
      lastTurn: TURN,
    })

    await handleInbound(h.deps, msg('/reset'))

    const op = activeTaskMerge(h.ops)
    expect(op.body).toBe(ORIGINAL_BODY)
    expect(op.extra).toMatchObject({
      phase: 'active',
      counters: { auto_restart: 0, reject_streak: 0, gate_fail_streak: 0 },
    })
  })

  it('CMD-03 `/default` 只改工作流覆盖，正文原样带回', async () => {
    const h = makeInboundHarness({
      entries: { 'active-tasks': [taskEntry()] },
      lastTurn: TURN,
    })

    await handleInbound(h.deps, msg('/default'))

    const op = activeTaskMerge(h.ops)
    expect(op.body).toBe(ORIGINAL_BODY)
    expect(op.extra).toMatchObject({ workflow_override: 'default' })
  })

  it('CMD-04 记忆里没有该条目时正文是空串，不退化成标记串', async () => {
    const h = makeInboundHarness({ entries: {}, lastTurn: TURN })

    await handleInbound(h.deps, msg('/reset'))

    const op = activeTaskMerge(h.ops)
    expect(op.body).toBe('')
    // 反例守卫：原先写的是「（用户 /stop 中止）」这类标记，必须彻底消失
    expect(op.body).not.toMatch(/stop|reset|中止|默认工作流/)
  })
})
