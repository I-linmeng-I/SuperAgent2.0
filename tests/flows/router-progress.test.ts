/**
 * router 归属判定只看「任务干到哪了」。
 *
 * 缺陷动机：判定 prompt 原来的章程段里塞的是「task_id | 标题 | 阶段」清单 —— 与记忆段
 * 的 `active-tasks` 完全重复，且标题看不出进展，模型没有任何依据判断「这句话是不是在
 * 延续某个任务」。现在章程段整个不传，改成注入各任务的已完成 / 待办。
 */

import { describe, expect, it } from 'vitest'

import { renderProgressForRouter } from '../../src/domain/progress.js'
import type { InboundMessage } from '../../src/domain/message.js'
import { handleInbound } from '../../src/flows/inbound.js'
import type { ProgressSnapshot, ProgressStore } from '../../src/flows/progress-file.js'
import { PROJECT, decisionFixture, makeInboundHarness, memEntry } from './inbound-harness.js'

function msg(over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    kind: 'message',
    projectId: PROJECT,
    isDefaultRoute: false,
    text: '登录页的报错文案再改一下',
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

function progressStore(data: Record<string, ProgressSnapshot>): ProgressStore {
  return {
    read: async (_projectId, taskId) => data[taskId] ?? { done: [], todos: [] },
    write: async () => undefined,
    remove: async () => undefined,
  }
}

/** 已初始化项目 + 一个活跃任务 + 无任务绑定的消息 → 走 router */
function harnessWith(progress?: ProgressStore) {
  return makeInboundHarness({
    decisions: [decisionFixture({ to_agent: null, action: '结单' })],
    routerDecision: { decision: 'create', title: '查天气' },
    entries: {
      'project-memory': [memEntry('project-memory', 'project-position', { wrong: 'x', right: 'y' })],
      'active-tasks': [
        memEntry('active-tasks', 'task-1', { task_id: 'task-1', phase: 'active' }),
        memEntry('active-tasks', 'task-2', { task_id: 'task-2', phase: 'active' }),
      ],
    },
    ...(progress ? { progress } : {}),
  })
}

describe('router 进度注入', () => {
  it('注入各任务的已完成与待办，且不再有章程段', async () => {
    const h = harnessWith(
      progressStore({
        'task-1': { done: ['搭好路由', '写完表单组件'], todos: ['补错误提示文案', '加一条提交流程单测'] },
      }),
    )

    await handleInbound(h.deps, msg())

    expect(h.routerPrompts).toHaveLength(1)
    const prompt = h.routerPrompts[0]!
    expect(prompt).toContain('[任务进度 <task_progress>]')
    expect(prompt).toContain('- task-1 | active-tasks:task-1')
    expect(prompt).toContain('已完成：搭好路由 · 写完表单组件')
    expect(prompt).toContain('待办：补错误提示文案 · 加一条提交流程单测')
    // 没有进度的任务也点名，避免模型以为它不存在
    expect(prompt).toContain('（无进度记录）')
    // 与记忆段重复的章程清单整段删除
    expect(prompt).not.toContain('[任务章程 <task_charter>]')
  })

  it('没有进度存储 → 不输出进度段，也不凭空造章程段', async () => {
    const h = harnessWith()

    await handleInbound(h.deps, msg())

    expect(h.routerPrompts).toHaveLength(1)
    const prompt = h.routerPrompts[0]!
    expect(prompt).not.toContain('[任务进度 <task_progress>]')
    expect(prompt).not.toContain('[任务章程 <task_charter>]')
  })
})

describe('renderProgressForRouter', () => {
  it('空清单返回空串（调用方据此整段不输出）', () => {
    expect(renderProgressForRouter([])).toBe('')
  })

  it('done 取最近 5 条、todos 取前 6 条', () => {
    const text = renderProgressForRouter([
      {
        taskId: 't',
        title: '标题',
        done: ['d1', 'd2', 'd3', 'd4', 'd5', 'd6'],
        todos: ['t1', 't2', 't3', 't4', 't5', 't6', 't7'],
      },
    ])
    expect(text).not.toContain('d1')
    expect(text).toContain('d6')
    expect(text).toContain('t6')
    expect(text).not.toContain('t7')
  })

  it('单任务块超长被截断，不会把总量撑爆', () => {
    const text = renderProgressForRouter([
      { taskId: 't', title: '长'.repeat(400), done: [], todos: [] },
    ])
    expect([...text].length).toBeLessThanOrEqual(301)
    expect(text.endsWith('…')).toBe(true)
  })
})
