/**
 * 任务结单链路（2026-11-30 修复，对应 docs/orchestration.md §3.3 / §6）。
 *
 * 五条被修掉的缺陷：
 * 1. 审计包不带用户原话 → planner 看不见「用户说完成了」，只能判空转 `UNCERTAIN`；
 * 2. 章程 `confirmed_facts` 永不落盘 → `REJECT` 引不出条款；
 * 3. `UNCERTAIN` / 熔断 / 停滞出口不跑记忆维护 → `project-position` 归纳不出来，
 *    初始化闸门把后续所有消息挡成「只回一句」，项目彻底卡死；
 * 4. 用户回话不重置 `phase` → 一次 `UNCERTAIN` 之后永停 `waiting_user`；
 * 5. 初始化任务结单选合并卡片 → 用户要确认两遍，且文档不并入基线分支。
 */

import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { CONFLICT_RESOLUTION_FILE_NAME } from '../../src/domain/conflict-resolution.js'
import type { InboundMessage } from '../../src/domain/message.js'
import { continueTask } from '../../src/flows/inbound.js'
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
    text: '这个任务就算完成了',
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

describe('CLOSE 审计包内容', () => {
  it('CLOSE-01 用户原话与工人产出同时进审计包', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ verdict: 'PASS', to_agent: null })],
      workerReplies: ['本轮无新增改动，三项已确认。'],
    })

    await continueTask(h.deps, msg(), TASK, '这个任务就算完成了')

    const prompt = h.plannerPrompts[0] ?? ''
    expect(prompt).toContain('[本棒输入 <user_message>]')
    expect(prompt).toContain('这个任务就算完成了')
    expect(prompt).toContain('[本棒输入 <worker_output>]')
    expect(prompt).toContain('本轮无新增改动')
    // 用户在工人产出**之前**：段序固定，越靠前越静态
    expect(prompt.indexOf('<user_message>')).toBeLessThan(prompt.indexOf('<worker_output>'))
  })

  it('CLOSE-02 续棒（输入是工人产出）不带 <user_message>', async () => {
    const h = makeInboundHarness({
      decisions: [
        decisionFixture({ verdict: 'PASS', to_agent: 'worker' }),
        decisionFixture({ verdict: 'PASS', to_agent: null }),
      ],
      workerReplies: ['第一棒完成', '第二棒完成'],
    })

    await continueTask(h.deps, msg(), TASK, '开始')

    expect(h.plannerPrompts[0]).toContain('<user_message>')
    // 第二棒的输入是工人自己的产出，不该再出现用户原话段
    expect(h.plannerPrompts[1]).not.toContain('<user_message>')
  })
})

describe('CLOSE 记忆维护出口', () => {
  it('CLOSE-03 UNCERTAIN 也跑 afterHandoff（否则项目永远初始化不完）', async () => {
    const h = makeInboundHarness({
      decisions: [
        decisionFixture({ verdict: 'UNCERTAIN', action: '人工介入', to_agent: null, reason: '需用户拍板' }),
      ],
    })

    await continueTask(h.deps, msg(), TASK, '随便')
    expect(h.maintenance.afterHandoff).toHaveBeenCalledWith(PROJECT, TASK)
  })

  it('CLOSE-04 停滞止损出口也跑 afterHandoff', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ verdict: 'PASS', to_agent: null })],
      workerReplies: ['等待用户确认：要放到哪个目录？'],
    })

    // 工人产出带「等待用户确认」标记 → 机械护栏转人工，不请模型再判
    await continueTask(h.deps, msg(), TASK, '开始')
    expect(h.maintenance.afterHandoff).toHaveBeenCalledWith(PROJECT, TASK)
  })
})

describe('CLOSE 阶段恢复', () => {
  it('CLOSE-05 用户回话把 waiting_user 拉回 active，且正文原样带回', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ verdict: 'PASS', to_agent: null })],
      charter: { phase: 'waiting_user' },
      lastTurn: { turnSeq: 7, createdAt: '2026-01-01T00:00:07.000Z' },
      entries: {
        'active-tasks': [{ ...memEntry('active-tasks', TASK), body: '原来的任务目标' }],
      },
    })

    await continueTask(h.deps, msg(), TASK, '继续')

    const resumed = h.ops.find(
      (op) =>
        op.op === 'merge' &&
        op.bucket === 'active-tasks' &&
        (op.extra as { phase?: string } | undefined)?.phase === 'active',
    )
    expect(resumed).toBeDefined()
    expect(resumed?.op === 'merge' ? resumed.body : '').toBe('原来的任务目标')
  })
})

describe('CLOSE 初始化任务结单', () => {
  it('CLOSE-06 无冲突直接并入基线并结单，不发合并卡片', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ verdict: 'PASS', action: '结单', to_agent: null })],
      charter: { bootstrap: true },
      entries: { calibration: [memEntry('calibration', 'project-position')] },
    })

    await continueTask(h.deps, msg(), TASK, '三项都确认了')

    // 初始化产出（README / AGENTS.md）必须真的进基线分支，否则下一个任务看不到
    expect(h.git.commitMerge).toHaveBeenCalledTimes(1)
    expect(h.git.removeWorktree).toHaveBeenCalledWith(PROJECT, TASK)
    expect(h.maintenance.onClose).toHaveBeenCalledWith(PROJECT, TASK)
    expect(h.closeTask).toHaveBeenCalledTimes(1)
    // 用户已在对话里确认三项，不该再让他点一次卡片
    expect(h.notify.sendMergeCard).not.toHaveBeenCalled()
    expect(h.notify.sendText).toHaveBeenCalledWith(
      expect.objectContaining({ sourceId: `bootstrap-close:${TASK}` }),
    )
  })

  it('CLOSE-06b 探时干净但原子合并撞上并发冲突 → 退回卡片，不结单', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ verdict: 'PASS', action: '结单', to_agent: null })],
      charter: { bootstrap: true },
      entries: { calibration: [memEntry('calibration', 'project-position')] },
    })
    // 预演干净，真合并时发现别人已经合了同一段
    h.git.commitMerge.mockResolvedValueOnce({ status: 'conflict', files: ['AGENTS.md'] })

    await continueTask(h.deps, msg(), TASK, '三项都确认了')

    expect(h.notify.sendMergeCard).toHaveBeenCalledTimes(1)
    expect(h.notify.sendMergeCard.mock.calls[0]?.[0]).toMatchObject({
      conflictFiles: ['AGENTS.md'],
    })
    expect(h.git.removeWorktree).not.toHaveBeenCalled()
    expect(h.maintenance.onClose).not.toHaveBeenCalled()
    expect(h.closeTask).not.toHaveBeenCalled()
  })

  it('CLOSE-07 初始化任务合并冲突时退回卡片（带冲突文件），不结单', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ verdict: 'PASS', to_agent: null })],
      charter: { bootstrap: true },
    })
    h.git.probeMerge.mockResolvedValueOnce({ status: 'conflict', files: ['AGENTS.md'] })

    await continueTask(h.deps, msg(), TASK, '确认')

    expect(h.notify.sendMergeCard).toHaveBeenCalledTimes(1)
    expect(h.notify.sendMergeCard.mock.calls[0]?.[0]).toMatchObject({
      conflictFiles: ['AGENTS.md'],
    })
    expect(h.git.commitMerge).not.toHaveBeenCalled()
    expect(h.closeTask).not.toHaveBeenCalled()
  })

  it('CLOSE-08 普通任务仍走合并卡片，不直接关任务', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ verdict: 'PASS', to_agent: null })],
    })

    await continueTask(h.deps, msg(), TASK, '做完了')

    expect(h.notify.sendMergeCard).toHaveBeenCalledTimes(1)
    expect(h.closeTask).not.toHaveBeenCalled()
    expect(h.git.commitMerge).not.toHaveBeenCalled()
  })
})

describe('CLOSE 章程提炼接线', () => {
  it('CLOSE-09 用户轮次触发提炼，结果写进 active-tasks', async () => {
    const extractCharter = vi.fn(async () => ({
      extra: {
        confirmed_facts: [
          { id: 'F1', text: '必须支持导出', source_turn: 1, status: 'active' as const },
        ],
        non_goals: ['不做多端同步'],
      },
    }))
    const h = makeInboundHarness({
      decisions: [decisionFixture({ verdict: 'PASS', to_agent: null })],
      extractCharter,
    })

    await continueTask(h.deps, msg(), TASK, '必须支持导出，不要做多端同步')

    expect(extractCharter).toHaveBeenCalledTimes(1)
    const write = h.ops.find(
      (op) => op.op === 'merge' && (op.extra as { confirmed_facts?: unknown[] })?.confirmed_facts?.length,
    )
    expect(write).toBeDefined()
    expect(
      (write?.extra as { confirmed_facts: Array<{ id: string }> }).confirmed_facts[0]?.id,
    ).toBe('F1')
  })

  it('CLOSE-10 续棒不再提炼（只有用户轮次能成为事实）', async () => {
    const extractCharter = vi.fn(async () => undefined)
    const h = makeInboundHarness({
      decisions: [
        decisionFixture({ verdict: 'PASS', to_agent: 'worker' }),
        decisionFixture({ verdict: 'PASS', to_agent: null }),
      ],
      extractCharter,
      workerReplies: ['第一棒', '第二棒'],
    })

    await continueTask(h.deps, msg(), TASK, '开始')

    expect(extractCharter).toHaveBeenCalledTimes(1)
  })
})

describe('CLOSE 冲突说明接线', () => {
  it('CLOSE-11 worktree 内的 conflict-resolution.md 原文进合并卡片，且提交前删掉', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ verdict: 'PASS', to_agent: null })],
    })
    const notesFile = join(h.worktree, CONFLICT_RESOLUTION_FILE_NAME)
    writeFileSync(notesFile, '  AGENTS.md 里两段都保留了，第 12 行合并成一句。  \n', 'utf8')
    h.git.probeMerge.mockResolvedValueOnce({ status: 'conflict', files: ['AGENTS.md'] })

    await continueTask(h.deps, msg(), TASK, '做完了')

    expect(h.notify.sendMergeCard).toHaveBeenCalledTimes(1)
    const card = h.notify.sendMergeCard.mock.calls[0]?.[0] as {
      conflictFiles?: string[]
      conflictNotes?: string
    }
    expect(card.conflictFiles).toEqual(['AGENTS.md'])
    // 只交原文（去首尾空白），不加评价
    expect(card.conflictNotes).toBe('AGENTS.md 里两段都保留了，第 12 行合并成一句。')
    // 该文件不随任务分支走
    expect(existsSync(notesFile)).toBe(false)
  })

  it('CLOSE-12 工人没写冲突说明时卡片不带 conflictNotes 键', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ verdict: 'PASS', to_agent: null })],
    })

    await continueTask(h.deps, msg(), TASK, '做完了')

    expect(h.notify.sendMergeCard).toHaveBeenCalledTimes(1)
    expect(h.notify.sendMergeCard.mock.calls[0]?.[0]).not.toHaveProperty('conflictNotes')
  })
})
