/**
 * 可重试失败：登记 + 失败卡片 + 卡片回调（`src/flows/retry.ts`）。
 *
 * 覆盖：
 * - 未登记的失败不发卡片（点了也没东西可重放）；
 * - 登记后发卡片，同一任务连续失败 `attemptNo` 递增；
 * - 「重试」重放**整条**入站处理（`continueTask`），成功后登记清空；
 * - 同一 `retryKey` 重复点击 / 旧卡片（序号不匹配）被拒绝；
 * - 「放弃」只放弃重试机会，不结单。
 */

import { describe, expect, it, vi } from 'vitest'

import type { InboundMessage } from '../../src/domain/message.js'
import { RetryGate } from '../../src/domain/retry.js'
import {
  handleRetryCardAction,
  reportRetryableFailure,
  RetryRegistry,
} from '../../src/flows/retry.js'
import {
  decisionFixture,
  makeInboundHarness,
  type HarnessOptions,
  PROJECT,
  TASK,
} from './inbound-harness.js'

function msg(text = '帮我改一下'): InboundMessage {
  return {
    kind: 'message',
    projectId: PROJECT,
    isDefaultRoute: false,
    text,
    attachments: [],
    userId: 'u1',
    at: 0,
    chatId: 'oc_1',
    messageId: 'om_1',
    chatMode: 'group',
    mentionedBot: true,
    deliveryMode: 'normal',
    taskId: TASK,
  }
}

function cardValue(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: 'retry',
    taskId: TASK,
    projectId: PROJECT,
    retryKey: `${TASK}:1:1732000000`,
    ...over,
  }
}

function setup() {
  const harness = makeInboundHarness({ decisions: [decisionFixture(), decisionFixture()] })
  const retryRegistry = new RetryRegistry()
  const retryGate = new RetryGate()
  const deps = {
    ...harness.deps,
    notify: harness.deps.notify,
    retryRegistry,
    retryGate,
  }
  return { harness, retryRegistry, retryGate, deps }
}

describe('可重试失败', () => {
  it('RETRY-01 未登记时不发失败卡片', async () => {
    const { harness, retryRegistry } = setup()
    await reportRetryableFailure(
      { notify: harness.deps.notify, retryRegistry },
      { projectId: PROJECT, taskId: TASK, kind: 'runtime', reason: 'boom' },
    )
    expect(harness.notify.sendFailureCard).not.toHaveBeenCalled()
  })

  it('RETRY-02 登记后发卡片，连续失败序号递增', async () => {
    const { harness, retryRegistry } = setup()
    retryRegistry.remember(PROJECT, TASK, msg(), '帮我改一下')
    await reportRetryableFailure(
      { notify: harness.deps.notify, retryRegistry },
      { projectId: PROJECT, taskId: TASK, kind: 'runtime', reason: '第一次' },
    )
    expect(harness.notify.sendFailureCard).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: TASK, attemptNo: 1, kind: 'runtime' }),
    )

    retryRegistry.remember(PROJECT, TASK, msg(), '帮我改一下')
    await reportRetryableFailure(
      { notify: harness.deps.notify, retryRegistry },
      { projectId: PROJECT, taskId: TASK, kind: 'timeout', reason: '第二次' },
    )
    expect(harness.notify.sendFailureCard).toHaveBeenLastCalledWith(
      expect.objectContaining({ attemptNo: 2, kind: 'timeout' }),
    )
  })

  it('RETRY-03 点「重试」重放整条入站处理，成功后清空登记', async () => {
    const { harness, retryRegistry, deps } = setup()
    retryRegistry.remember(PROJECT, TASK, msg(), '帮我改一下')

    const outcome = await handleRetryCardAction(deps, {
      projectId: PROJECT,
      value: cardValue(),
      messageId: 'om_card',
    })

    expect(outcome).toBe('retried')
    expect(harness.workerPrompts).toHaveLength(1)
    expect(retryRegistry.peek(PROJECT, TASK)).toBeUndefined()
  })

  it('RETRY-04 同一 retryKey 重复点击只执行一次', async () => {
    const { harness, retryRegistry, retryGate, deps } = setup()
    retryRegistry.remember(PROJECT, TASK, msg(), '帮我改一下')

    const first = await handleRetryCardAction(deps, {
      projectId: PROJECT,
      value: cardValue(),
      messageId: 'om_card',
    })
    expect(first).toBe('retried')
    expect(harness.workerPrompts).toHaveLength(1)

    // 模拟重投的同一张卡：登记已被清空 → 回「已处理过」，不再驱动工人
    const second = await handleRetryCardAction(deps, {
      projectId: PROJECT,
      value: cardValue(),
      messageId: 'om_card',
    })
    expect(second).toBe('ignored')
    expect(harness.workerPrompts).toHaveLength(1)
    expect(retryGate.decide).toBeDefined()
  })

  it('RETRY-05 旧卡片（attemptNo 不匹配）被拒绝', async () => {
    const { harness, retryRegistry, deps } = setup()
    retryRegistry.remember(PROJECT, TASK, msg(), '帮我改一下')
    retryRegistry.remember(PROJECT, TASK, msg(), '帮我改一下')
    // 当前是第 2 次失败，卡片上还是第 1 次的 retryKey
    const outcome = await handleRetryCardAction(deps, {
      projectId: PROJECT,
      value: cardValue(),
      messageId: 'om_card',
    })
    expect(outcome).toBe('ignored')
    expect(harness.workerPrompts).toHaveLength(0)
    expect(retryRegistry.peek(PROJECT, TASK)?.attemptNo).toBe(2)
  })

  it('RETRY-06 「放弃」清空登记但不结单', async () => {
    const { harness, retryRegistry, deps } = setup()
    retryRegistry.remember(PROJECT, TASK, msg(), '帮我改一下')

    const outcome = await handleRetryCardAction(deps, {
      projectId: PROJECT,
      value: cardValue({ action: 'abandon' }),
      messageId: 'om_card',
    })

    expect(outcome).toBe('abandoned')
    expect(retryRegistry.peek(PROJECT, TASK)).toBeUndefined()
    expect(harness.workerPrompts).toHaveLength(0)
    // 不结单：不做任何 git / 记忆维护动作
    expect(harness.git.commitWorktree).not.toHaveBeenCalled()
  })

  it('RETRY-07 非法载荷直接忽略', async () => {
    const { harness, deps } = setup()
    const outcome = await handleRetryCardAction(deps, {
      projectId: PROJECT,
      value: { action: 'retry' },
      messageId: 'om_card',
    })
    expect(outcome).toBe('ignored')
    expect(harness.workerPrompts).toHaveLength(0)
    expect(vi.isMockFunction(harness.notify.sendFailureCard)).toBe(true)
  })

  it('RETRY-08 planner 失败点击重试：先 abort+rewind 再重跑，仍失败则跳过 planner 输出工人内容并转人工', async () => {
    const { harness, retryRegistry, deps } = setup()
    const abortSpy = vi.spyOn(deps.runtime, 'abort').mockResolvedValue(undefined)
    const listPointsSpy = vi.spyOn(deps.runtime, 'listRewindPoints').mockResolvedValue({
      fileChangeTrackingEnabled: false,
      points: [{ eventId: 'evt-bad', messagePreview: 'bad', timestamp: '2026-12-07T00:00:00Z' }],
    })
    const rewindSpy = vi
      .spyOn(deps.runtime, 'rewind')
      .mockResolvedValue({ eventsDiscarded: 1, filesReverted: 0, filesDeleted: 0 })

    // 让 planner 重跑也持续失败
    vi.spyOn(deps.runtime, 'run').mockRejectedValue(
      new (await import('../../src/domain/errors.js')).HarnessError(
        'invalid-options',
        'Unexpected token `',
      ),
    )

    retryRegistry.remember(PROJECT, TASK, msg(), '帮我改一下', {
      role: 'planner',
      planner: {
        auditInput: {
          projectId: PROJECT,
          taskId: TASK,
          worktreePath: 'D:/wt',
          action: 'worker',
          fromAgent: 'worker',
          toAgent: 'worker',
          workerOutput: '工人已经把核心改动完成了',
          askUser: { userId: 'u1' },
        },
        plannerPrevEventId: 'evt-prev',
        workerTurnSeq: 2,
        workerCreatedAt: '2026-12-07T00:00:00Z',
        currentAgent: 'worker',
        restateRounds: 0,
        selfHandoffs: 0,
      },
    })

    const outcome = await handleRetryCardAction(deps, {
      projectId: PROJECT,
      value: cardValue(),
      messageId: 'om_card_planner',
    })

    expect(outcome).toBe('retried')
    // 不重跑工人
    expect(harness.workerPrompts).toHaveLength(0)
    // 先 abort 再回退掉出错的 planner 输出
    expect(abortSpy).toHaveBeenCalledWith(`review:${PROJECT}/${TASK}`)
    expect(listPointsSpy).toHaveBeenCalledWith(PROJECT, `review:${PROJECT}/${TASK}`)
    expect(rewindSpy).toHaveBeenCalledWith(
      PROJECT,
      `review:${PROJECT}/${TASK}`,
      'evt-bad',
      'conversation',
    )
    // 重试仍失败：跳过 planner 直接发播报（含工人原文 + 人工介入）
    expect(harness.notify.sendHandoff).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: TASK,
        mention: { userId: 'u1' },
        text: expect.stringContaining('工人已经把核心改动完成了'),
      }),
    )
  })

  /**
   * planner 重试拿到判定之后，必须和普通轮走同一套出口。
   *
   * `t-mxn2wz2d-003` 实测：planner 判了「驳回 · 打回 coder」，卡片上写着交回 coder，
   * 会话却直接停死 —— 重试路径只处理 `PASS && !to_agent`，其余判定拿完就 return 了。
   */
  function plannerRetry(
    over: { decisions: ReturnType<typeof decisionFixture>[]; selfHandoffs?: number } & HarnessOptions,
  ) {
    const harness = makeInboundHarness(over)
    const retryRegistry = new RetryRegistry()
    const retryGate = new RetryGate()
    const deps = { ...harness.deps, retryRegistry, retryGate }
    retryRegistry.remember(PROJECT, TASK, msg(), '帮我改一下', {
      role: 'planner',
      planner: {
        auditInput: {
          projectId: PROJECT,
          taskId: TASK,
          worktreePath: 'D:/wt',
          action: 'worker',
          fromAgent: 'worker',
          toAgent: 'worker',
          workerOutput: '工人产出：已补导出',
          askUser: { userId: 'u1' },
        },
        workerTurnSeq: 2,
        workerCreatedAt: '2026-12-07T00:00:00Z',
        currentAgent: 'worker',
        restateRounds: 0,
        selfHandoffs: over.selfHandoffs ?? 0,
      },
    })
    return { harness, deps }
  }

  it('RETRY-09 planner 重试判 REJECT：打回包投给工人接着改', async () => {
    const { harness, deps } = plannerRetry({
      decisions: [
        decisionFixture({
          verdict: 'REJECT',
          action: '打回修改',
          to_agent: 'worker',
          cited_fact_ids: ['F1'],
          reason: '导出没写单测',
        }),
        decisionFixture(),
      ],
      charter: {
        confirmed_facts: [{ id: 'F1', text: '必须支持导出 CSV', source_turn: 1, status: 'active' }],
      },
    })

    const outcome = await handleRetryCardAction(deps, {
      projectId: PROJECT,
      value: cardValue(),
      messageId: 'om_card_reject',
    })

    expect(outcome).toBe('retried')
    expect(harness.workerPrompts).toHaveLength(1)
    expect(harness.workerPrompts[0]).toContain('判定打回，要求修改：')
    expect(harness.workerPrompts[0]).toContain('打回原因：导出没写单测')
    expect(harness.workerPrompts[0]).toContain('涉及条款：F1')
    // 续跑到底：第二棒判 PASS 无下一棒 → 落分支并发合并卡
    expect(harness.git.commitWorktree).toHaveBeenCalled()
    expect(harness.notify.sendMergeCard).toHaveBeenCalled()
  })

  it('RETRY-10 planner 重试判 PASS 且有下一棒：把上一轮产出与交接说明交出去续跑', async () => {
    const { harness, deps } = plannerRetry({
      decisions: [
        decisionFixture({ action: '正常流转', to_agent: 'worker', reason: '还差日志' }),
        decisionFixture(),
      ],
    })

    await handleRetryCardAction(deps, {
      projectId: PROJECT,
      value: cardValue(),
      messageId: 'om_card_pass',
    })

    expect(harness.workerPrompts).toHaveLength(1)
    expect(harness.workerPrompts[0]).toContain('上一轮交回来的内容：')
    expect(harness.workerPrompts[0]).toContain('工人产出：已补导出')
    expect(harness.workerPrompts[0]).toContain('判定的人的交接说明：还差日志')
    expect(harness.maintenance.afterHandoff).toHaveBeenCalled()
    expect(harness.notify.sendMergeCard).toHaveBeenCalled()
  })

  it('RETRY-11 自交接超上限：重试续跑也不能绕过，转人工', async () => {
    const { harness, deps } = plannerRetry({
      decisions: [decisionFixture({ action: '正常流转', to_agent: 'worker', reason: '再来一棒' })],
      selfHandoffs: 1,
    })

    await handleRetryCardAction(deps, {
      projectId: PROJECT,
      value: cardValue(),
      messageId: 'om_card_self',
    })

    expect(harness.workerPrompts).toHaveLength(0)
    expect(harness.notify.askUser).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: TASK, userId: 'u1' }),
    )
  })

  it('RETRY-12 熔断触顶：重试拿到 REJECT 也不续跑，发暂停卡片', async () => {
    const { harness, deps } = plannerRetry({
      decisions: [
        decisionFixture({
          verdict: 'REJECT',
          action: '打回修改',
          to_agent: 'worker',
          cited_fact_ids: ['F1'],
          reason: '又漏了导出',
        }),
      ],
      charter: {
        confirmed_facts: [{ id: 'F1', text: '必须支持导出 CSV', source_turn: 1, status: 'active' }],
        counters: { auto_restart: 0, reject_streak: 2, gate_fail_streak: 0 },
      },
    })

    await handleRetryCardAction(deps, {
      projectId: PROJECT,
      value: cardValue(),
      messageId: 'om_card_halt',
    })

    expect(harness.workerPrompts).toHaveLength(0)
    expect(harness.notify.sendHaltCard).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: TASK }),
    )
  })

  it('RETRY-13 planner 重试判 PASS 无下一棒：结单（落分支 + 合并卡）', async () => {
    const { harness, deps } = plannerRetry({ decisions: [decisionFixture()] })

    await handleRetryCardAction(deps, {
      projectId: PROJECT,
      value: cardValue(),
      messageId: 'om_card_settle',
    })

    expect(harness.workerPrompts).toHaveLength(0)
    expect(harness.git.commitWorktree).toHaveBeenCalled()
    expect(harness.notify.sendMergeCard).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: TASK }),
    )
  })

  it('RETRY-14 planner 重试判 UNCERTAIN：等用户回答，既不续跑也不结单', async () => {
    const { harness, deps } = plannerRetry({
      decisions: [
        decisionFixture({
          verdict: 'UNCERTAIN',
          action: '人工介入',
          to_agent: null,
          reason: '不确定要哪一版配色',
        }),
      ],
    })

    await handleRetryCardAction(deps, {
      projectId: PROJECT,
      value: cardValue(),
      messageId: 'om_card_uncertain',
    })

    expect(harness.workerPrompts).toHaveLength(0)
    expect(harness.git.commitWorktree).not.toHaveBeenCalled()
  })
})
