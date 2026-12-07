/**
 * 入站失败兜底的定位：报错必须回到出错的那条消息 / 那个话题。
 *
 * 动机（2026-12-08 实机）：群里只看到一条「系统刚才临时出了点故障」，
 * 既看不出是哪个话题，也不知道是哪句话触发的。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { NormalizedMessage } from '@larksuite/channel'
import { afterEach, describe, expect, it } from 'vitest'

import type { ProjectConfig } from '../../src/config/project.js'
import { markUserNotified } from '../../src/domain/errors.js'
import { LarkCommLayer, type LarkDiagnosticEvent } from '../../src/lark/index.js'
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

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

async function createComm(onDiagnostic?: (event: LarkDiagnosticEvent) => void) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-inbound-error-'))
  tempDirs.push(dataDir)
  const project = makeProject('proj-a')
  const fake = new FakeLarkBotClient({ appId: project.appId, botOpenId: 'ou_bot_a' })
  const comm = new LarkCommLayer({
    projects: [project],
    defaultProjectId: project.id,
    dataDir,
    clientFactory: () => fake,
    reconnect: { baseDelayMs: 10, maxDelayMs: 20 },
    ...(onDiagnostic ? { onDiagnostic } : {}),
  })
  return { comm, fake }
}

function textMessage(overrides: Record<string, unknown> = {}): NormalizedMessage {
  return {
    messageId: 'om_1',
    senderId: 'ou_user',
    chatId: 'oc_chat',
    chatMode: 'p2p',
    content: '看下这个',
    createTime: Date.now(),
    ...overrides,
  } as unknown as NormalizedMessage
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout')
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('入站失败提示回到原话题', () => {
  it('话题内的消息失败：引用原消息并进同一话题，带上触发句', async () => {
    const { comm, fake } = await createComm()
    await comm.start(async () => {
      throw new Error('boom')
    })

    await fake.emitMessage(textMessage({ threadId: 'omt_1' }))

    await waitFor(() =>
      fake.sentMessages.some(
        (m) => typeof m.content === 'string' && m.content.includes('处理失败'),
      ),
    )
    const sent = fake.sentMessages.find(
      (m) => typeof m.content === 'string' && m.content.includes('处理失败'),
    )!
    expect(sent.replyToMessageId).toBe('om_1')
    expect(sent.replyInThread).toBe(true)
    expect(sent.topicId).toBe('omt_1')
    expect(sent.content).toContain('触发消息：看下这个')
    expect(sent.content).toContain('boom')

    await comm.stop()
  })

  it('话题外的消息失败：引用原消息，不擅自开话题', async () => {
    const { comm, fake } = await createComm()
    await comm.start(async () => {
      throw new Error('boom')
    })

    await fake.emitMessage(textMessage())

    await waitFor(() =>
      fake.sentMessages.some(
        (m) => typeof m.content === 'string' && m.content.includes('处理失败'),
      ),
    )
    const sent = fake.sentMessages.find(
      (m) => typeof m.content === 'string' && m.content.includes('处理失败'),
    )!
    expect(sent.replyToMessageId).toBe('om_1')
    expect(sent.replyInThread).toBeUndefined()
    expect(sent.topicId).toBeUndefined()

    await comm.stop()
  })

  it('业务层已播报（userNotified）：只记诊断，不再补发一条', async () => {
    const events: LarkDiagnosticEvent[] = []
    const { comm, fake } = await createComm((e) => events.push(e))
    await comm.start(async () => {
      throw markUserNotified(new Error('boom'))
    })

    await fake.emitMessage(textMessage({ threadId: 'omt_1' }))
    await new Promise((r) => setTimeout(r, 100))

    expect(events.filter((e) => e.kind === 'inbound-error')).toHaveLength(1)
    expect(fake.sentMessages).toHaveLength(0)

    await comm.stop()
  })
})
