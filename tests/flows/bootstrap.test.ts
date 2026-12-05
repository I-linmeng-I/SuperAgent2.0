/**
 * 初始化任务的确定性部分（docs/orchestration.md §3.3）：
 *
 * 1. 判定：`calibration.project-position` 存在即已初始化（零 LLM）；
 * 2. 闸门：未初始化时任何普通消息都走初始化任务，且不调 router、不设门禁；
 * 3. 剧本：固定文本写进 bootstrap 工作流的 `expected_output`，用户原话只进数据段；
 * 4. `/reinit`：把 `project-position` 置为 invalidated，下一条消息重新进入初始化；
 * 5. `botAdded` 回执只一句。
 */

import { describe, expect, it } from 'vitest'

import type { InboundMessage } from '../../src/domain/message.js'
import {
  BOOTSTRAP_FIRST_INPUT,
  BOOTSTRAP_OPENING,
  BOOTSTRAP_SCRIPT,
  BOOTSTRAP_TASK_BODY,
  BOOTSTRAP_TASK_TITLE,
  buildBotAddedMessage,
  isProjectInitialized,
} from '../../src/flows/bootstrap.js'
import { handleInbound } from '../../src/flows/inbound.js'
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
    text: '随便乱写：直接把所有功能写完',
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

const POSITION = () =>
  memEntry('project-memory', 'project-position', {
    wrong: '项目定位尚未成文',
    right: '自动化工厂',
  })

describe('BOOT 初始化判定', () => {
  it('有 active 的 project-position → 已初始化', () => {
    expect(isProjectInitialized([POSITION()])).toBe(true)
  })

  it('没有条目 / 只有其他 key / 已 superseded → 未初始化', () => {
    expect(isProjectInitialized([])).toBe(false)
    expect(isProjectInitialized([memEntry('project-memory', 'other-key')])).toBe(false)
    expect(
      isProjectInitialized([memEntry('project-memory', 'project-position', {}, 'superseded')]),
    ).toBe(false)
  })
})

describe('BOOT 剧本', () => {
  it('覆盖项目定位与工作流，并明确原地更新不注水、允许不改文件', () => {
    expect(BOOTSTRAP_SCRIPT).toContain('项目定位')
    expect(BOOTSTRAP_SCRIPT).toContain('工作流')
    expect(BOOTSTRAP_SCRIPT).toContain('原地更新')
    expect(BOOTSTRAP_SCRIPT).toContain('不需要为了显得干活而强行改文件')
  })

  it('协作习惯不单独追问：顺带提到就记，没提不强问', () => {
    expect(BOOTSTRAP_SCRIPT).toContain('协作习惯')
    expect(BOOTSTRAP_SCRIPT).toContain('用户没提也不用专门追问')
    expect(BOOTSTRAP_SCRIPT).not.toContain('第 3 步')
  })

  it('引导说明不和卡片重复，不堆砌机械禁令', () => {
    expect(BOOTSTRAP_SCRIPT).toContain('卡片会自动渲染')
    expect(BOOTSTRAP_SCRIPT).not.toContain('复述三项')
    expect(BOOTSTRAP_SCRIPT).not.toContain('列出你改动了哪些文件')
  })

  it('开场消息用 [初始化] 前缀，不借用 [planner]', () => {
    expect(BOOTSTRAP_OPENING.startsWith('[初始化]')).toBe(true)
    expect(BOOTSTRAP_OPENING).not.toContain('[planner]')
  })
})

describe('BOOT 闸门', () => {
  it('未初始化 + 话题外：建初始化任务，不调 router、不设门禁', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
    })

    const outcome = await handleInbound(h.deps, msg())

    expect(outcome.kind).toBe('created')
    expect(outcome.taskId).toBe(TASK)

    // 固定开场 + 固定标题
    expect(h.openedTopics).toHaveLength(1)
    expect(h.openedTopics[0]!.initialText).toContain(BOOTSTRAP_OPENING)
    expect(h.openedTopics[0]!.title).toBe(BOOTSTRAP_TASK_TITLE)

    // 不调 router（未初始化不需要归属判定）
    expect(h.routerPrompts).toHaveLength(0)

    // 不设门禁：没有 checklist 被写出（空 `gates.json` = 显式无门禁）
    expect(h.writeChecklist).not.toHaveBeenCalled()

    // 写入 bootstrap 工作流：worker 自交接 + 剧本作为产出要求
    const workflowOp = h.ops.find(
      (op) => op.bucket === 'workflow' && op.op === 'add',
    )
    expect(workflowOp).toBeDefined()
    if (workflowOp && workflowOp.op === 'add') {
      expect(workflowOp.entry_key).toBe('worker')
      expect(workflowOp.extra.expected_output).toBe(BOOTSTRAP_SCRIPT)
      expect(workflowOp.extra.hands_off_to).toEqual(['worker'])
      expect(workflowOp.extra.max_reject_rounds).toBe(0)
    }
  })

  it('剧本进入本棒产出要求；第一轮带初始化引导前缀并透传用户原话', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      // 模拟已落库的 bootstrap 工作流
      workflow: [
        {
          role: 'worker',
          isEntry: true,
          expectedOutput: BOOTSTRAP_SCRIPT,
          handsOffTo: ['worker'],
          maxRejectRounds: 0,
        },
      ],
    })

    await handleInbound(h.deps, msg({ text: '顺便在仓库里新建 hello.txt，内容写 hello' }))

    expect(h.workerPrompts).toHaveLength(1)
    const prompt = h.workerPrompts[0]!
    // 剧本在「本棒产出要求」
    expect(prompt).toContain('本棒产出要求')
    expect(prompt).toContain('项目定位')
    // 首轮保留引导前缀并透传用户原话，便于工人结合用户画像灵活沟通
    expect(prompt).toContain(BOOTSTRAP_FIRST_INPUT)
    expect(prompt).toContain('hello.txt')
    // 章程「目标」仍保持精炼的初始化目标
    const taskOp = h.ops.find((op) => op.bucket === 'active-tasks' && op.op === 'add')
    expect(taskOp && taskOp.op === 'add' ? taskOp.body : '').toBe(BOOTSTRAP_TASK_BODY)
  })

  it('已初始化：不建初始化任务，走 router 归属判定', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      routerDecision: { decision: 'create', title: '查天气' },
      entries: { 'project-memory': [POSITION()] },
    })

    const outcome = await handleInbound(h.deps, msg({ text: '帮我查天气' }))

    expect(outcome.kind).toBe('created')
    expect(h.routerPrompts).toHaveLength(1)
    expect(h.openedTopics[0]!.initialText).not.toBe(BOOTSTRAP_OPENING)
    expect(h.openedTopics[0]!.title).toBe('查天气')
    // 已初始化 → 不写 bootstrap 剧本（普通任务首次建单写的是单工位默认流程）
    expect(
      h.ops.some(
        (op) => op.op === 'add' && op.extra.expected_output === BOOTSTRAP_SCRIPT,
      ),
    ).toBe(false)
  })

  it('未初始化时指令仍然可用（不被闸门吞掉）', async () => {
    const h = makeInboundHarness({ decisions: [decisionFixture()] })

    const outcome = await handleInbound(h.deps, msg({ text: '/help' }))

    expect(outcome.kind).toBe('command')
    expect(h.notify.askUser).toHaveBeenCalledTimes(1)
    expect(h.openedTopics).toHaveLength(0)
  })

  it('转人工（UNCERTAIN）：@ 合并进交接消息，不额外再发一条', async () => {
    const h = makeInboundHarness({
      decisions: [
        decisionFixture({ verdict: 'UNCERTAIN', to_agent: null, reason: '项目定位待你确认' }),
      ],
    })

    await handleInbound(h.deps, msg())

    expect(h.notify.sendHandoff).toHaveBeenCalledTimes(1)
    const payload = h.notify.sendHandoff.mock.calls[0]![0] as {
      text: string
      mention?: { userId: string }
    }
    expect(payload.mention?.userId).toBe('u1')
    expect(payload.text).toContain('**planner 判定：待你确认**')
    // 转人工要用工人原文（用户要回答它），不是「我完成了」的那句摘要
    expect(payload.text).not.toContain('我完成了')
    expect(h.notify.askUser).not.toHaveBeenCalled()
  })

  it('旧剧本占位：新建初始化任务时刷新为当前剧本', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ verdict: 'UNCERTAIN', to_agent: null, reason: '待确认' })],
      entries: {
        workflow: [
          memEntry('workflow', 'worker', {
            role: 'worker',
            is_entry: true,
            bootstrap: true,
            expected_output: '旧剧本（上一版的初始化要求）',
            hands_off_to: ['worker'],
            max_reject_rounds: 0,
          }),
        ],
      },
    })

    await handleInbound(h.deps, msg())

    const supersede = h.ops.find((op) => op.op === 'supersede' && op.bucket === 'workflow')
    expect(supersede).toBeDefined()
    if (supersede && supersede.op === 'supersede') {
      expect(supersede.extra.expected_output).toBe(BOOTSTRAP_SCRIPT)
    }
  })

  it('已初始化但工作流仍是初始化占位：建普通任务时换成默认', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      routerDecision: { decision: 'create', title: '查天气' },
      entries: {
        'project-memory': [POSITION()],
        workflow: [
          memEntry('workflow', 'worker', {
            role: 'worker',
            is_entry: true,
            expected_output: BOOTSTRAP_SCRIPT,
            hands_off_to: ['worker'],
            max_reject_rounds: 0,
          }),
        ],
      },
    })

    await handleInbound(h.deps, msg({ text: '帮我查天气' }))

    const supersede = h.ops.find((op) => op.bucket === 'workflow' && op.op === 'supersede')
    expect(supersede).toBeDefined()
    if (supersede && supersede.op === 'supersede') {
      expect(supersede.entry_key).toBe('worker')
      // 占位剧本不得留在普通任务里
      expect(supersede.extra.expected_output).not.toBe(BOOTSTRAP_SCRIPT)
      expect(supersede.extra.hands_off_to).toEqual(['worker'])
    }
  })
})

describe('BOOT /reinit', () => {
  it('已初始化：把 project-position 置为 invalidated 并回执', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture()],
      entries: { 'project-memory': [POSITION()] },
    })

    const outcome = await handleInbound(h.deps, msg({ text: '/reinit', taskId: TASK }))

    expect(outcome.kind).toBe('command')
    const invalidate = h.ops.find((op) => op.op === 'invalidate')
    expect(invalidate).toBeDefined()
    if (invalidate && invalidate.op === 'invalidate') {
      expect(invalidate.bucket).toBe('project-memory')
      expect(invalidate.entry_key).toBe('project-position')
      expect(invalidate.source_ref?.kind).toBe('task_turn')
    }
    expect(String(h.notify.sendText.mock.calls[0]![0].text)).toContain('已重置初始化状态')
  })

  it('未初始化：不写 op，如实回执', async () => {
    const h = makeInboundHarness({ decisions: [decisionFixture()] })

    await handleInbound(h.deps, msg({ text: '/reinit', taskId: TASK }))

    expect(h.ops.some((op) => op.op === 'invalidate')).toBe(false)
    expect(String(h.notify.sendText.mock.calls[0]![0].text)).toContain('尚未初始化')
  })
})

describe('BOOT botAdded 回执', () => {
  it('仓库可用：一句话说明已绑定仓库', () => {
    const text = buildBotAddedMessage({
      projectName: 'SuperAgent',
      repoName: 'SuperAgent2.0',
      repoReady: true,
    })
    expect(text).toContain('[已加群]')
    expect(text).toContain('SuperAgent2.0')
    expect(text).toContain('开始初始化')
  })

  it('仓库不可用：提示先去面板设置 repoPath', () => {
    const text = buildBotAddedMessage({
      projectName: 'SuperAgent',
      repoName: 'SuperAgent2.0',
      repoReady: false,
    })
    expect(text).toContain('尚未绑定可用仓库')
    expect(text).toContain('面板')
  })
})

