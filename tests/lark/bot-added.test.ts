/**
 * `botAdded` 绑定用例：一个项目只服务一个群。
 *
 * 覆盖：首次绑定写 `project.json`、多群拒绝、业务回调与降级开场。
 * 全部离线（Fake 客户端 + 临时目录）。
 */

import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { ProjectConfig } from '../../src/config/project.js'
import { LarkCommLayer, type BotAddedContext } from '../../src/lark/index.js'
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

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout')
    await new Promise((r) => setTimeout(r, 10))
  }
}

const tempDirs: string[] = []

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

async function createComm(options: { onBotAdded?: (ctx: BotAddedContext) => Promise<void> } = {}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sa2-botadded-'))
  tempDirs.push(dataDir)

  const project = makeProject('proj-a')
  const projectDir = path.join(dataDir, 'projects', project.id)
  await fs.mkdir(projectDir, { recursive: true })
  await fs.writeFile(path.join(projectDir, 'project.json'), JSON.stringify({ id: project.id }), 'utf8')

  const fake = new FakeLarkBotClient({ appId: project.appId, botOpenId: 'ou_bot_a' })
  const comm = new LarkCommLayer({
    projects: [project],
    defaultProjectId: project.id,
    dataDir,
    clientFactory: () => fake,
    reconnect: { baseDelayMs: 10, maxDelayMs: 20 },
  })

  await comm.start(async () => {}, options)
  return { comm, fake, project, projectDir }
}

describe('lark/botAdded 单群绑定', () => {
  it('首次绑定：写入 project.json 并以 isNewBinding=true 调业务回调', async () => {
    const contexts: BotAddedContext[] = []
    const { fake, projectDir } = await createComm({
      onBotAdded: async (ctx) => {
        contexts.push(ctx)
      },
    })

    await fake.emitBotAdded({
      chatId: 'oc_first',
      operator: { openId: 'ou_user' },
      raw: { header: { event_id: 'ev_1' } },
    })

    expect(contexts).toHaveLength(1)
    expect(contexts[0]).toMatchObject({
      projectId: 'proj-a',
      chatId: 'oc_first',
      isNewBinding: true,
      operatorOpenId: 'ou_user',
    })

    const saved = JSON.parse(
      await fs.readFile(path.join(projectDir, 'project.json'), 'utf8'),
    ) as { larkChatId?: string }
    expect(saved.larkChatId).toBe('oc_first')
  })

  it('已被拉进第二个群：拒绝并回消息，不调业务回调', async () => {
    const contexts: BotAddedContext[] = []
    const { fake } = await createComm({
      onBotAdded: async (ctx) => {
        contexts.push(ctx)
      },
    })

    await fake.emitBotAdded({
      chatId: 'oc_first',
      operator: { openId: 'ou_user' },
      raw: { header: { event_id: 'ev_1' } },
    })
    await fake.emitBotAdded({
      chatId: 'oc_second',
      operator: { openId: 'ou_user' },
      raw: { header: { event_id: 'ev_2' } },
    })

    expect(contexts).toHaveLength(1)
    await waitFor(() => fake.sentMessages.some((m) => m.chatId === 'oc_second'))
    const rejection = fake.sentMessages.find((m) => m.chatId === 'oc_second')
    expect(String(rejection?.content)).toContain('只服务一个群')
  })

  it('未注册业务回调：首次绑定回一条固定开场提示', async () => {
    const { fake } = await createComm()

    await fake.emitBotAdded({
      chatId: 'oc_first',
      operator: { openId: 'ou_user' },
      raw: { header: { event_id: 'ev_1' } },
    })

    await waitFor(() => fake.sentMessages.length > 0)
    expect(String(fake.sentMessages[0]?.content)).toContain('项目还没初始化')
  })
})
