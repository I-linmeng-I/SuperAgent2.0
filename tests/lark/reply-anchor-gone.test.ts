/**
 * ANCHOR-GONE：任务的话题根消息被撤回 = 用户彻底不要这个任务。
 *
 * 两个入口都会走到作废回调：撤回事件先到就提前作废；事件没到（后台未订阅 /
 * 进程重启丢了内存索引）则等发送时飞书回 230011 再作废。同一任务只作废一次，
 * 之后该任务所有播报静默出队，不再打 API。
 */

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { ProjectConfig } from '../../src/config/project.js'
import type { OutboundMessage } from '../../src/domain/message.js'
import { isReplyAnchorGone } from '../../src/lark/client.js'
import { LarkCommLayer } from '../../src/lark/index.js'
import { FakeLarkBotClient } from './fake-client.js'

function makeProject(id: string): ProjectConfig {
  const role = { provider: 'fake', model: 'fake-model' }
  return {
    id,
    name: id,
    repoPath: `/tmp/${id}`,
    appId: `cli_${id}`,
    appSecret: `secret_${id}`,
    baseBranch: 'main',
    models: { router: role, planner: role, worker: role, memory: role },
  }
}

const tempDirs: string[] = []

/** 飞书对「回复的那条消息已撤回」的原始报错形态 */
function anchorGoneError(): Error {
  return Object.assign(new Error('request failed'), {
    response: { data: { code: 230011, msg: 'The message was withdrawn.' } },
  })
}

async function waitFor<T>(probe: () => T | undefined, label: string): Promise<T> {
  for (let i = 0; i < 100; i += 1) {
    const value = probe()
    if (value !== undefined) return value
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`等待超时：${label}`)
}

async function createComm(
  options: {
    failSendPredicate?: (msg: OutboundMessage, attempt: number) => Error | null
  } = {},
) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'sa2-anchor-'))
  tempDirs.push(dataDir)
  const project = makeProject('proj-a')
  const fake = new FakeLarkBotClient({
    appId: project.appId,
    botOpenId: 'ou_bot_a',
    ...(options.failSendPredicate ? { failSendPredicate: options.failSendPredicate } : {}),
  })
  const comm = new LarkCommLayer({
    projects: [project],
    defaultProjectId: project.id,
    dataDir,
    clientFactory: () => fake,
    persistDedup: false,
  })
  for (const taskId of ['t1', 't2']) {
    await comm.saveTopicBinding({
      projectId: project.id,
      taskId,
      topicId: `omt_${taskId}`,
      chatId: 'oc_1',
      rootMessageId: `om_root_${taskId}`,
    })
  }
  const abandoned: Array<{ projectId: string; taskId: string }> = []
  const stopped: string[] = []
  await comm.start(
    async () => {},
    {
      onReplyAnchorGone: (input) => {
        abandoned.push(input)
      },
      onMessageRecalled: (input) => {
        stopped.push(input.taskId)
      },
    },
  )
  return { comm, fake, project, abandoned, stopped }
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('isReplyAnchorGone', () => {
  it('ANCHOR-GONE-01 认出飞书 400 + 230011 的响应体', () => {
    expect(isReplyAnchorGone(anchorGoneError())).toBe(true)
  })

  it('ANCHOR-GONE-02 只凭错误文本里提到 withdrawn 也认', () => {
    expect(isReplyAnchorGone(new Error('The message was withdrawn.'))).toBe(true)
  })

  it('ANCHOR-GONE-03 无关错误与非对象一律不认', () => {
    expect(isReplyAnchorGone(new Error('Bot disconnected'))).toBe(false)
    expect(isReplyAnchorGone(null)).toBe(false)
    expect(isReplyAnchorGone('230011')).toBe(false)
  })
})

describe('话题根被撤回 → 任务作废', () => {
  it('ANCHOR-GONE-04 发送吃到 230011：丢弃播报、作废任务、不重试', async () => {
    let attempts = 0
    const { comm, fake, project, abandoned } = await createComm({
      failSendPredicate: () => {
        attempts += 1
        return anchorGoneError()
      },
    })
    try {
      await comm.sendToTask({
        projectId: project.id,
        taskId: 't1',
        format: 'text',
        content: '本轮播报',
      })

      await waitFor(() => (abandoned.length > 0 ? true : undefined), '作废回调')
      // 重试窗口：outbox 若把它当普通失败就会再来一次
      await new Promise((resolve) => setTimeout(resolve, 200))

      expect(attempts).toBe(1)
      expect(abandoned).toEqual([{ projectId: project.id, taskId: 't1' }])
      expect(fake.sentMessages).toHaveLength(0)
    } finally {
      await comm.stop()
    }
  })

  it('ANCHOR-GONE-05 作废后同任务后续播报静默丢弃，其他任务照常发', async () => {
    let attempts = 0
    const { comm, fake, project, abandoned } = await createComm({
      failSendPredicate: (msg) => {
        attempts += 1
        return msg.taskId === 't1' ? anchorGoneError() : null
      },
    })
    try {
      await comm.sendToTask({
        projectId: project.id,
        taskId: 't1',
        format: 'text',
        content: '第一条',
      })
      await waitFor(() => (abandoned.length > 0 ? true : undefined), '作废回调')

      await comm.sendToTask({
        projectId: project.id,
        taskId: 't1',
        format: 'text',
        content: '第二条',
      })
      await comm.sendToTask({
        projectId: project.id,
        taskId: 't2',
        format: 'text',
        content: '另一个任务',
      })
      await waitFor(() => (fake.sentMessages.length > 0 ? true : undefined), 't2 发出')

      // t1 只打过第一次 API，第二条连 predicate 都没进
      expect(attempts).toBe(2)
      expect(abandoned).toEqual([{ projectId: project.id, taskId: 't1' }])
      expect(fake.sentMessages.map((msg) => msg.taskId)).toEqual(['t2'])
    } finally {
      await comm.stop()
    }
  })

  it('ANCHOR-GONE-06 撤回的是话题根：作废任务，不走 /stop 回滚', async () => {
    const { comm, project, abandoned, stopped } = await createComm()
    try {
      const internal = comm as unknown as {
        recallIndex: {
          note: (rec: {
            messageId: string
            projectId: string
            chatId: string
            at: number
          }) => void
        }
        handleMessageRecalled: (
          rt: unknown,
          evt: { messageId: string; chatId: string },
        ) => Promise<void>
        runtimes: Map<string, unknown>
      }
      // 入站时的话题根消息被登记过（无 topicId 的那条）
      internal.recallIndex.note({
        messageId: `om_root_t1`,
        projectId: project.id,
        chatId: 'oc_1',
        at: Date.now(),
      })

      await internal.handleMessageRecalled(internal.runtimes.get(project.id), {
        messageId: 'om_root_t1',
        chatId: 'oc_1',
      })

      expect(abandoned).toEqual([{ projectId: project.id, taskId: 't1' }])
      expect(stopped).toEqual([])
    } finally {
      await comm.stop()
    }
  })

  it('ANCHOR-GONE-07 同一次作废只回调一次', async () => {
    const { comm, project, abandoned } = await createComm()
    try {
      const internal = comm as unknown as {
        abandonTask: (projectId: string, taskId: string) => Promise<void>
      }
      await internal.abandonTask(project.id, 't1')
      await internal.abandonTask(project.id, 't1')

      expect(abandoned).toEqual([{ projectId: project.id, taskId: 't1' }])
    } finally {
      await comm.stop()
    }
  })
})
