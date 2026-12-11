/**
 * 自交接空转护栏（`flows/inbound.ts` PASS 分支的机械护栏）。
 *
 * 背景（2026-11-30 实测）：初始化任务里工人在问「项目定位对不对」，
 * `planner` 连判两次 `PASS + to_agent = worker`，第二轮工人明确说
 * 「我收到的只有上一棒的回传，没有你的确认」，仍在自转、永不转人工。
 *
 * 只剩交接拓扑一条判据（连续自交接达上限）。原有第二条「工人正文里写了
 * `等待用户确认` 就转人工」2026-12-11 删除：它从自然语言嗅探语义，还会推翻
 * planner 刚做完的判定（`t-mxisd68e-002` 实测同一轮两条自相矛盾的消息）。
 * 「工人是在等用户还是在干活」归 planner 判（`AUD-WAIT-01`、`AUD-LIVE-08`）。
 */

import { describe, expect, it } from 'vitest'

import type { InboundMessage } from '../../src/domain/message.js'
import { MAX_SELF_HANDOFF, handleInbound } from '../../src/flows/inbound.js'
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
  it('工人正文写了「等待用户确认」，planner 判 PASS 自交接 → 代码不推翻，只按拓扑放行一次', async () => {
    const h = makeInboundHarness({
      entries: launched,
      decisions: [
        decisionFixture({ to_agent: 'worker', action: '正常流转' }),
        decisionFixture({ to_agent: 'worker', action: '正常流转' }),
        decisionFixture({ to_agent: 'worker', action: '正常流转' }),
      ],
      workerReplies: [
        '等待用户确认：项目定位「自动化工厂」对吗？',
        '第 2 棒：按上一棒结论继续',
        '第 3 棒：不该跑到这',
      ],
    })

    await handleInbound(h.deps, msg())

    // 正文里的标记不再中断：第一棒后照 planner 判定续跑，第二棒后撞拓扑上限
    expect(h.workerPrompts).toHaveLength(MAX_SELF_HANDOFF + 1)
    expect(h.notify.askUser).toHaveBeenCalledTimes(1)
    const text = String(h.notify.askUser.mock.calls[0]![0].text)
    expect(text).toContain('需你确认')
    expect(text).toContain('连续自交接')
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
    const marker = '等待用户确认'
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
      workerReplies: [`${marker}：这两项可以点「批准合并」吗？`],
    })

    await handleInbound(h.deps, msg())

    expect(h.notify.sendMergeCard).toHaveBeenCalledTimes(1)
    expect(h.notify.askUser).not.toHaveBeenCalled()
    expect(String(h.notify.sendMergeCard.mock.calls[0]![0].workerText)).toContain(marker)
  })

  it('planner 判 PASS + to_agent=null 就发合并卡，代码不猜正文语义', async () => {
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
      decisions: [decisionFixture({ verdict: 'PASS', to_agent: null, action: '正常流转' })],
      workerReplies: ['方案已给出，未改代码。\n\n等待用户确认：地面朝向取哪个口径（A/B/C）'],
    })

    await handleInbound(h.deps, msg())

    // planner 该判 UNCERTAIN 的漏判由 AUD-WAIT-* 评测管；代码不二次判定
    expect(h.notify.sendMergeCard).toHaveBeenCalledTimes(1)
    expect(h.notify.askUser).not.toHaveBeenCalled()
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