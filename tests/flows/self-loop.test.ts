/**
 * 自交接空转护栏（`flows/inbound.ts` PASS 分支的机械护栏）。
 *
 * 背景（2026-11-30 实测）：初始化任务里工人在问「项目定位对不对」，
 * `planner` 连判两次 `PASS + to_agent = worker`，第二轮工人明确说
 * 「我收到的只有上一棒的回传，没有你的确认」，仍在自转、永不转人工。
 *
 * 两条护栏都是机械判据（机器标记 + 交接拓扑），不判断产出内容质量：
 * 1. 工人产出里写了「等待用户确认」；
 * 2. 连续自交接达上限。
 */

import { describe, expect, it } from 'vitest'

import type { InboundMessage } from '../../src/domain/message.js'
import {
  MAX_SELF_HANDOFF,
  WAITING_USER_MARKER,
  declaresWaitingUser,
  handleInbound,
} from '../../src/flows/inbound.js'
import {
  PROJECT,
  TASK,
  decisionFixture,
  makeInboundHarness,
  memEntry,
} from './inbound-harness.js'

function msg(over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    kind: 'message',
    projectId: PROJECT,
    isDefaultRoute: false,
    text: '在仓库里新建 hello.txt',
    attachments: [],
    userId: 'u1',
    at: 0,
    chatId: 'oc_1',
    messageId: 'om_1',
    chatMode: 'group',
    mentionedBot: true,
    deliveryMode: 'normal',
    ...over
  }
}

const POSITION = () =>
  memEntry('calibration', 'project-position', { wrong: '未成文', right: '自动化工厂' })

/** 已初始化，走普通任务路径 */
const launched = { calibration: [POSITION()] }

describe('自交接空转护栏', () => {
  it('declaresWaitingUser 只认约定标记', () => {
    expect(declaresWaitingUser(`这一步做完了。${WAITING_USER_MARKER}：项目定位对吗？`)).toBe(true)
    expect(declaresWaitingUser('第 1 棒完成')).toBe(false)
  })

  it('工人在等用户回答 + planner 判 PASS 自交接 → 只跑一棒就转人工', async () => {
    const h = makeInboundHarness({
      entries: launched,
      decisions: [
        // planner 漏判：工人明显在问，却给了 PASS + 自交接
        decisionFixture({ to_agent: 'worker', action: '正常流转' }),
        decisionFixture({ to_agent: 'worker', action: '正常流转' }),
      ],
      workerReplies: [
        `${WAITING_USER_MARKER}：项目定位「自动化工厂」对吗？`,
        `${WAITING_USER_MARKER}：还在等你确认`,
      ],
    })

    await handleInbound(h.deps, msg())

    // 没有第二轮：一棒就停
    expect(h.workerPrompts).toHaveLength(1)
    expect(h.notify.askUser).toHaveBeenCalledTimes(1)
    const text = String(h.notify.askUser.mock.calls[0]![0].text)
    expect(text).toContain('需你确认')
    expect(text).toContain('等你')
    // 状态落 waiting_user
    const merge = h.ops.filter((op) => op.op === 'merge' && op.bucket === 'active-tasks').at(-1)
    expect(merge?.extra?.phase).toBe('waiting_user')
  })

  it('没有标记时允许一次自交接，第二次再拦（单角色多轮仍可用）', async () => {
    const h = makeInboundHarness({
      entries: launched,
      decisions: [
        decisionFixture({ to_agent: 'worker', action: '正常流转' }),
        decisionFixture({ to_agent: 'worker', action: '正常流转' }),
        decisionFixture({ to_agent: 'worker', action: '正常流转' }),
      ],
      workerReplies: ['第 1 棒：写了 hello.txt', '第 2 棒：补了 readme', '第 3 棒：不该跑到这'],
    })

    await handleInbound(h.deps, msg())

    expect(MAX_SELF_HANDOFF).toBe(1)
    expect(h.workerPrompts).toHaveLength(MAX_SELF_HANDOFF + 1)
    expect(h.notify.askUser).toHaveBeenCalledTimes(1)
    expect(String(h.notify.askUser.mock.calls[0]![0].text)).toContain('连续自交接')
  })

  it('结单判定的正文含等待用户确认标记时仍然发合并卡片', async () => {
    const h = makeInboundHarness({
      entries: launched,
      workflow: [
        {
          role: 'writer',
          isEntry: true,
          expectedOutput: '写',
          handsOffTo: [],
          maxRejectRounds: 2,
        },
      ],
      decisions: [decisionFixture({ to_agent: null, action: '提议合并' })],
      workerReplies: [
        `${WAITING_USER_MARKER}：这两项可以点「批准合并」吗？`,
      ],
    })

    await handleInbound(h.deps, msg())

    expect(h.notify.sendMergeCard).toHaveBeenCalledTimes(1)
    expect(h.notify.askUser).not.toHaveBeenCalled()
    expect(String(h.notify.sendMergeCard.mock.calls[0]![0].workerText)).toContain(
      WAITING_USER_MARKER,
    )
  })

  it('多角色入口方案角色等用户拍板时，即使审计误判 PASS + to_agent=null 也不发合并卡', async () => {
    const h = makeInboundHarness({
      entries: launched,
      workflow: [
        {
          role: 'design',
          isEntry: true,
          expectedOutput: '给出方案并等用户确认',
          handsOffTo: ['coder'],
          maxRejectRounds: 0,
        },
        {
          role: 'coder',
          isEntry: false,
          expectedOutput: '实现代码',
          handsOffTo: [],
          maxRejectRounds: 2,
        },
      ],
      decisions: [
        decisionFixture({
          verdict: 'PASS',
          to_agent: null,
          action: '维持现方案，等待用户拍板',
        }),
      ],
      workerReplies: [
        `方案已给出，未改代码。\n\n${WAITING_USER_MARKER}：地面朝向取哪个口径（A/B/C）`,
      ],
    })

    await handleInbound(h.deps, msg())

    expect(h.notify.sendMergeCard).not.toHaveBeenCalled()
    expect(h.notify.askUser).toHaveBeenCalledTimes(1)
    const merge = h.ops.filter((op) => op.op === 'merge' && op.bucket === 'active-tasks').at(-1)
    expect(merge?.extra?.phase).toBe('waiting_user')
  })

  it('换角色交接不受自交接上限影响', async () => {
    const h = makeInboundHarness({
      entries: launched,
      workflow: [
        {
          role: 'writer',
          isEntry: true,
          expectedOutput: '写',
          handsOffTo: ['checker'],
          maxRejectRounds: 2,
        },
        {
          role: 'checker',
          isEntry: false,
          expectedOutput: '查',
          handsOffTo: [],
          maxRejectRounds: 2,
        },
      ],
      decisions: [
        decisionFixture({ to_agent: 'checker', action: '正常流转' }),
        decisionFixture({ to_agent: null, action: '结单' }),
      ],
      workerReplies: ['写完了', '查完了'],
    })

    await handleInbound(h.deps, msg())

    expect(h.workerPrompts).toHaveLength(2)
    expect(h.notify.sendMergeCard).toHaveBeenCalledTimes(1)
    expect(h.notify.askUser).not.toHaveBeenCalled()
  })
})
