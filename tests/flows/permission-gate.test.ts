/**
 * 建单前的飞书权限闸门（需求：每次会话开始、哪怕初始化任务，也要先校验权限）。
 *
 * 约定：
 * - 只在**建单**时查（不是每条消息）；
 * - 缺必检权限 / 查询抛错 → 不建任务，发一张只有「重试」的卡片；
 * - 「重试」接着被挡下的那次建单开工，仍失败就换 token 再发一张新卡。
 */

import { describe, expect, it } from 'vitest'

import type { PermissionCheckResult } from '../../src/domain/channel-status.js'
import type { InboundMessage } from '../../src/domain/message.js'
import { handleInbound, retryPermissionCreate } from '../../src/flows/inbound.js'
import type { PendingCreateIntent } from '../../src/flows/pending-create.js'
import { PROJECT, TASK, decisionFixture, makeInboundHarness, memEntry } from './inbound-harness.js'

function msg(over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    kind: 'message',
    projectId: PROJECT,
    isDefaultRoute: false,
    text: '帮我做个网页版五子棋',
    attachments: [],
    userId: 'u1',
    senderName: '小明',
    at: 0,
    chatId: 'oc_1',
    messageId: 'om_1',
    chatMode: 'group',
    mentionedBot: true,
    deliveryMode: 'normal',
    ...over,
  }
}

const MISSING = { scope: 'im:message.group_msg', description: '获取群组中非@机器人消息', required: true }
const GRANTED = { scope: 'im:message:readonly', description: '获取单聊、群组消息', required: true }

function perm(over: Partial<PermissionCheckResult> = {}): PermissionCheckResult {
  return {
    projectId: PROJECT,
    appId: 'app-1',
    ok: false,
    checkedAt: 0,
    grantedScopes: [GRANTED.scope],
    missingRequired: [MISSING],
    missingOptional: [],
    scopes: [
      { ...GRANTED, granted: true },
      { ...MISSING, granted: false },
    ],
    ...over,
  }
}

/** 内存版待建意图（测的是编排语义，不需要真落盘） */
function makeStore() {
  const intents = new Map<string, PendingCreateIntent>()
  let seq = 0
  return {
    intents,
    async create(draft: Omit<PendingCreateIntent, 'token' | 'createdAt'>): Promise<string> {
      const token = `tok-${(seq += 1)}`
      intents.set(token, { ...draft, token, createdAt: seq })
      return token
    },
    async load(_projectId: string, token: string): Promise<PendingCreateIntent | undefined> {
      return intents.get(token)
    },
    async remove(_projectId: string, token: string): Promise<void> {
      intents.delete(token)
    },
  }
}

/** 可变的权限结果：同一份 fake 在不同阶段返回不同结论 */
function mutableChannel(initial: PermissionCheckResult | Error) {
  const state = { next: initial as PermissionCheckResult | Error, calls: 0 }
  return {
    state,
    channel: {
      permissions: async () => {
        state.calls += 1
        if (state.next instanceof Error) throw state.next
        return state.next
      },
      status: () => undefined,
    },
  }
}

describe('PERM 建单前的飞书权限闸门', () => {
  it('PERM-01 缺必检权限：不建任务，只发一张带缺失清单的卡片', async () => {    const store = makeStore()
    const { channel } = mutableChannel(perm())
    const h = makeInboundHarness({
      decisions: [],
      entries: { calibration: [memEntry('calibration', 'project-position', {})] },
      channel,
      pendingCreate: store,
    })

    const outcome = await handleInbound(h.deps, msg())

    expect(outcome.kind).toBe('ignored')
    expect(h.openedTopics).toHaveLength(0)
    expect(h.git.createWorktree).not.toHaveBeenCalled()
    expect(h.commitOps).not.toHaveBeenCalled()
    expect(h.runtimeRestart).not.toHaveBeenCalled()
    expect(h.notify.sendPermissionCard).toHaveBeenCalledTimes(1)

    const card = h.notify.sendPermissionCard.mock.calls[0]![0] as {
      projectId: string
      body: string
      token: string
      target: { chatId: string; messageId: string }
    }
    expect(card.projectId).toBe(PROJECT)
    expect(card.target).toEqual({ chatId: 'oc_1', messageId: 'om_1' })
    expect(card.body).toContain('未处理、未建任务')
    expect(card.body).toContain('im:message.group_msg')
    // 只列缺失项：已开通的权限不再铺进卡片
    expect(card.body).not.toContain('im:message:readonly')
    expect(store.intents.get(card.token)?.messageId).toBe('om_1')
  })

  it('PERM-02 权限查询抛错也拦截（飞书都查不清就不该开工）', async () => {
    const { channel } = mutableChannel(new Error('tenant_access_token failed'))
    const h = makeInboundHarness({ decisions: [], channel, pendingCreate: makeStore() })

    const outcome = await handleInbound(h.deps, msg())

    expect(outcome.kind).toBe('ignored')
    expect(h.openedTopics).toHaveLength(0)
    const body = (h.notify.sendPermissionCard.mock.calls[0]![0] as { body: string }).body
    expect(body).toContain('tenant_access_token failed')
    expect(body).toContain('未处理、未建任务')
  })

  it('PERM-03 权限齐全：照常建单，不发权限卡', async () => {
    const { channel } = mutableChannel(perm({ ok: true, missingRequired: [], missingOptional: [] }))
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      channel,
      pendingCreate: makeStore(),
    })

    const outcome = await handleInbound(h.deps, msg())

    expect(outcome.kind).toBe('created')
    expect(outcome.taskId).toBe(TASK)
    expect(h.notify.sendPermissionCard).not.toHaveBeenCalled()
  })

  it('PERM-04 通信层未接入（离线）：不拦截', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
    })

    const outcome = await handleInbound(h.deps, msg())

    expect(outcome.kind).toBe('created')
    expect(h.notify.sendPermissionCard).not.toHaveBeenCalled()
  })

  it('PERM-05 初始化任务同样过闸门', async () => {
    const { channel } = mutableChannel(perm())
    const h = makeInboundHarness({ decisions: [], channel, pendingCreate: makeStore() })

    // 没有 project-position = 初始化任务
    const outcome = await handleInbound(h.deps, msg())

    expect(outcome.kind).toBe('ignored')
    expect(h.commitOps).not.toHaveBeenCalled()
    expect(h.git.createWorktree).not.toHaveBeenCalled()
    expect(h.notify.sendPermissionCard).toHaveBeenCalledTimes(1)
  })

  it('PERM-06 `/default <文字>` 建单同样过闸门', async () => {
    const { channel } = mutableChannel(perm())
    const h = makeInboundHarness({ decisions: [], channel, pendingCreate: makeStore() })

    const outcome = await handleInbound(h.deps, msg({ text: '/default 做个网页' }))

    // 指令本身仍被路由成 `command`，但建单被闸门拦下
    expect(outcome.kind).toBe('command')
    expect(h.git.createWorktree).not.toHaveBeenCalled()
    expect(h.notify.sendPermissionCard).toHaveBeenCalledTimes(1)
    expect(h.openedTopics).toHaveLength(0)
  })

  it('PERM-07 重试通过：接着原来的请求建单，token 被消费', async () => {
    const store = makeStore()
    const { state, channel } = mutableChannel(perm())
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      channel,
      pendingCreate: store,
    })

    expect((await handleInbound(h.deps, msg())).kind).toBe('ignored')
    const token = (h.notify.sendPermissionCard.mock.calls[0]![0] as { token: string }).token

    state.next = perm({ ok: true, missingRequired: [], missingOptional: [] })
    const outcome = await retryPermissionCreate(h.deps, {
      projectId: PROJECT,
      token,
      target: { chatId: 'oc_1', messageId: 'om_card' },
      operatorId: 'u1',
    })

    expect(outcome.kind).toBe('created')
    expect(outcome.taskId).toBe(TASK)
    expect(store.intents.size).toBe(0)
    // 原消息仍是建话题的锚点
    expect(h.openedTopics).toHaveLength(1)
    expect(h.notify.sendPermissionCard).toHaveBeenCalledTimes(1)
  })

  it('PERM-08 重试仍失败：旧 token 作废，换新 token 再发一张卡', async () => {
    const store = makeStore()
    const { channel } = mutableChannel(perm())
    const h = makeInboundHarness({ decisions: [], channel, pendingCreate: store })

    await handleInbound(h.deps, msg())
    const first = (h.notify.sendPermissionCard.mock.calls[0]![0] as { token: string }).token

    const outcome = await retryPermissionCreate(h.deps, {
      projectId: PROJECT,
      token: first,
      target: { chatId: 'oc_1', messageId: 'om_card' },
    })

    expect(outcome.kind).toBe('ignored')
    expect(h.notify.sendPermissionCard).toHaveBeenCalledTimes(2)
    const second = (h.notify.sendPermissionCard.mock.calls[1]![0] as { token: string }).token
    expect(second).not.toBe(first)
    expect(store.intents.has(first)).toBe(false)
    expect(store.intents.has(second)).toBe(true)
    expect(h.git.createWorktree).not.toHaveBeenCalled()
  })

  it('PERM-09 失效 token：如实回一句，不建任务、不发卡', async () => {
    const h = makeInboundHarness({ decisions: [], channel: mutableChannel(perm()).channel, pendingCreate: makeStore() })

    const outcome = await retryPermissionCreate(h.deps, {
      projectId: PROJECT,
      token: 'tok-gone',
      target: { chatId: 'oc_1', messageId: 'om_card' },
      operatorId: 'u1',
    })

    expect(outcome.kind).toBe('ignored')
    expect(h.notify.askUser).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: PROJECT, userId: 'u1' }),
    )
    expect(h.notify.sendPermissionCard).not.toHaveBeenCalled()
    expect(h.git.createWorktree).not.toHaveBeenCalled()
  })

  it('PERM-10 未接暂存能力时退回文字回执（不能假装成功）', async () => {
    const h = makeInboundHarness({ decisions: [], channel: mutableChannel(perm()).channel })

    const outcome = await handleInbound(h.deps, msg())

    expect(outcome.kind).toBe('ignored')
    expect(h.notify.sendPermissionCard).not.toHaveBeenCalled()
    expect(h.notify.askUser).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT,
        format: 'markdown',
        text: expect.stringContaining('未处理、未建任务'),
      }),
    )
    expect(h.git.createWorktree).not.toHaveBeenCalled()
  })

  it('PERM-11 缺事件/回调订阅：同样拦住建单，并只列缺失项', async () => {
    const { channel } = mutableChannel(
      perm({
        missingRequired: [],
        missingEvents: [
          { event: 'im.message.receive_v1', description: '接收用户消息', required: true },
        ],
        missingCallbacks: [
          { event: 'card.action.trigger', description: '卡片按钮回调', required: true },
        ],
        eventsChecked: true,
        callbacksChecked: true,
      }),
    )
    const h = makeInboundHarness({ decisions: [], channel, pendingCreate: makeStore() })

    const outcome = await handleInbound(h.deps, msg())

    expect(outcome.kind).toBe('ignored')
    expect(h.notify.sendPermissionCard).toHaveBeenCalledTimes(1)
    const card = h.notify.sendPermissionCard.mock.calls[0]![0] as { title: string; body: string }
    expect(card.title).toContain('事件/回调订阅缺失')
    expect(card.body).toContain('im.message.receive_v1')
    expect(card.body).toContain('card.action.trigger')
    expect(card.body).not.toContain('im:message:readonly')
    expect(h.git.createWorktree).not.toHaveBeenCalled()
  })

  it('PERM-12 权限与订阅全部就位：照常建单', async () => {
    const { channel } = mutableChannel(
      perm({
        ok: true,
        missingRequired: [],
        missingOptional: [],
        eventsChecked: true,
        callbacksChecked: true,
      }),
    )
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      channel,
      pendingCreate: makeStore(),
    })

    const outcome = await handleInbound(h.deps, msg())

    expect(outcome.kind).toBe('created')
    expect(h.notify.sendPermissionCard).not.toHaveBeenCalled()
  })

  it('PERM-13 订阅状态未知不误判为缺失：不拦建单，只提示未确认', async () => {
    const { channel } = mutableChannel(
      perm({ ok: true, missingRequired: [], missingOptional: [], subscriptionsError: 'no scope' }),
    )
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      channel,
      pendingCreate: makeStore(),
    })

    const outcome = await handleInbound(h.deps, msg())

    expect(outcome.kind).toBe('created')
    expect(h.notify.sendPermissionCard).not.toHaveBeenCalled()
  })
})
