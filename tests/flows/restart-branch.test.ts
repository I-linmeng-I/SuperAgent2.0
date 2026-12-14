/**
 * `RESTART` 分支的复述短轮（docs/orchestration.md §7.2）：
 * 重开上下文 → 工人只读复述 → planner 判复述 → 判对才进执行轮。
 *
 * 熔断语义（`src/flows/circuit.ts`）：`restate_round` 用 `>=`，上限 N 恰好允许 N 次；
 * 自增发生在判定之后，所以默认上限 1 时，第 1 次复述能跑完、下一轮开头才挂起。
 */

import { describe, expect, it } from 'vitest'

import type { InboundMessage } from '../../src/domain/message.js'
import { CIRCUIT_LIMITS } from '../../src/flows/circuit.js'
import { continueTask } from '../../src/flows/inbound.js'
import { PROJECT, TASK, decisionFixture, makeInboundHarness } from './inbound-harness.js'

function msg(over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    kind: 'message',
    projectId: PROJECT,
    isDefaultRoute: false,
    text: '这个方向不对，重来',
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

describe('RESTART 分支的复述短轮', () => {
  it('RESTART-01 重开 → 复述 → 复述审计走 audit_restate', async () => {
    const h = makeInboundHarness({
      decisions: [
        decisionFixture({ verdict: 'RESTART', deviation_pattern: '偏离了目标' }),
        decisionFixture({ verdict: 'PASS', to_agent: null }),
      ],
      workerReplies: ['第一轮产出', '复述：本轮目标X，避坑点Y', '执行完成'],
    })

    await continueTask(h.deps, msg(), TASK, '这个方向不对，重来')

    // 1) 重开会话：只调一次，sessionKey 是工人的
    expect(h.runtimeRestart).toHaveBeenCalledTimes(1)
    expect(h.runtimeRestart).toHaveBeenCalledWith(PROJECT, `worker:${PROJECT}/${TASK}`)

    // 2) 复述短轮：带重开上下文与只读产出要求
    expect(h.workerPrompts[1]).toContain('[重开上下文]')
    expect(h.workerPrompts[1]).toContain('只输出 3–5 行')

    // 3) 复述审计走 audit_restate 模式
    expect(h.plannerPrompts[1]).toContain('这一轮是偏离重开后的前置复述审校')

    // 4) 复述通过后进执行轮，共 3 棒（首棒 + 复述 + 执行）
    expect(h.workerPrompts.length).toBe(3)
  })

  it('RESTART-02 复述通过后的执行轮判 PASS 时不被 restate_round 误杀，正常发合并卡；再次 RESTART 才触发复述上限挂起', async () => {
    // 场景 A：默认上限 1 时，经历 1 次 RESTART → 复述 PASS → 执行轮 PASS 应正常发合并卡
    const hPass = makeInboundHarness({
      decisions: [
        decisionFixture({ verdict: 'RESTART', deviation_pattern: '偏离了目标' }),
        decisionFixture({ verdict: 'PASS', to_agent: null }),
        decisionFixture({ verdict: 'PASS', to_agent: null }),
      ],
      workerReplies: ['第一轮产出', '复述：本轮目标X，避坑点Y', '执行完成'],
    })

    await continueTask(hPass.deps, msg(), TASK, '这个方向不对，重来')

    expect(hPass.notify.askUser).not.toHaveBeenCalled()
    expect(hPass.notify.sendMergeCard).toHaveBeenCalledTimes(1)

    // 场景 B：若复述通过后的执行轮再次判 RESTART（调高 auto_restart 使 restate_round 先触发），
    // 则因复述轮已用尽（上限 1）挂起找人
    const hAgain = makeInboundHarness({
      decisions: [
        decisionFixture({ verdict: 'RESTART', deviation_pattern: '第一次偏离' }),
        decisionFixture({ verdict: 'PASS', to_agent: null }),
        decisionFixture({ verdict: 'RESTART', deviation_pattern: '第二次仍偏离' }),
      ],
      workerReplies: ['第一轮产出', '复述：本轮目标X', '执行又偏了'],
    })
    hAgain.deps.limits = { circuit: { ...CIRCUIT_LIMITS, auto_restart: 5, restate_round: 1 } }

    await continueTask(hAgain.deps, msg(), TASK, '这个方向不对，重来')

    expect(hAgain.notify.sendHaltCard).toHaveBeenCalledTimes(1)
    const asked = hAgain.notify.sendHaltCard.mock.calls[0]?.[0] as { body: string }
    expect(asked.body).toContain('复述轮已用尽')
    expect(hAgain.notify.sendMergeCard).not.toHaveBeenCalled()
  })

  it('RESTART-03 复述被判 REJECT → 在额度内再复述一次，仍不对才找人', async () => {
    const h = makeInboundHarness({
      // REJECT 必须引用真实存在的条款 id，`allowedFactIds` 取 active 的
      // confirmed_facts 与 NG1..NGn，这里给一条 non_goal 供引用。
      charter: { non_goals: ['不改动既有 API'] },
      decisions: [
        decisionFixture({ verdict: 'RESTART', deviation_pattern: '偏离了目标' }),
        decisionFixture({
          verdict: 'REJECT',
          reason: '复述没抓住目标',
          cited_fact_ids: ['NG1'],
        }),
        decisionFixture({
          verdict: 'REJECT',
          reason: '第二次复述仍然没抓住目标',
          cited_fact_ids: ['NG1'],
        }),
      ],
      workerReplies: ['第一轮产出', '复述：偏了', '复述：还是偏'],
    })

    await continueTask(h.deps, msg(), TASK, '这个方向不对，重来')

    expect(h.runtimeRestart).toHaveBeenCalledTimes(1)
    // 首棒 + 两次复述：一次没说对不等于这活没救，但也不能无限复述
    expect(h.workerPrompts.length).toBe(3)
    expect(h.notify.askUser).toHaveBeenCalledTimes(1)
    const asked = h.notify.askUser.mock.calls[0]?.[0] as { text: string }
    expect(asked.text).toContain('复述未通过')
  })

  it('RESTART-04 调高 restate_round 上限 → 复述通过后正常走到合并卡片', async () => {
    const h = makeInboundHarness({
      decisions: [
        decisionFixture({ verdict: 'RESTART', deviation_pattern: '偏离了目标' }),
        decisionFixture({ verdict: 'PASS', to_agent: null }),
      ],
      workerReplies: ['第一轮产出', '复述：本轮目标X，避坑点Y', '执行完成'],
    })
    h.deps.limits = { circuit: { ...CIRCUIT_LIMITS, restate_round: 5 } }

    await continueTask(h.deps, msg(), TASK, '这个方向不对，重来')

    expect(h.notify.askUser).not.toHaveBeenCalled()
    expect(h.notify.sendMergeCard).toHaveBeenCalledTimes(1)
  })

  it('RESTART-05 fork 之后把工作区还原到被判偏离那一棒的快照', async () => {
    const h = makeInboundHarness({
      decisions: [
        decisionFixture({ verdict: 'RESTART', deviation_pattern: '偏离了目标' }),
        decisionFixture({ verdict: 'PASS', to_agent: null }),
      ],
      workerReplies: ['第一轮产出', '复述：本轮目标X', '执行完成'],
    })

    await continueTask(h.deps, msg(), TASK, '这个方向不对，重来')

    // 快照身份取自 `flow_effects`（本棒开工前拍的那份），不是「最近一次」的猜法
    expect(h.git.restoreSnapshotFrom).toHaveBeenCalledTimes(1)
    const [, , snapshot] = h.git.restoreSnapshotFrom.mock.calls[0] as [
      string,
      string,
      { commitOid: string; treeOid: string },
    ]
    expect(snapshot.commitOid).toBe('snap-commit')
    expect(snapshot.treeOid).toBe('snap-tree')

    // 重开的工人要知道文件已经退回去了，否则会以为偏离产物还在
    expect(h.workerPrompts[1]).toContain('[重开上下文]')
    expect(h.workerPrompts[1]).toContain('已回退到它开始前')
  })

  it('RESTART-06 工作区还原失败不拦重开，但要通知到人', async () => {
    const h = makeInboundHarness({
      decisions: [
        decisionFixture({ verdict: 'RESTART', deviation_pattern: '偏离了目标' }),
        decisionFixture({ verdict: 'PASS', to_agent: null }),
      ],
      workerReplies: ['第一轮产出', '复述：本轮目标X', '执行完成'],
    })
    h.git.restoreSnapshotFrom.mockRejectedValueOnce(new Error('git restore failed'))

    await continueTask(h.deps, msg(), TASK, '这个方向不对，重来')

    // 会话已经换了：重开照常进行
    expect(h.workerPrompts.length).toBe(3)
    const warned = h.notify.sendText.mock.calls
      .map((call) => (call[0] as { text: string }).text)
      .some((text) => text.includes('没能把工作区文件回退到这一轮开始前'))
    expect(warned).toBe(true)
  })

  it('WORKFLOW-ROLE-COLLISION 工作流入口角色叫 planner 时，工人正常轮与复述轮均注入 worker 角色块而非审计员 planner', async () => {
    const h = makeInboundHarness({
      workflow: [
        {
          role: 'planner',
          isEntry: true,
          expectedOutput: '给出含步骤与取舍的方案并等待用户确认',
          handsOffTo: ['coder'],
          maxRejectRounds: 0,
        },
        {
          role: 'coder',
          isEntry: false,
          expectedOutput: '完成实现',
          handsOffTo: [],
          maxRejectRounds: 2,
        },
      ],
      charter: { current_agent: 'planner' },
      decisions: [
        decisionFixture({ verdict: 'RESTART', to_agent: 'planner', deviation_pattern: '偏离了目标' }),
        decisionFixture({ verdict: 'PASS', to_agent: null }),
      ],
      workerReplies: ['第一轮产出', '复述：本轮目标X', '第二棒产出'],
    })
    h.deps.roleBlockFor = (agent) =>
      agent === 'planner'
        ? '【系统审计员 planner.md · 不读代码】'
        : agent === 'worker'
          ? '【工人 worker.md · 五个控制文件】'
          : undefined

    await continueTask(h.deps, msg(), TASK, '帮我出方案')

    expect(h.workerPrompts).toHaveLength(3)
    for (const prompt of h.workerPrompts) {
      expect(prompt).toContain('【工人 worker.md · 五个控制文件】')
      expect(prompt).not.toContain('【系统审计员 planner.md · 不读代码】')
    }
    expect(h.plannerPrompts.length).toBeGreaterThan(0)
    for (const prompt of h.plannerPrompts) {
      expect(prompt).toContain('【系统审计员 planner.md · 不读代码】')
    }
  })
})
