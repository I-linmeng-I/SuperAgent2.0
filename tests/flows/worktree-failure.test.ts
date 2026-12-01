/**
 * 建单时创建任务 worktree 失败 → 必须通知到人，且任务不能往下走。
 *
 * 原实现直接 `await createWorktree(...)`：失败时用户已经收到「开始拆解」，
 * 然后永远没有下文 —— 这是最糟的失败形态（既不成功也不报错）。
 * 现在失败先 `notify.sendFailure`，再把异常抛出去（后面写 gates.json /
 * artifacts.json 都依赖这个目录，不能假装成功继续）。
 */

import { describe, expect, it } from 'vitest'

import type { InboundMessage } from '../../src/domain/message.js'
import { handleInbound } from '../../src/flows/inbound.js'
import { HarnessError } from '../../src/domain/errors.js'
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
    text: '帮我写个网页版五子棋',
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

/** 已初始化（有 project-position），消息才会走 router → createTask */
const POSITION = () =>
  memEntry('calibration', 'project-position', {
    wrong: '尚未成文',
    right: '自动化工厂',
  })

describe('FLOW 建单时 worktree 失败', () => {
  it('FLOW-WT-01 建 worktree 失败 → 通知到人 + 异常上抛', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      entries: { calibration: [POSITION()] },
    })
    h.git.createWorktree.mockRejectedValueOnce(new HarnessError('runtime', 'branch not found'))

    await expect(handleInbound(h.deps, msg())).rejects.toThrow('branch not found')

    expect(h.notify.sendFailure).toHaveBeenCalledTimes(1)
    const report = h.notify.sendFailure.mock.calls[0]![0] as {
      projectId: string
      taskId: string
      scene: string
      failure: unknown
    }
    expect(report.projectId).toBe(PROJECT)
    expect(report.taskId).toBe(TASK)
    expect(report.scene).toBe('建单时创建任务 worktree')
    expect(report.failure).toBeDefined()
  })

  it('FLOW-WT-02 失败后不再继续往下建（不写记忆、不跑工人）', async () => {
    const h = makeInboundHarness({
      decisions: [decisionFixture({ to_agent: null, action: '结单' })],
      entries: { calibration: [POSITION()] },
    })
    h.git.createWorktree.mockRejectedValueOnce(new HarnessError('runtime', '磁盘满了'))

    await expect(handleInbound(h.deps, msg())).rejects.toThrow('磁盘满了')

    // 话题在 worktree 之前就开了（用户能看到话题），但记忆里没有这条任务
    expect(h.openedTopics).toHaveLength(1)
    expect(h.commitOps).not.toHaveBeenCalled()
    expect(h.workerPrompts).toHaveLength(0)
  })
})
