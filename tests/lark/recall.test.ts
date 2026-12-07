/**
 * RECALL-01..05：`LarkCommLayer.recallTaskMessages`（/stop 撤回本轮消息）。
 *
 * 覆盖：发送成功落台账 → 按时间窗撤回；自己的回执按 sourceId 排除；
 * 撤回失败如实计数；未知项目直接报错。
 */

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { ProjectConfig } from '../../src/config/project.js'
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

async function createComm(options: { recallFailMessageId?: string } = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'sa2-recall-'))
  tempDirs.push(dataDir)
  const project = makeProject('proj-r')
  const fake = new FakeLarkBotClient({
    appId: project.appId,
    botOpenId: 'ou_bot_r',
    ...(options.recallFailMessageId ? { recallFailMessageId: options.recallFailMessageId } : {}),
  })
  const comm = new LarkCommLayer({
    projects: [project],
    defaultProjectId: project.id,
    dataDir,
    clientFactory: () => fake,
    persistDedup: false,
  })
  await comm.saveTopicBinding({
    projectId: project.id,
    taskId: 't1',
    topicId: 'omt_1',
    chatId: 'oc_1',
    rootMessageId: 'om_root',
  })
  await comm.start(async () => {})
  return { comm, fake, project }
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('RECALL 撤回本轮消息', () => {
  it('RECALL-01 发送成功后才落台账，可按时间窗撤回', async () => {
    const { comm, fake, project } = await createComm()
    try {
      await comm.sendToTask({
        projectId: project.id,
        taskId: 't1',
        format: 'text',
        content: '本轮播报',
      })

      expect(fake.sentMessages).toHaveLength(1)
      const since = new Date(Date.now() - 60_000).toISOString()
      const result = await comm.recallTaskMessages({
        projectId: project.id,
        taskId: 't1',
        since,
      })

      expect(result).toEqual({ recalled: 1, failed: 0, failures: [], serviceCards: 0 })
      expect(fake.recalledMessageIds).toEqual(['om_sent_1'])
    } finally {
      await comm.stop()
    }
  })

  it('RECALL-02 本轮开始前的消息不在时间窗内，不撤回', async () => {
    const { comm, fake, project } = await createComm()
    try {
      await comm.sendToTask({
        projectId: project.id,
        taskId: 't1',
        format: 'text',
        content: '上一轮播报',
      })

      const since = new Date(Date.now() + 60_000).toISOString()
      const result = await comm.recallTaskMessages({
        projectId: project.id,
        taskId: 't1',
        since,
      })

      expect(result).toEqual({ recalled: 0, failed: 0, failures: [], serviceCards: 0 })
      expect(fake.recalledMessageIds).toEqual([])
    } finally {
      await comm.stop()
    }
  })

  it('RECALL-03 自己的回执按 sourceId 排除，不撤掉回执', async () => {
    const { comm, fake, project } = await createComm()
    try {
      await comm.sendToTask({
        projectId: project.id,
        taskId: 't1',
        format: 'text',
        content: '收到 /stop…',
        sourceId: 'stop-ack:om_9',
      })
      await comm.sendToTask({
        projectId: project.id,
        taskId: 't1',
        format: 'text',
        content: '本轮播报',
      })

      const result = await comm.recallTaskMessages({
        projectId: project.id,
        taskId: 't1',
        since: new Date(Date.now() - 60_000).toISOString(),
        excludeSourceIds: ['stop-ack:om_9', 'stop:om_9'],
      })

      expect(result.recalled).toBe(1)
      expect(fake.recalledMessageIds).toEqual(['om_sent_2'])
    } finally {
      await comm.stop()
    }
  })

  it('RECALL-06 服务启动卡带 service-card 来源键，撤回时计入 serviceCards', async () => {
    const { comm, fake, project } = await createComm()
    try {
      await comm.sendServiceCard({
        projectId: project.id,
        taskId: 't1',
        label: '网页预览',
        command: 'node',
        args: ['server.js'],
        port: 4400,
        sourceId: 'service-card:7',
      })
      await comm.sendToTask({
        projectId: project.id,
        taskId: 't1',
        format: 'text',
        content: '本轮播报',
      })

      const result = await comm.recallTaskMessages({
        projectId: project.id,
        taskId: 't1',
        since: new Date(Date.now() - 60_000).toISOString(),
      })

      expect(result.recalled).toBe(2)
      expect(result.serviceCards).toBe(1)
      expect(fake.recalledMessageIds).toEqual(['om_sent_1', 'om_sent_2'])
    } finally {
      await comm.stop()
    }
  })

  it('RECALL-04 撤回失败如实计数，不抛错、不中止后续撤回', async () => {
    const { comm, project } = await createComm({ recallFailMessageId: '*' })
    try {
      await comm.sendToTask({
        projectId: project.id,
        taskId: 't1',
        format: 'text',
        content: '本轮播报',
      })

      const result = await comm.recallTaskMessages({
        projectId: project.id,
        taskId: 't1',
        since: new Date(Date.now() - 60_000).toISOString(),
      })

      expect(result.recalled).toBe(0)
      expect(result.failed).toBe(1)
      expect(result.failures[0]?.messageId).toBe('om_sent_1')
      expect(result.failures[0]?.reason).toContain('expired')
    } finally {
      await comm.stop()
    }
  })

  it('RECALL-05 未知项目 / 非法时间起点直接报错', async () => {
    const { comm, project } = await createComm()
    try {
      await expect(
        comm.recallTaskMessages({
          projectId: 'nope',
          taskId: 't1',
          since: new Date().toISOString(),
        }),
      ).rejects.toThrow('Unknown projectId')
      await expect(
        comm.recallTaskMessages({ projectId: project.id, taskId: 't1', since: 'not-a-date' }),
      ).rejects.toThrow('撤回窗口起点不是合法时间')
    } finally {
      await comm.stop()
    }
  })
})
